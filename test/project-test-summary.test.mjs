import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedOutput } from '../src/platform/process.mjs';
import { SUMMARY_LINE, summaryText, testSummary } from '../src/project/test-summary.mjs';

// Node's test runner summaries, as it prints them with the spec reporter (ℹ) and with TAP (#).
const summary = (prefix, { tests, pass, fail = 0, skipped = 0, todo = 0 }) =>
  [
    ['tests', tests],
    ['suites', 0],
    ['pass', pass],
    ['fail', fail],
    ['cancelled', 0],
    ['skipped', skipped],
    ['todo', todo],
    ['duration_ms', '61.3071'],
  ]
    .map(([field, n]) => prefix + ' ' + field + ' ' + n)
    .join('\n');

test("Node's test runner summary is read in both reporters, with colors and with several runs", () => {
  const skipped = '✔ y (0.0783ms) # TODO\n' + summary('ℹ', { tests: 2, pass: 0, skipped: 1, todo: 1 }) + '\n';
  assert.deepEqual(testSummary(skipped), { runner: 'node', tests: 2, passed: 0, failed: 0, skipped: 1, todo: 1 });
  assert.deepEqual(testSummary('1..1\n' + summary('#', { tests: 1, pass: 1 }) + '\n'), {
    runner: 'node',
    tests: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    todo: 0,
  });
  const colored = summary('ℹ', { tests: 3, pass: 3 }).replace(/^ℹ/gm, '\x1b[34mℹ').replace(/$/gm, '\x1b[39m');
  assert.equal(testSummary(colored)?.passed, 3);
  const twice = summary('ℹ', { tests: 1, pass: 0, skipped: 1 }) + '\r\n> e2e\n' + summary('ℹ', { tests: 2, pass: 2 });
  assert.deepEqual(testSummary(twice), { runner: 'node', tests: 3, passed: 2, failed: 0, skipped: 1, todo: 0 });
  assert.equal(testSummary(summary('ℹ', { tests: 0, pass: 0 }))?.tests, 0);
});

test('a later passing run cannot hide a TAP failure split across chunks in the omitted output', () => {
  const output = boundedOutput(256, SUMMARY_LINE);
  const failed = summary('#', { tests: 1, pass: 0, fail: 1 }).replaceAll('\n', '\r\n');
  const passed = summary('#', { tests: 2, pass: 2 });
  // Keep the passing report in the tail and force every line of the failure through the middle.
  output.push(Buffer.from('x'.repeat(200) + '\n'));
  for (const char of failed + '\r\n') output.push(Buffer.from(char));
  output.push(Buffer.from('y'.repeat(200) + '\n' + passed));
  assert.deepEqual(testSummary(output.text()), { runner: 'node', tests: 3, passed: 2, failed: 1, skipped: 0, todo: 0 });
});

test('output without a summary Chalko reads says nothing about the tests', () => {
  for (const output of [
    '',
    'ok\n',
    '..s\n3 tests, 1 skipped',
    // Vitest, Jest and pytest are not read yet, nor a partial Node summary.
    ' Tests  1 skipped (1)\n',
    'Tests:       1 skipped, 1 total\n',
    '==== 1 skipped in 0.01s ====\n',
    'ℹ tests 1\nℹ pass 0\nℹ skipped 1\n',
  ])
    assert.equal(testSummary(output), null, output);
});

test('the counts read as a short line', () => {
  assert.equal(summaryText({ tests: 1, passed: 0, failed: 0, skipped: 1, todo: 0 }), '1 test: 0 passed, 1 skipped');
  assert.equal(summaryText({ tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0 }), '0 tests: 0 passed');
  assert.equal(
    summaryText({ tests: 4, passed: 1, failed: 1, skipped: 1, todo: 1 }),
    '4 tests: 1 passed, 1 failed, 1 skipped, 1 todo',
  );
});
