import { randomInt } from 'crypto';

/** A valid `ciroId`, as stored (lowercase). */
export const CIRO_ID_PATTERN = /^[a-z0-9_]{3,30}$/;

const MAX_LENGTH = 30;
const SUFFIX_LENGTH = 5;
const SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * A `ciroId` for a user who has not chosen one: the name in lowercase with
 * each space as `_`, then `_` and 5 random letters or digits, for example
 * `ahmed_mohamed_x7k2p`. Characters a ciroId cannot hold are dropped; a name
 * with none left (for example an Arabic one) becomes `ciro_user`. Long names are
 * cut to fit 30 characters. May be taken: the caller checks.
 */
export function generateCiroId(name: string): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_\s]/g, '')
      .trim()
      .replace(/\s/g, '_')
      .slice(0, MAX_LENGTH - SUFFIX_LENGTH - 1) || 'ciro_user';
  const suffix = Array.from(
    { length: SUFFIX_LENGTH },
    () => SUFFIX_CHARS[randomInt(SUFFIX_CHARS.length)],
  ).join('');
  return `${base}_${suffix}`;
}
