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

test('a summary is read from kept output wherever its bytes are cut: inside a character, a line or a kept end', () => {
  // A failure, a run with every test skipped and a pass: each is read as the whole output reads it.
  const reports = {};
  for (const [counts, outcome] of [
    [{ tests: 1, pass: 0, fail: 1 }, 'failed'],
    [{ tests: 1, pass: 0, skipped: 1 }, 'skipped'],
    [{ tests: 2, pass: 2 }, 'passed'],
  ]) {
    const report = summary('ℹ', counts);
    reports[outcome + ', LF'] = report + '\n';
    reports[outcome + ', CRLF'] = report.replaceAll('\n', '\r\n') + '\r\n';
    reports[outcome + ', colored'] = report.replace(/^ℹ/gm, '\x1b[34mℹ').replace(/$/gm, '\x1b[39m') + '\n';
  }
  // 1024 bytes kept: the first 512, the last 512 and the summary lines from the part between them.
  const kept = (bytes, cuts = []) => {
    const output = boundedOutput(1024, SUMMARY_LINE);
    [0, ...cuts].forEach((at, i, all) => output.push(bytes.subarray(at, all[i + 1] ?? bytes.length)));
    return { summary: testSummary(output.text()), omitted: output.omitted > 0 };
  };
  const filler = (char, bytes) => Buffer.from(bytes ? char.repeat(bytes - 1) + '\n' : '');
  for (const [name, text] of Object.entries(reports)) {
    const whole = testSummary(text);
    assert.ok(whole, name);
    const bytes = Buffer.from(text);
    // In the part left out: one chunk boundary at every byte of the summary, then a byte at a time.
    const middle = Buffer.concat([filler('x', 1200), bytes, filler('y', 1400)]);
    for (let cut = 1200; cut <= 1200 + bytes.length; cut++)
      assert.deepEqual(kept(middle, [cut]), { summary: whole, omitted: true }, name + ', a chunk ends at byte ' + cut);
    const byByte = [...middle.keys()].slice(1);
    assert.deepEqual(kept(middle, byByte), { summary: whole, omitted: true }, name + ', a byte at a time');
    for (let into = 0; into <= bytes.length; into++) {
      // The head ends `into` bytes into the summary, with output left out after it and with none.
      for (const [after, omitted] of [
        [2000, true],
        [100, false],
      ]) {
        const output = Buffer.concat([filler('x', 512 - into), bytes, filler('y', after)]);
        assert.deepEqual(kept(output), { summary: whole, omitted }, name + ', the head ends ' + into + ' bytes in');
      }
      // The tail starts `into` bytes into the summary.
      const output = Buffer.concat([filler('x', 3000), bytes, filler('y', 512 - (bytes.length - into))]);
      assert.deepEqual(
        kept(output),
        { summary: whole, omitted: true },
        name + ', the tail starts ' + into + ' bytes in',
      );
    }
  }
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
