import { RequestMethod } from '@nestjs/common';
import type { Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

export interface Route {
  method: string;
  path: string;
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

/** The routes of a controller, read from its decorators. */
export function routesOf(controller: Type): Route[] {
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
