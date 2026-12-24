import { setUserRole } from './user-role';

describe('user-role script', () => {
  const findOneAndUpdate = jest.fn();
  const users = { findOneAndUpdate } as unknown as Parameters<
    typeof setUserRole
  >[0];

  beforeEach(() => {
    findOneAndUpdate.mockReset().mockReturnValue({
      exec: () => Promise.resolve({ _id: 'u1' }),
    });
  });

  it.each([
    ['grant', 'super_admin'],
    ['remove', 'user'],
  ])('%s sets %s', async (action, role) => {
    await expect(
      setUserRole(users, 'http', action, '+966500000001'),
    ).resolves.toBe(`User u1 now has the role ${role}`);
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { phoneNumber: '+966500000001' },
      { $set: { role } },
    );
  });

  it.each([undefined, 'none'])(
    'grants nothing while SMS_PROVIDER is %s, but still removes',
    async (provider) => {
      await expect(
        setUserRole(users, provider, 'grant', '+966500000001'),
      ).rejects.toThrow('Refused');
      expect(findOneAndUpdate).not.toHaveBeenCalled();
      await expect(
        setUserRole(users, provider, 'remove', '+966500000001'),
      ).resolves.toContain('role user');
    },
  );

  it.each([
    [undefined, undefined],
    ['grant', undefined],
    ['make-admin', '+966500000001'],
    ['toString', '+966500000001'],
  ])('explains itself for %s %s', async (action, phone) => {
    await expect(setUserRole(users, 'http', action, phone)).rejects.toThrow(
      'Usage',
    );
  });

  it('says so when nobody has the number', async () => {
    findOneAndUpdate.mockReturnValue({ exec: () => Promise.resolve(null) });
    await expect(
      setUserRole(users, 'http', 'grant', '+966500000009'),
    ).rejects.toThrow('No user has the phone number');
  });
});
