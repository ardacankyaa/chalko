// chalko check: one evaluation from a terminal or CI. It keeps no gate state and writes only .chalko/check-report.md. It reads the
// findings a person accepted, so an accepted finding is not reported again; CI machines have none, so CI counts everything.
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { evaluate } from '../evaluate/evaluate.mjs';
import { finalStatus, STATUS } from '../gate/decide.mjs';
import { GATE_OPTIONS, gateOptionsFrom } from '../gate/options.mjs';
import { reportMarkdown } from '../gate/report.mjs';
import { atomicWrite } from '../platform/atomic-write.mjs';
import { outputFolder } from '../platform/folder.mjs';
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

const git = promisify(execFile);

async function commitOf(root, ref) {
  if (!/^[A-Za-z0-9._\/^~@{}-]{1,200}$/.test(ref) || ref.startsWith('-')) throw Error('Invalid --base: ' + ref);
  try {
    return (
      await git('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], { cwd: root })
    ).stdout.trim();
  } catch {
    if (ref === 'HEAD') return null;
    throw Error('--base ' + ref + ' is not a commit in this repository');
  }
}

function text(status, result, reportPath) {
  const lines = ['Chalko check: ' + status];
  for (const check of result.checks)
    lines.push('  ' + (check.status === 'passed' ? 'pass' : 'FAIL') + '  ' + check.command.join(' '));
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

export async function run(argv, { print = console.log, cwd, env, deps = {} } = {}) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  const root = await realpath(given);
  const gateOptions = { ...gateOptionsFrom(values), trustChecks: true };
  const head = await commitOf(root, values.base ?? 'HEAD');
  const accepted = values['ignore-accepted']
    ? new Set()
    : new Set(
        ((await (await openProjectState(root, { env })).read(ACCEPTED_RECORD))?.findings ?? []).map(item => item.key),
      );
  const result = await (deps.evaluate ?? evaluate)(
    { root, baseline: { head, files: null, validators: [] }, options: gateOptions, accepted },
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
  if (values.json) print(JSON.stringify({ status, ...result, snapshot: undefined }, null, 2));
  else print(text(status, result, '.chalko/check-report.md'));
  return EXIT[status];
}
