// What the agent and the person read: the continuation reason, the short stop message and .chalko/gate-report.md.
import { MAX_REASON } from './protocol.mjs';
import { summaryText } from '../project/test-summary.mjs';

// Room for a check's 1,500-character log excerpt and its fence, so a cut never leaves a code block open.
const MAX_ITEM_CHARS = 2000;

/** Shortens text without collapsing its line breaks, so a log excerpt keeps its shape. */
const truncate = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

const EARLIER = ' (already there before this session)';

function itemText(finding) {
  if (finding.preexisting) return itemText({ ...finding, preexisting: false }).replace(/\.$/, EARLIER + '.');
  switch (finding.kind) {
    case 'check':
      return [
        'Check ' +
          finding.check +
          ' failed' +
          (finding.command ? ' (`' + finding.command + '`)' : '') +
          ': ' +
          finding.detail +
          '.',
        finding.log ? '```\n' + finding.log + '\n```' : '',
      ]
        .filter(Boolean)
        .join('\n');
    case 'no-tests':
      return (
        'Check ' +
        finding.check +
        ' passed, but no test in it passed (' +
        finding.detail +
        '). A skipped or todo test checks nothing: make the tests run and pass, or stop and explain why they cannot.'
      );
    case 'validator':
      return (
        finding.file +
        ' changed during this session. Chalko does not trust a check the session edited: restore it, or stop and explain why it must change.'
      );
    case 'test':
      return (
        finding.title +
        '. Chalko does not trust a test the session weakened: restore what it checked and fix the product instead, or stop and explain why the test was wrong.'
      );
    case 'regression':
      // A test that no required check is seen to run needs the check's selection changed, not another test.
      if (finding.run === 'none')
        return (
          finding.title +
          ': ' +
          finding.detail +
          '. Update the test command or test selection so a required check runs it.'
        );
      if (finding.run === 'unknown')
        return (
          finding.title +
          ': ' +
          finding.detail +
          '. A test counts only when Chalko can read that a required check runs it: update the test command or test selection so it can.'
        );
      return (
        finding.file +
        ' changed behavior, but no new or updated test covers it. Add or update a test that imports it and runs under a required check.'
      );
    default:
      return finding.title + (finding.detail ? ': ' + finding.detail : '') + '.';
  }
}

/** The numbered reason that sends the agent back. It stays under the harness limit however many findings there are. */
export function continuationReason(items, { round, maxRounds }) {
  const head =
    'Chalko checked the work before stopping (round ' + round + ' of ' + maxRounds + '). Fix these, then finish again:';
  const foot = 'Do not edit tests, checks, hook settings or .chalko/ to make this pass.';
  const lines = [];
  let used = head.length + foot.length + 4;
  for (const [index, item] of items.entries()) {
    const entry = index + 1 + '. ' + truncate(itemText(item), MAX_ITEM_CHARS);
    const more = '…and ' + (items.length - index) + ' more in .chalko/gate-report.md.';
    if (used + entry.length + more.length + 2 > MAX_REASON) {
      lines.push(more);
      break;
    }
    lines.push(entry);
    used += entry.length + 1;
  }
  return [head, ...lines, foot].join('\n');
}

const WHY = {
  verified: 'all checks passed',
  coverage: 'not everything could be checked',
  'round-limit': 'the round limit was reached with problems still open',
  'no-progress': 'nothing changed since the last round',
  preexisting: 'the problems left were already there before this session',
  blocked: 'the work could not be checked',
};

/** The short message the person sees when the agent is allowed to stop. */
export function allowMessage(verdict, result) {
  if (verdict.why === 'blocked') {
    const reasons = verdict.items.map(item => item.title + (item.detail ? ': ' + item.detail : '')).slice(0, 3);
    return 'Chalko: Blocked — ' + WHY.blocked + '. ' + reasons.join(' ') + ' See .chalko/gate-report.md.';
  }
  const open = verdict.items.length ? ' ' + verdict.items.length + ' problem(s) remain.' : '';
  const gaps = result.coverage.length ? ' ' + result.coverage[0] : '';
  return 'Chalko: ' + verdict.status + ' — ' + WHY[verdict.why] + '.' + open + gaps + ' See .chalko/gate-report.md.';
}

/**
 * The full report for the last Stop or `chalko check`, written to the project's .chalko/ folder.
 * @param {{ harness: string, verdict: Record<string, any>, result: Record<string, any>, round?: number, maxRounds?: number, at?: Date }} report
 *   round and maxRounds are left out by `chalko check`, which has no rounds
 */
export function reportMarkdown({ harness, verdict, result, round, maxRounds, at = new Date() }) {
  const rounds = round === undefined ? [] : ['round ' + round + ' of ' + maxRounds];
  const lines = [
    harness === 'check' ? '# Chalko check report' : '# Chalko gate report',
    '',
    ['**' + verdict.status + '**', harness, ...rounds, at.toISOString()].join(' · '),
    '',
  ];
  if (result.checks.length) {
    lines.push('## Checks', '');
    for (const check of result.checks) {
      lines.push(
        '- `' +
          check.command.join(' ') +
          '`: ' +
          check.status +
          (check.tests ? ' (' + summaryText(check.tests) + ')' : ''),
      );
      for (const note of check.notes ?? []) lines.push('  - ' + note);
    }
    lines.push('');
  }
  if (result.findings.length) {
    lines.push('## Open problems', '');
    for (const finding of result.findings)
      lines.push(
        '- ' +
          finding.title +
          (finding.detail ? ': ' + finding.detail : '') +
          (finding.severity === 'low' ? ' (low)' : '') +
          (finding.preexisting ? EARLIER : ''),
      );
    lines.push('');
  }
  if (result.acceptedCount) lines.push(result.acceptedCount + ' accepted finding(s) were not sent back.', '');
  if (result.coverage.length) {
    lines.push('## Not covered', '');
    for (const gap of result.coverage) lines.push('- ' + gap);
    lines.push('');
  }
  if (result.changed)
    lines.push('Files changed this session: ' + result.changed.length + ' (' + result.changeSource + ').', '');
  return lines.join('\n');
}
