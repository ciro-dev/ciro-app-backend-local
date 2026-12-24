import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

const SRC = join(__dirname, '..', '..');
const CARDS = join(SRC, 'modules', 'cards');
const ACCOUNT_SCHEMA = join(
  SRC,
  'modules',
  'wallet',
  'schemas',
  'ledger-account.schema.ts',
);

// The account's code as code names it: in quotes.
const NAMES_CARD_SETTLEMENT = /['"`]card_settlement['"`]/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [path]
      : [];
  });
}

function naming(files: string[]): string[] {
  return files
    .filter((file) => NAMES_CARD_SETTLEMENT.test(readFileSync(file, 'utf8')))
    .map((file) => relative(SRC, file));
}

/**
 * Payment task 4: each service posts to its own ledger account, and
 * card_settlement is the kids' cards' only. Top-ups use the provider's
 * account and fuel uses fuel_settlement.
 */
describe('card_settlement boundary', () => {
  const all = sourceFiles(SRC);
  const outside = all.filter(
    (file) => !file.startsWith(CARDS + sep) && file !== ACCOUNT_SCHEMA,
  );

  it('reads the source tree, and sees the cards code use the account', () => {
    expect(all).toContain(ACCOUNT_SCHEMA);
    expect(naming(all)).toContain(
      join('modules', 'cards', 'card-authorization.service.ts'),
    );
  });

  it('has no code outside the kids’ cards that names card_settlement', () => {
    expect(naming(outside)).toEqual([]);
  });

  it.each([
    "await this.wallet.getSystemAccount('card_settlement');",
    'const code = "card_settlement";',
    'const code = `card_settlement`;',
  ])('recognizes %s', (line) => {
    expect(NAMES_CARD_SETTLEMENT.test(line)).toBe(true);
  });

  it.each([
    '// card_settlement holds the kids’ card spending',
    "getSystemAccount('fuel_settlement')",
    "const code = 'card_settlement_v2';",
  ])('ignores %s', (line) => {
    expect(NAMES_CARD_SETTLEMENT.test(line)).toBe(false);
  });
});
