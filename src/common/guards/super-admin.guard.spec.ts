import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { UserRole } from '../../modules/users/schemas/user.schema';
import type { UsersRepository } from '../../modules/users/users.repository';
import { SuperAdminGuard } from './super-admin.guard';

describe('SuperAdminGuard', () => {
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'u1' } }) }),
  } as unknown as ExecutionContext;

  function guard(role: UserRole | null, smsProvider: string | undefined) {
    const findRole = jest.fn().mockResolvedValue(role);
    return {
      findRole,
      guard: new SuperAdminGuard(
        { findRole } as unknown as UsersRepository,
        { get: () => smsProvider } as unknown as ConfigService,
      ),
    };
  }

  it('lets a super admin in, and reads the role every time', async () => {
    const { guard: g, findRole } = guard(UserRole.SUPER_ADMIN, 'http');
    await expect(g.canActivate(context)).resolves.toBe(true);
    findRole.mockResolvedValue(UserRole.USER);
    await expect(g.canActivate(context)).rejects.toThrow(ForbiddenException);
    expect(findRole).toHaveBeenCalledWith('u1');
  });

  it.each([UserRole.USER, null])('refuses the role %s', async (role) => {
    await expect(
      guard(role, 'http').guard.canActivate(context),
    ).rejects.toThrow(ForbiddenException);
  });

  it.each([undefined, 'none'])(
    'refuses everyone while SMS_PROVIDER is %s: every login code is known',
    async (provider) => {
      await expect(
        guard(UserRole.SUPER_ADMIN, provider).guard.canActivate(context),
      ).rejects.toThrow('SMS_PROVIDER');
    },
  );
});
