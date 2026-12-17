import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compare, displayedUnits, expectedValue, printUnits, readSource } from '../src/checks/ui/assertions.mjs';

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-ui-assert-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}
const shown = value => (value === null ? null : printUnits(value));

test('aggregates are exact decimals from the JSON source text', async t => {
  const root = await project(t, {
    'data/orders.json':
      '{"orders":[{"amount":0.1},{"amount":0.2},{"amount":"1000.005"}],"summary":{"total":1000.305,"label":"  Paid   in full "}}',
  });
  const document = await readSource(root, 'data/orders.json');
  const value = assertion => shown(expectedValue(document, assertion).units ?? null);
  assert.equal(value({ at: '/orders', aggregate: 'sum', field: 'amount' }), '1000.305');
  assert.equal(value({ at: '/orders', aggregate: 'min', field: 'amount' }), '0.1');
  assert.equal(value({ at: '/orders', aggregate: 'max', field: 'amount' }), '1000.005');
  assert.equal(value({ at: '/orders', aggregate: 'count' }), '3');
  assert.equal(value({ at: '/summary/total', aggregate: 'value' }), '1000.305');
  assert.deepEqual(expectedValue(document, { at: '/summary/label', aggregate: 'value' }), { text: 'Paid in full' });
  assert.match(expectedValue(document, { at: '/summary', aggregate: 'sum', field: 'x' }).error, /not an array/);
  assert.match(expectedValue(document, { at: '/orders', aggregate: 'sum', field: 'price' }).error, /row 1/);
  assert.match(expectedValue(document, { at: '/missing', aggregate: 'count' }).error, /nothing at/);
});

test('a displayed number is read in its locale, with currency or units around it', () => {
  const cases = [
    ['$1,234.50', 'en-US', '1234.5'],
    ['1,234.5 items', 'en-US', '1234.5'],
    ['1234.5', 'en-US', '1234.5'],
    ['-$5.00', 'en-US', '-5'],
    ['\u22125', 'en-US', '-5'],
    ['1.234,50 \u20ba', 'tr-TR', '1234.5'],
    ['1\u202f234,5', 'fr-FR', '1234.5'],
    ['1 234,5', 'fr-FR', '1234.5'],
    ["1'234.5", 'de-CH', '1234.5'],
    ['12,34,567', 'en-IN', '1234567'],
  ];
  for (const [text, locale, want] of cases)
    assert.equal(shown(displayedUnits(text, locale)), want, text + ' ' + locale);
  for (const [text, locale] of [
    ['12,34', 'en-US'],
    ['1.234,50', 'en-US'],
    ['(5.00)', 'en-US'],
    ['n/a', 'en-US'],
    ['1,234,567', 'en-IN'],
    ['1.2.3', 'en-US'],
  ])
    assert.equal(displayedUnits(text, locale), null, text + ' ' + locale);
});

test('the comparison says what was expected and what the page shows', () => {
  const assertion = { source: 'data/orders.json', at: '/orders', aggregate: 'sum', field: 'amount', locale: 'en-US' };
  const expected = { units: displayedUnits('1234.5', 'en-US') };
  assert.equal(compare(assertion, expected, { text: '$1,234.50' }), null);
  assert.match(
    compare(assertion, expected, { text: '$1,234.00' }),
    /expected 1234\.5 \(sum of amount in data\/orders\.json\/orders\), got 1234$/,
  );
  assert.match(compare(assertion, expected, { text: 'soon' }), /not a en-US number/);
  assert.match(compare(assertion, expected, { error: '#total is not visible' }), /but #total is not visible/);
  assert.match(
    compare(assertion, { error: 'row 2 has no exact number in amount' }, { text: '1' }),
    /could not read the expected value/,
  );
  assert.equal(compare({ ...assertion, aggregate: 'value' }, { text: 'Paid' }, { text: 'Paid' }), null);
});

test('a data source must be a regular JSON file inside the project', async t => {
  const outside = await project(t, { 'orders.json': '[]' });
  const root = await project(t, { 'data/bad.json': '{ nope', 'data/big.json': ' '.repeat(256 * 1024 + 1) });
  await symlink(outside, join(root, 'linked'), 'junction');
  await assert.rejects(readSource(root, 'linked/orders.json'), /link/);
  await assert.rejects(readSource(root, 'data/missing.json'), /missing/);
  await assert.rejects(readSource(root, 'data/bad.json'), /not valid JSON/);
  await assert.rejects(readSource(root, 'data/big.json'), /256 KiB/);
});
