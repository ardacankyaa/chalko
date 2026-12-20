// chalko check: one evaluation from a terminal or CI. It keeps no gate state and writes only .chalko/check-report.md. It reads the
// findings a person accepted, so an accepted finding is not reported again; CI machines have none, so CI counts everything.
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { evaluate } from '../evaluate/evaluate.mjs';
import { finalStatus, STATUS } from '../gate/decide.mjs';
import { GATE_OPTIONS, gateOptionsFrom } from '../gate/options.mjs';
import { reportMarkdown } from '../gate/report.mjs';
import { summaryText } from '../project/test-summary.mjs';
import { atomicWrite } from '../platform/atomic-write.mjs';
import { outputFolder } from '../platform/folder.mjs';
import { aheadOfUpstream, commitOf, sessionHead } from '../platform/git.mjs';
import { ACCEPTED_RECORD, openProjectState } from '../state/store.mjs';
import { parseCommand, pick } from './args.mjs';

export const EXIT = Object.freeze({ [STATUS.verified]: 0, [STATUS.needsReview]: 2, [STATUS.blocked]: 3 });

export const help = `Usage: chalko check [folder] [options]

Runs the project's checks once and reports the result. A person or CI runs this, so the checks
in chalko.config.json and package.json run as they are on disk. Nothing is sent to an agent.

Options:
  --base REF          Count changes since this Git ref (default: HEAD, the uncommitted changes)
  --allow-untested    Do not require a test for changed behavior
  --ignore-accepted   Also count findings accepted with chalko accept
  --max-minutes N     Time budget for all checks (default 10)
  --json              Print the result as JSON
  -h, --help          Show this help

Exit status: 0 Verified, 2 Needs review, 3 Blocked, 1 the command itself failed.`;

export const options = {
  ...pick(GATE_OPTIONS, ['allow-untested', 'max-minutes']),
  base: { type: 'string' },
  'ignore-accepted': { type: 'boolean' },
  json: { type: 'boolean' },
};

async function baseCommit(root, ref) {
  if (ref === undefined) return sessionHead(root);
  const commit = await commitOf(root, ref);
  if (!commit) throw Error('--base ' + ref + ' is not a commit in this repository');
  return commit;
}

function text(status, result, reportPath, warnings) {
  const lines = ['Chalko check: ' + status];
  for (const warning of warnings) lines.push('Warning: ' + warning);
  for (const check of result.checks) {
    lines.push(
      '  ' +
        (check.status === 'passed' ? 'pass' : 'FAIL') +
        '  ' +
        check.command.join(' ') +
        (check.tests ? '  (' + summaryText(check.tests) + ')' : ''),
    );
    for (const note of check.notes ?? []) lines.push('        ' + note);
  }
  if (result.findings.length) {
    lines.push('', 'Problems:');
    for (const [index, finding] of result.findings.entries())
      lines.push('  ' + (index + 1) + '. ' + finding.title + (finding.detail ? ': ' + finding.detail : ''));
  }
  if (result.coverage.length) {
    lines.push('', 'Not covered:');
    for (const gap of result.coverage) lines.push('  - ' + gap);
  }
  if (result.acceptedCount)
    lines.push('', result.acceptedCount + ' accepted finding(s) not counted; see chalko accept.');
  lines.push('', 'Report: ' + reportPath);
  return lines.join('\n');
}

/**
 * One evaluation, with the report written to .chalko/check-report.md.
 * @param {string} root the project folder, resolved
 * @param {{ base?: string, baseline?: Record<string, any> | null, ignoreAccepted?: boolean, trustChecks?: boolean,
 *   configPin?: string | null, options: Record<string, any> }} request
 *   options are the gate options. baseline, when given, is what the changes count from instead of a commit (base is then unused). Where the caller is not the person, trustChecks can be false, so project checks do not run on
 *   their say, and configPin holds chalko.config.json to a hash, so the caller cannot add a check by editing it.
 * @param {{ env?: NodeJS.ProcessEnv, deps?: Record<string, any> }} [context]
 * @returns {Promise<{ status: string, result: Record<string, any>, report: string }>}
 */
export async function runCheck(
  root,
  { base, baseline, ignoreAccepted = false, trustChecks = true, configPin, options },
  { env, deps = {} } = {},
) {
  const start = baseline ?? { head: await baseCommit(root, base), files: null, validators: [] };
  const accepted = ignoreAccepted
    ? new Set()
    : new Set(
        ((await (await openProjectState(root, { env })).read(ACCEPTED_RECORD))?.findings ?? []).map(item => item.key),
      );
  const result = await (deps.evaluate ?? evaluate)(
    {
      root,
      baseline: start,
      options: { ...options, trustChecks },
      accepted,
      configPin,
    },
    deps.evaluateDeps,
  );
  const status = finalStatus(result);
  const folder = await outputFolder(root);
  await atomicWrite(
    join(folder, 'check-report.md'),
    reportMarkdown({ harness: 'check', verdict: { status }, result }),
    {
      mode: 0o644,
    },
  );
  return { status, result, report: '.chalko/check-report.md' };
}

/**
 * What chalko check without --base cannot see. It counts the uncommitted changes, so work an agent committed is not among them:
 * with nothing uncommitted and HEAD ahead of its upstream, the commits are the likely work, and only --base checks them.
 */
async function unseenCommits(root, result) {
  if (!Array.isArray(result.changed) || result.changed.length) return [];
  const ahead = await aheadOfUpstream(root);
  if (!ahead) return [];
  return [
    'nothing is uncommitted, and HEAD is ' +
      ahead +
      (ahead === 1 ? ' commit' : ' commits') +
      ' ahead of its upstream, so this check saw no changes. To check committed work, run chalko check --base @{upstream}' +
      ' or with the commit the work started from.',
  ];
}

/**
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(argv, { print = console.log, cwd, env, deps = {} } = {}) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  const root = await realpath(given);
  const { status, result, report } = await runCheck(
    root,
    { base: values.base, ignoreAccepted: values['ignore-accepted'], options: gateOptionsFrom(values) },
    { env, deps },
  );
  const warnings = values.base === undefined ? await unseenCommits(root, result) : [];
  if (values.json) print(JSON.stringify({ status, ...result, warnings, snapshot: undefined }, null, 2));
  else print(text(status, result, report, warnings));
  return EXIT[status];
}
