import type { Request } from 'express';

/** What `JwtStrategy.validate` puts on `req.user` for a valid access token. */
export interface AuthUser {
  userId: string;
  phoneNumber: string;
  /** Session tokens only (phone since Run 7, and the watch). */
  sessionId?: string;
  deviceType?: 'phone' | 'watch';
}

/** `req` on a route behind `JwtAuthGuard`. */
export interface AuthedRequest extends Request {
  user: AuthUser;
}
