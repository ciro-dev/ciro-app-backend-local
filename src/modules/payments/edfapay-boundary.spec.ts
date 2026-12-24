import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

const SRC = join(__dirname, '..', '..');
const PAYMENTS = join(SRC, 'modules', 'payments');

// An import, re-export, dynamic import or require of a path that names EdfaPay.
const IMPORTS_EDFAPAY =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"][^'"]*edfapay[^'"]*['"]/i;
// The EdfaPay Checkout API's host and paths. Only its client may call it.
const CALLS_EDFAPAY_API =
  /api\.edfapay\.com|\/payment\/(?:initiate|status|refund)\b/i;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

function matching(files: string[], pattern: RegExp): string[] {
  return files
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map((file) => relative(SRC, file));
}

/** Payment task 2: EdfaPay is reached only through the payments module. */
describe('EdfaPay boundary', () => {
  const all = sourceFiles(SRC);
  const inside = all.filter((file) => file.startsWith(PAYMENTS + sep));
  const outside = all.filter((file) => !file.startsWith(PAYMENTS + sep));

  it('reads the source tree, and sees the EdfaPay code inside the module', () => {
    expect(outside).toContain(
      join(
        SRC,
        'modules/ciro-fuel/ciro-fuel-payment/ciro-fuel-payment.controller.ts',
      ),
    );
    expect(matching(inside, IMPORTS_EDFAPAY)).toContain(
      join('modules', 'payments', 'payments.module.ts'),
    );
    expect(matching(inside, CALLS_EDFAPAY_API)).toContain(
      join('modules', 'payments', 'providers', 'edfapay.provider.ts'),
    );
  });

  it('has no file outside the payments module that imports EdfaPay code', () => {
    expect(matching(outside, IMPORTS_EDFAPAY)).toEqual([]);
  });

  it('has no file outside the payments module that calls the EdfaPay API', () => {
    expect(matching(outside, CALLS_EDFAPAY_API)).toEqual([]);
  });

  it.each([
    "import { EdfaPayProvider } from '../payments/providers/edfapay.provider';",
    "export * from './edfapay.provider';",
    "const m = await import('../payments/providers/edfapay.provider');",
    "const m = require('./EdfaPay.client');",
    "import './edfapay';",
  ])('recognizes the import in: %s', (line) => {
    expect(IMPORTS_EDFAPAY.test(line)).toBe(true);
  });

  it.each([
    "this.http.post('https://api.edfapay.com/payment/initiate', form);",
    'const url = new URL(`${base}/payment/status`);',
    "await post('/payment/refund', body);",
  ])('recognizes the EdfaPay API in: %s', (line) => {
    expect(CALLS_EDFAPAY_API.test(line)).toBe(true);
  });

  it.each([
    "@Controller('payments/webhook')",
    "@Post('edfapay')",
    "@Controller('ciro-fuel-payment')",
    "const url = 'https://pay.edfapay.com/merchant/checkout';",
  ])('ignores what does not call the EdfaPay API: %s', (line) => {
    expect(CALLS_EDFAPAY_API.test(line)).toBe(false);
  });

  it.each([
    "app.use('/payments/webhook/edfapay', express.text());",
    "import { PaymentsService } from '../../payments/payments.service';",
    "readonly defaultProvider = 'edfapay';",
  ])('ignores what is not an import: %s', (line) => {
    expect(IMPORTS_EDFAPAY.test(line)).toBe(false);
  });
});
