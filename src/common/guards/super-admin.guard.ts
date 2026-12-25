import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isReviewNumber } from '../../config/review-login';
import { UserRole } from '../../modules/users/schemas/user.schema';
import { UsersRepository } from '../../modules/users/users.repository';
import type { AuthedRequest } from '../types/authed-request';

/**
 * Use after `JwtAuthGuard`. Reads the role from the database on every request,
 * not from the token, so removing the role works at once.
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  constructor(
    private readonly users: UsersRepository,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Every login code is 123456 there, so anyone could be this user.
        // ADMIN_WITHOUT_SMS opens them on the dev server only.
    const devAdmin =
      process.env.NODE_ENV === 'staging' &&
      process.env.ADMIN_WITHOUT_SMS === 'true';
    if (
      !devAdmin &&
      (this.config.get<string>('SMS_PROVIDER') ?? 'none') === 'none'
    ) {
      throw new ForbiddenException(
        'Super admin routes are closed while SMS_PROVIDER is none',
      );
    }
    const { user } = context.switchToHttp().getRequest<AuthedRequest>();
    if (isReviewNumber(this.config, user.phoneNumber)) {
      throw new ForbiddenException(
        'Super admin routes are closed for the login of the store reviewers',
      );
    }
    const role = await this.users.findRole(user.userId);
    if (role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Super admin role required');
    }
    return true;
  }
}
