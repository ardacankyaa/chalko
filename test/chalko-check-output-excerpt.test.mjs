import test from 'node:test';
import assert from 'node:assert/strict';
import { failedCheckDetail } from '../scripts/chalko/check-output.mjs';
// A failing check's plain-text output must not keep only its last lines: an error printed at the start or in the middle of a long
// log would be lost without saying what was cut. The excerpt keeps the head, the first error region and the tail, and says
// how many lines it left out. JSON reports still name their failing parts.
const lines = (n, f = i => 'ok line ' + i) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
test('a short output is kept whole', () => {
  assert.equal(
    failedCheckDetail('a\nb\nAssertionError: expected 3, got 2\n'),
    'Output (3 lines): a | b | AssertionError: expected 3, got 2',
  );
});
test('an error in the middle of a long output survives, with head, tail and the omitted count', () => {
  const text = lines(200, i => (i === 97 ? 'AssertionError: expected total 30, got 20' : 'ok line ' + i));
  const d = failedCheckDetail(text);
  assert.match(d, /^Output excerpt \(200 lines; \d+ omitted\): /);
  assert.match(d, /ok line 0/, 'head');
  assert.match(d, /AssertionError: expected total 30, got 20/, 'first error region');
  assert.match(d, /ok line 199/, 'tail');
  assert.match(d, /\[\d+ lines omitted\]/);
  assert.ok(d.length <= 1500);
});
test('an error on the first lines and a crash at the end are both kept', () => {
  const text = [
    'Error: cannot find module ./pricing.mjs',
    ...Array.from({ length: 150 }, (_, i) => '  at frame ' + i),
    'Process exited with code 1',
  ].join('\n');
  const d = failedCheckDetail(text);
  assert.match(d, /cannot find module \.\/pricing\.mjs/);
  assert.match(d, /Process exited with code 1/);
});
test('very long lines are clipped without losing the parts, and JSON reports still list failing parts', () => {
  const text = lines(80, i => (i === 40 ? 'FAIL ' + 'x'.repeat(3000) : 'y'.repeat(400)));
  const d = failedCheckDetail(text);
  assert.ok(d.length <= 1500);
  assert.match(d, /FAIL x/);
  assert.match(d, /omitted/);
  assert.match(
    failedCheckDetail(JSON.stringify({ checks: [{ id: 'stock-feedback', passed: false, actual: '5 in stock' }] })),
    /^Failing parts: .*stock-feedback/,
  );
});
