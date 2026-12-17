// chalko install-hooks: the command-line side of src/hooks/install.mjs.
import { realpath } from 'node:fs/promises';
import { installHooks } from '../hooks/install.mjs';
import { GATE_OPTIONS, gateOptionsFrom } from '../gate/options.mjs';
import { HARNESSES } from '../gate/protocol.mjs';
import { parseCommand } from './args.mjs';

export const help = `Usage: chalko install-hooks [folder] --harness claude|codex|antigravity|all [options]

Adds the Chalko Stop hook (and, for Claude Code and Codex, a prompt snapshot hook) to the
project's hook files, replacing any older Chalko entry. Other settings and hooks are kept.
Also records chalko.config.json, so the gate refuses to run if it changes afterwards.

Options:
  --harness NAME        claude, codex, antigravity or all (required)
  --trust-checks        Let the gate run the project's checks and the rendered UI check, which
                        runs the page's scripts; for Claude Code, also add exact allow rules
                        for the project's checks. Codex rules are printed for you to add.
  --max-rounds N        Times the agent is sent back before the person decides (default 3)
  --max-minutes N       Time budget per stop (default 10)
  --allow-untested      Do not require a test for changed behavior
  --agent NAME          Review the changed source with claude or codex (your own signed-in CLI)
  --model ID            The reviewer's model
  --effort LEVEL        The reviewer's effort: low, medium, high, xhigh or max
  --visual-agent NAME   Review the rendered UI check's screenshots with claude or codex
  --visual-model ID     The visual reviewer's model
  --visual-effort LEVEL The visual reviewer's effort
  --max-calls N         Reviewer calls per prompt, source and visual together (default 8)
  --report-preexisting  Report problems measured before the session instead of sending the
                        agent back once for them
  --dry-run             Show the changes without writing anything
  --uninstall           Remove Chalko's hooks and allow rules
  --json                Print the result as JSON
  -h, --help            Show this help`;

export const options = {
  ...GATE_OPTIONS,
  harness: { type: 'string' },
  'dry-run': { type: 'boolean' },
  uninstall: { type: 'boolean' },
  json: { type: 'boolean' },
};

const NOTES = {
  claude: 'Claude Code loads .claude/settings.local.json without a restart. Keep that file out of Git.',
  codex: 'Codex: trust the project .codex folder, then review and trust the Chalko hooks in /hooks.',
  antigravity: 'Antigravity: trust the workspace once and check that .agents/hooks.json is loaded.',
};

/**
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(argv, { print = console.log, cwd, env, deps = {} } = {}) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  if (!values.harness) throw Error('--harness is required: ' + HARNESSES.join(', ') + ' or all');
  const harnesses = values.harness === 'all' ? [...HARNESSES] : [values.harness];
  if (!HARNESSES.includes(harnesses[0])) throw Error('--harness must be one of ' + HARNESSES.join(', ') + ' or all');
  const result = await (deps.installHooks ?? installHooks)({
    root: await realpath(given),
    harnesses,
    options: gateOptionsFrom(values),
    uninstall: values.uninstall === true,
    dryRun: values['dry-run'] === true,
    env,
  });
  if (values.json) {
    print(JSON.stringify(result, null, 2));
    return 0;
  }
  const lines = [];
  for (const change of result.changes) {
    lines.push((result.dryRun ? 'would be ' : '') + change.action + ': ' + change.file);
    if (result.dryRun && change.content) lines.push(change.content.trimEnd());
  }
  if (!result.uninstall) {
    if (values['trust-checks'])
      lines.push(
        '',
        result.checks.length ? 'Trusted checks: ' + result.checks.join('; ') : 'No checks qualify for allow rules.',
      );
    else
      lines.push(
        '',
        'Project checks and the rendered UI check will not run: add --trust-checks to let the gate run them.',
      );
    if (result.codexRules) lines.push('', 'Codex allow rules to review and add yourself:', result.codexRules);
    lines.push('', ...harnesses.map(harness => NOTES[harness]));
  }
  print(lines.join('\n'));
  return 0;
}
