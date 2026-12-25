import { RequestMethod } from '@nestjs/common';
import type { DynamicModule, ForwardReference, Type } from '@nestjs/common';
import {
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';

/**
 * Routes that were open without a login and are now removed: payments
 * (Payment task 1), and accounts with a password for any phone number
 * (release review S2). This lists every route the app registers, from AppModule's import graph,
 * and checks that none of them answers these. It reads decorator metadata
 * only: nothing connects to MongoDB or Redis.
 */
const CLOSED_ROUTES: Array<[keyof typeof RequestMethod, string]> = [
  ['POST', '/payment/charge'],
  ['POST', '/payment/webhook'],
  ['GET', '/transactions'],
  ['POST', '/transactions'],
  ['POST', '/auth/register'],
  ['POST', '/auth/login'],
];

// AppModule validates its environment when its file loads. Dummy values for
// the required variables keep this test independent of `.env`. Nothing uses
// them, because no provider is created.
const REQUIRED_ENV: Record<string, string> = {
  MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
  JWT_SECRET: 'unused',
  LIVEKIT_API_KEY: 'unused',
  LIVEKIT_API_SECRET: 'unused',
  LIVEKIT_WS_URL: 'wss://unused.invalid',
  // Required while EDFAPAY_CLIENT_KEY is set, as it may be in `.env`.
  EDFAPAY_RETURN_URL: 'https://unused.invalid/return',
};

type ModuleEntry =
  | Type
  | DynamicModule
  | ForwardReference
  | Promise<DynamicModule>
  | undefined;

interface Route {
  method: string;
  path: string;
}

async function collectControllers(root: ModuleEntry): Promise<Set<Type>> {
  const seen = new Set<unknown>();
  const controllers = new Set<Type>();

  const visit = async (entry: ModuleEntry): Promise<void> => {
    const resolved = await entry;
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    if ('forwardRef' in resolved) {
      return visit(resolved.forwardRef() as ModuleEntry);
    }
    const dynamic = 'module' in resolved ? resolved : undefined;
    const moduleClass: Type = dynamic ? dynamic.module : (resolved as Type);
    const declared = (key: string): unknown[] =>
      (Reflect.getMetadata(key, moduleClass) as unknown[] | undefined) ?? [];

    for (const controller of [
      ...declared(MODULE_METADATA.CONTROLLERS),
      ...(dynamic?.controllers ?? []),
    ]) {
      controllers.add(controller as Type);
    }
    for (const child of [
      ...declared(MODULE_METADATA.IMPORTS),
      ...(dynamic?.imports ?? []),
    ]) {
      await visit(child as ModuleEntry);
    }
  };

  await visit(root);
  return controllers;
}

function joinPath(...parts: string[]): string {
  return (
    '/' +
    parts
      .flatMap((part) => part.split('/'))
      .filter(Boolean)
      .join('/')
  );
}

function routesOf(controller: Type): Route[] {
  const bases = [
    (Reflect.getMetadata(PATH_METADATA, controller) as
      | string
      | string[]
      | undefined) ?? '/',
  ].flat();
  const routes: Route[] = [];
  for (
    let proto: object | null = controller.prototype as object;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler: unknown = Object.getOwnPropertyDescriptor(
        proto,
        name,
      )?.value;
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const paths = Reflect.getMetadata(PATH_METADATA, handler) as
        | string
        | string[]
        | undefined;
      if (paths === undefined) continue;
      const method =
        RequestMethod[
          Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod
        ];
      for (const base of bases) {
        for (const path of [paths].flat()) {
          routes.push({ method, path: joinPath(base, path) });
        }
      }
    }
  }
  return routes;
}

/** Whether a registered route would answer the request, params included. */
function answers(route: Route, method: string, path: string): boolean {
  if (route.method !== method && route.method !== 'ALL') return false;
  const pattern = route.path
    .split('/')
    .map((segment) =>
      segment.startsWith(':')
        ? '[^/]+'
        : segment.includes('*')
          ? '.*'
          : segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  return new RegExp(`^${pattern}/?$`, 'i').test(path);
}

describe('Closed routes', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let routes: Route[];

  beforeAll(async () => {
    for (const [key, value] of Object.entries(REQUIRED_ENV)) {
      savedEnv[key] = process.env[key];
      process.env[key] ??= value;
    }
    // Loaded only now, so the environment above is in place when it loads.
    const { AppModule } =
      jest.requireActual<typeof import('../src/app.module')>(
        '../src/app.module',
      );
    const controllers = await collectControllers(AppModule);
    routes = [...controllers].flatMap(routesOf);
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('sees the routes the app does register', () => {
    expect(routes).toContainEqual({ method: 'POST', path: '/auth/verify-otp' });
    expect(routes).toContainEqual({
      method: 'POST',
      path: '/ciro-fuel-payment/webhook',
    });
    expect(routes).toContainEqual({
      method: 'POST',
      path: '/payments/webhook/edfapay',
    });
  });

  // Payment task 3: what a person uses to resolve a payment. Admin key only.
  it.each([
    ['GET', '/admin/payments'],
    ['POST', '/admin/payments/:id/refunds'],
    ['POST', '/admin/payments/:id/complete'],
  ])('registers the admin route %s %s', (method, path) => {
    expect(routes).toContainEqual({ method, path });
  });

  it.each(CLOSED_ROUTES)('has no route that answers %s %s', (method, path) => {
    expect(routes.filter((route) => answers(route, method, path))).toEqual([]);
  });
});
