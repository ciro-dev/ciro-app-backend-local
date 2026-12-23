import { generateCiroId } from './ciro-id.util';

describe('generateCiroId', () => {
  it.each([
    ['Ahmed Mohamed', /^ahmed_mohamed_[a-z0-9]{5}$/],
    ['New User', /^new_user_[a-z0-9]{5}$/],
    ['  Sara  M. ', /^sara__m_[a-z0-9]{5}$/],
    ['محمد Ali', /^ali_[a-z0-9]{5}$/],
    ['محمد', /^ciro_user_[a-z0-9]{5}$/],
  ])('builds the id for %p from the name', (name, expected) => {
    expect(generateCiroId(name)).toMatch(expected);
  });

  it('keeps a long name within 30 characters', () => {
    expect(generateCiroId('a'.repeat(50))).toMatch(/^a{24}_[a-z0-9]{5}$/);
  });

  it('gives users with the same name different ids', () => {
    const ids = Array.from({ length: 20 }, () => generateCiroId('New User'));
    expect(new Set(ids).size).toBeGreaterThan(1);
  });
});
