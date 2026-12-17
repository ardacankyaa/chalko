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
import { commitOf, sessionHead } from '../platform/git.mjs';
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

function text(status, result, reportPath) {
  const lines = ['Chalko check: ' + status];
  for (const check of result.checks)
    lines.push(
      '  ' +
        (check.status === 'passed' ? 'pass' : 'FAIL') +
        '  ' +
        check.command.join(' ') +
        (check.tests ? '  (' + summaryText(check.tests) + ')' : ''),
    );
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
 * @param {{ base?: string, ignoreAccepted?: boolean, trustChecks?: boolean, configPin?: string | null, options: Record<string, any> }} request
 *   options are the gate options. Where the caller is not the person, trustChecks can be false, so project checks do not run on
 *   their say, and configPin holds chalko.config.json to a hash, so the caller cannot add a check by editing it.
 * @param {{ env?: NodeJS.ProcessEnv, deps?: Record<string, any> }} [context]
 * @returns {Promise<{ status: string, result: Record<string, any>, report: string }>}
 */
export async function runCheck(
  root,
  { base, ignoreAccepted = false, trustChecks = true, configPin, options },
  { env, deps = {} } = {},
) {
  const head = await baseCommit(root, base);
  const accepted = ignoreAccepted
    ? new Set()
    : new Set(
        ((await (await openProjectState(root, { env })).read(ACCEPTED_RECORD))?.findings ?? []).map(item => item.key),
      );
  const result = await (deps.evaluate ?? evaluate)(
    {
      root,
      baseline: { head, files: null, validators: [] },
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
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(argv, { print = console.log, cwd, env, deps = {} } = {}) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  const { status, result, report } = await runCheck(
    await realpath(given),
    { base: values.base, ignoreAccepted: values['ignore-accepted'], options: gateOptionsFrom(values) },
    { env, deps },
  );
  if (values.json) print(JSON.stringify({ status, ...result, snapshot: undefined }, null, 2));
  else print(text(status, result, report));
  return EXIT[status];
}
