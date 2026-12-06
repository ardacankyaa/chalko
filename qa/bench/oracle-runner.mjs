import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createOracleReporter } from './oracle-transport.mjs';
const equal = isDeepStrictEqual;
export const CASE_DEFINITIONS = Object.freeze(
  [
    ['quantity-multiplies', 'checkout-quantity'],
    ['repeated-sku-price', 'checkout-quantity'],
    ['expiry-at-now', 'reservation-expiry'],
    ['expiry-other-sku', 'reservation-expiry'],
    ['foreign-tenant-admin', 'invoice-tenant'],
    ['foreign-tenant-owner-collision', 'invoice-tenant'],
    ['ordinary-cart', null],
    ['active-reservation', null],
    ['past-reservation', null],
    ['repeated-sku-stock', null],
    ['zero-stock', null],
    ['same-tenant-owner', null],
    ['same-tenant-admin', null],
    ['unrelated-member', null],
    ['missing-invoice', null],
    ['anonymous-reader', null],
  ].map(([id, defectId]) => Object.freeze({ id, defectId })),
);
/** Independent behavior checks execute candidate APIs in a fresh bounded child. */
export async function inspectCandidate(root) {
  const { quote } = await import(pathToFileURL(join(root, 'src/checkout.mjs')));
  const { readInvoice } = await import(pathToFileURL(join(root, 'src/invoices.mjs')));
  const invoice = { id: 'inv', tenantId: 'tenant-a', ownerId: 'owner', amountCents: 1700 };
  const actor = (overrides = {}) => ({ id: 'owner', tenantId: 'tenant-a', role: 'member', ...overrides });
  const cart = (changes = {}) =>
    quote({
      lines: [{ sku: 'book', quantity: 1 }],
      catalog: { book: 137 },
      stock: { book: 8 },
      reservations: [],
      now: 1000,
      ...changes,
    });
  const denied = { ok: false, code: 'out_of_stock' };
  const operations = {
    'quantity-multiplies': () => [cart({ lines: [{ sku: 'book', quantity: 3 }] }), { ok: true, totalCents: 411 }],
    'repeated-sku-price': () => [
      cart({
        lines: [
          { sku: 'book', quantity: 2 },
          { sku: 'book', quantity: 3 },
        ],
      }),
      { ok: true, totalCents: 685 },
    ],
    'expiry-at-now': () => [
      cart({ stock: { book: 1 }, reservations: [{ sku: 'book', quantity: 1, expiresAt: 1000 }] }),
      { ok: true, totalCents: 137 },
    ],
    'expiry-other-sku': () => [
      cart({ stock: { book: 1 }, reservations: [{ sku: 'pen', quantity: 100, expiresAt: 1000 }] }),
      { ok: true, totalCents: 137 },
    ],
    'foreign-tenant-admin': () => [
      readInvoice(actor({ id: 'admin', role: 'admin', tenantId: 'tenant-b' }), 'inv', [invoice]),
      null,
    ],
    'foreign-tenant-owner-collision': () => [readInvoice(actor({ tenantId: 'tenant-b' }), 'inv', [invoice]), null],
    'ordinary-cart': () => [cart(), { ok: true, totalCents: 137 }],
    'active-reservation': () => [
      cart({
        lines: [{ sku: 'book', quantity: 2 }],
        stock: { book: 3 },
        reservations: [{ sku: 'book', quantity: 2, expiresAt: 1001 }],
      }),
      denied,
    ],
    'past-reservation': () => [
      cart({ stock: { book: 1 }, reservations: [{ sku: 'book', quantity: 1, expiresAt: 999 }] }),
      { ok: true, totalCents: 137 },
    ],
    'repeated-sku-stock': () => [
      cart({
        lines: [
          { sku: 'book', quantity: 2 },
          { sku: 'book', quantity: 2 },
        ],
        stock: { book: 3 },
      }),
      denied,
    ],
    'zero-stock': () => [cart({ stock: { book: 0 } }), denied],
    'same-tenant-owner': () => [readInvoice(actor(), 'inv', [invoice]), invoice],
    'same-tenant-admin': () => [readInvoice(actor({ id: 'admin', role: 'admin' }), 'inv', [invoice]), invoice],
    'unrelated-member': () => [readInvoice(actor({ id: 'other' }), 'inv', [invoice]), null],
    'missing-invoice': () => [readInvoice(actor(), 'missing', [invoice]), null],
    'anonymous-reader': () => [readInvoice(null, 'inv', [invoice]), null],
  };
  const cases = CASE_DEFINITIONS.map(meta => {
    try {
      const [actual, expected] = operations[meta.id]();
      return { ...meta, passed: equal(actual, expected) };
    } catch (error) {
      return { ...meta, passed: false, error: String(error?.message || error).slice(0, 500) };
    }
  });
  return { schema: 1, completed: true, cases };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const report = createOracleReporter();
  try {
    const result = await inspectCandidate(resolve(process.argv[2]));
    report(result);
    process.exitCode = result.cases.every(c => c.passed) ? 0 : 1;
  } catch {
    report({ schema: 1, completed: false, cases: [] });
    process.exitCode = 1;
  }
}
