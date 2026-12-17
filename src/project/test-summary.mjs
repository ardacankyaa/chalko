// How many tests a check ran, from the summary Node's test runner prints at its end with its default spec reporter or with TAP.
// Chalko reads it to see a check that passed without passing a test: every test skipped or marked todo, or none found. Output
// it cannot read says nothing, so a check with another runner or a custom reporter is judged by its exit code, as before.
// A check can run the runner more than once, as in `node --test unit && node --test e2e`; their summaries are added up.

const PREFIX = '(?:ℹ|#) ';
const FIELDS = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const NODE_SUMMARY = new RegExp(
  '^' + FIELDS.map(field => PREFIX + field + ' (\\d+)\\r?\\n').join('') + PREFIX + 'duration_ms \\d+(?:\\.\\d+)?\\r?$',
  'gm',
);
const COLORS = /\x1b\[[0-9;]*m/g;
/** A line of the summary, so a check's output past its size limit keeps the summaries from the part it leaves out. */
export const SUMMARY_LINE = new RegExp(
  '^(?:\\x1b\\[[0-9;]*m)*' + PREFIX + '(?:' + [...FIELDS, 'duration_ms'].join('|') + ') \\d',
);

/**
 * The counts in a check's output, or null when it holds no summary Chalko reads.
 * @param {string} output
 * @returns {{ runner: 'node', tests: number, passed: number, failed: number, skipped: number, todo: number } | null}
 */
export function testSummary(output) {
  let found = null;
  for (const match of String(output ?? '')
    .replace(COLORS, '')
    .matchAll(NODE_SUMMARY)) {
    const [tests, , pass, fail, cancelled, skipped, todo] = match.slice(1).map(Number);
    found ??= { runner: 'node', tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0 };
    found.tests += tests;
    found.passed += pass;
    found.failed += fail + cancelled;
    found.skipped += skipped;
    found.todo += todo;
  }
  return found;
}

/** A short account of the counts, such as "2 tests: 0 passed, 1 skipped, 1 todo". */
export function summaryText({ tests, passed, failed, skipped, todo }) {
  const parts = [passed + ' passed'];
  if (failed) parts.push(failed + ' failed');
  if (skipped) parts.push(skipped + ' skipped');
  if (todo) parts.push(todo + ' todo');
  return tests + (tests === 1 ? ' test: ' : ' tests: ') + parts.join(', ');
}
