import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

export const SELF_KEY = 'fuel:self';

export interface SelfOptions {
  source: 'param' | 'body';
  key: string;
}

/**
 * B-03: the id in the path or body must be the signed-in user's. Runs after
 * `JwtAuthGuard`, which puts `{ userId }` on the request.
 */
export const Self = (source: 'param' | 'body', key: string) =>
  SetMetadata(SELF_KEY, { source, key } satisfies SelfOptions);

@Injectable()
export class SelfGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.get<SelfOptions | undefined>(
      SELF_KEY,
      context.getHandler(),
    );
    if (!options) return true;
    const request = context.switchToHttp().getRequest<{
      user?: { userId?: string };
      params?: Record<string, string>;
      body?: Record<string, unknown>;
    }>();
    const actor = request.user?.userId;
    const value =
      options.source === 'param'
        ? request.params?.[options.key]
        : request.body?.[options.key];
    // A body value of any type is compared by its string form; an object never
    // matches a user id, which is the intended outcome.
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    if (!actor || value === undefined || String(value) !== String(actor)) {
      throw new ForbiddenException('Not allowed for this user');
    }
    return true;
  }
}
