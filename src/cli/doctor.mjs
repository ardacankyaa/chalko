// chalko doctor: whether the gate can do its job in this project, with the fix for anything that stops it. Where status says
// what happened, doctor says what will go wrong: a hook from 1.x or one that runs a CLI file that is gone, a config that no
// longer matches its pin, or a reviewer or browser the configured checks need and this machine lacks.
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { browserUnavailable } from '../checks/ui/browser.mjs';
import { UI_CHECK_ID } from '../checks/ui/run.mjs';
import { chalkoHooks } from '../hooks/install.mjs';
import { git } from '../platform/git.mjs';
import { resolveProgram } from '../platform/program.mjs';
import { discover } from '../project/discovery.mjs';
import { configFingerprint, INSTALL_RECORD } from '../state/config-pin.mjs';
import { openProjectState } from '../state/store.mjs';
import { parseCommand } from './args.mjs';

export const help = `Usage: chalko doctor [folder] [--json]

Checks that the gate can work here: Node.js and Git, the installed hooks (including hooks left
by Chalko 1.x), the config pin, and the reviewer CLIs and browser the configuration needs.
Each problem comes with its fix. Exit status 0 when nothing is wrong, 2 when something is.

Options:
  --json        Print the findings as JSON
  -h, --help    Show this help`;

export const options = { json: { type: 'boolean' } };

const MIN_NODE = 22;

/**
 * @param {string} root
 * @param {{ env?: NodeJS.ProcessEnv, deps?: Record<string, any> }} [context]
 * @returns {Promise<{ name: string, level: 'ok' | 'warn' | 'problem', detail: string, fix?: string }[]>}
 */
export async function diagnose(root, { env = process.env, deps = {} } = {}) {
  const found = [];
  const add = (name, level, detail, fix) => found.push({ name, level, detail, ...(fix ? { fix } : {}) });

  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE)
    add('node', 'problem', 'Node.js ' + process.versions.node, 'Install Node.js ' + MIN_NODE + ' or later.');
  else add('node', 'ok', 'Node.js ' + process.versions.node);

  const inGit = await (deps.git ?? git)(root, ['rev-parse', '--show-toplevel']).then(
    () => true,
    () => false,
  );
  if (inGit) add('git', 'ok', 'a Git repository');
  else
    add(
      'git',
      'warn',
      'not a Git repository: only the prompt hook can tell what a session changed',
      'Run git init, or use Claude Code or Codex, whose prompt hook records the starting point.',
    );

  const hooks = await chalkoHooks(root);
  if (!hooks.length)
    add(
      'hooks',
      'warn',
      'no Chalko hook is installed',
      'Run chalko install-hooks --harness claude, codex or antigravity.',
    );
  for (const harness of [...new Set(hooks.map(hook => hook.harness))]) {
    const own = hooks.filter(hook => hook.harness === harness);
    const fix = 'Run chalko install-hooks --harness ' + harness + ' to replace it.';
    const old = own.find(
      hook => hook.action !== 'gate' || /(^|\/)scripts\/chalko\.mjs$/.test(hook.cli.replaceAll('\\', '/')),
    );
    const gone = own.find(hook => !(deps.exists ?? existsSync)(hook.cli));
    if (old) add('hooks', 'problem', harness + ': ' + own[0].file + ' has a Chalko 1.x hook (' + old.action + ')', fix);
    else if (gone) add('hooks', 'problem', harness + ': the hook runs ' + gone.cli + ', which does not exist', fix);
    else add('hooks', 'ok', harness + ': ' + own[0].file);
  }

  const state = await openProjectState(root, { env });
  const install = await state.read(INSTALL_RECORD);
  let current = null;
  try {
    current = await configFingerprint(root);
  } catch (error) {
    add('config', 'problem', error.message, 'Fix chalko.config.json.');
  }
  if (current !== null && hooks.length) {
    if (!install?.config)
      add(
        'config',
        'problem',
        'chalko.config.json has no pin, so the gate is Blocked',
        'Run chalko install-hooks again.',
      );
    else if (install.config !== current)
      add(
        'config',
        'problem',
        'chalko.config.json changed after install-hooks, so the gate is Blocked',
        'Review the change, then run chalko install-hooks again.',
      );
    else add('config', 'ok', 'chalko.config.json matches its pin');
  }

  for (const agent of install?.reviewers ?? []) {
    const path = await (deps.resolveProgram ?? resolveProgram)(agent, {
      searchPath: env.PATH ?? env.Path ?? '',
      env,
    }).catch(() => null);
    if (path) add('reviewer', 'ok', agent + ': ' + path);
    else
      add(
        'reviewer',
        'problem',
        'the ' + agent + ' CLI the hooks review with is not on PATH',
        'Install the ' + agent + ' CLI and sign in, or install the hooks without that reviewer.',
      );
  }

  let manifest = null;
  try {
    manifest = await (deps.discover ?? discover)(root);
  } catch (error) {
    add('checks', 'problem', String(error?.message ?? error), 'Fix chalko.config.json.');
  }
  if (manifest) {
    const checks = manifest.checks ?? [];
    if (checks.some(check => !check.builtIn))
      add('checks', 'ok', checks.filter(check => !check.builtIn).length + ' project check(s)');
    else
      add(
        'checks',
        'warn',
        'no project checks were found',
        'Add a test script to package.json or checks to chalko.config.json.',
      );
    const ui = checks.find(check => check.id === UI_CHECK_ID);
    if (ui?.coverageGap)
      add(
        'ui',
        'warn',
        ui.coverageGap.replace(/^The rendered UI check did not run: /, 'the rendered UI check cannot run: '),
        'Until then a result is Needs review, not Verified.',
      );
    else if (ui?.blockedReason && ui.blockedBy !== 'browser')
      add(
        'ui',
        'problem',
        ui.blockedReason,
        'Fix ui in chalko.config.json; the rendered UI check is Blocked until then.',
      );
    else if (ui) {
      const missing = (deps.browserUnavailable ?? browserUnavailable)({ env });
      if (missing) add('browser', 'problem', missing, 'The rendered UI check is Blocked until this is fixed.');
      else add('browser', 'ok', 'the rendered UI check can start Chrome');
    }
  }
  return found;
}

const MARK = { ok: 'ok     ', warn: 'warn   ', problem: 'PROBLEM' };

/**
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(argv, { print = console.log, cwd, env, deps } = {}) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  const found = await diagnose(await realpath(given), { env, deps });
  if (values.json) print(JSON.stringify(found, null, 2));
  else
    print(
      found
        .map(
          item =>
            MARK[item.level] +
            '  ' +
            item.name.padEnd(9) +
            item.detail +
            (item.fix ? '\n' + ' '.repeat(18) + item.fix : ''),
        )
        .join('\n'),
    );
  return found.some(item => item.level === 'problem') ? 2 : 0;
}
