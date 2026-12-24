// chalko init: what the gate will run in this project, found the way the gate finds it, and the command that installs it.
// With --write it saves the project checks it found to a new chalko.config.json, where they are pinned and can be edited.
import { lstat, realpath, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseUiConfig } from '../checks/ui/config.mjs';
import { discoverUiTarget } from '../checks/ui/target.mjs';
import { readConfig } from '../project/config.mjs';
import { configuredChecks, discover, MAX_CHECKS } from '../project/discovery.mjs';
import { parseCommand } from './args.mjs';

export const help = `Usage: chalko init [folder] [--write] [--json]

Shows what the gate will run in this project, found the same way the gate finds it: the
project checks, the rendered UI check, the security scan and the criteria files. Then it
prints the install-hooks command for the agents set up here.

Options:
  --write       Save the project checks found to a new chalko.config.json, so they are
                pinned and you can edit them. An existing chalko.config.json is never changed.
  --json        Print the plan as JSON
  -h, --help    Show this help`;

export const options = { write: { type: 'boolean' }, json: { type: 'boolean' } };

const HARNESS_FOLDERS = { claude: '.claude', codex: '.codex', antigravity: '.agents' };

function describeTarget(target, root) {
  if (target.kind === 'none') return { render: false, detail: target.reason };
  const routes = ', routes ' + target.routes.join(', ');
  if (target.kind === 'static')
    return { render: true, detail: 'serves ' + (relative(root, target.dir).replaceAll('\\', '/') || '.') + routes };
  return { render: true, detail: (target.framework ? target.framework + ' dev server' : target.origin) + routes };
}

/**
 * The plan: what the gate would run here, and the config --write would save.
 * @param {string} root
 * @param {{ deps?: Record<string, any> }} [context]
 */
export async function initPlan(root, { deps = {} } = {}) {
  const manifest = await (deps.discover ?? discover)(root);
  const config = await readConfig(root);
  const ui = parseUiConfig(config.ui);
  const target = await discoverUiTarget(root, ui);
  const project = manifest.checks.filter(check => !check.builtIn);
  const present = await Promise.all(
    Object.entries(HARNESS_FOLDERS).map(async ([harness, folder]) =>
      (await lstat(join(root, folder)).catch(() => null))?.isDirectory() ? harness : null,
    ),
  );
  const harnesses = present.filter(Boolean);
  return {
    root,
    checks: project.map(check => ({
      id: check.id,
      command: check.command,
      ...(check.packageDir ? { cwd: check.packageDir } : {}),
      source: check.source,
    })),
    ui: describeTarget(target, root),
    security: manifest.security !== false,
    securityExempt: manifest.security?.exempt?.length ?? 0,
    criteria: manifest.criteriaFiles ?? [],
    harnesses,
    next:
      'chalko install-hooks --harness ' +
      (harnesses.length === 1 ? harnesses[0] : harnesses.length ? 'all' : 'claude|codex|antigravity') +
      // The rendered UI check runs the page's scripts or the project's dev server, so it waits for --trust-checks like the rest.
      (manifest.checks.length ? ' --trust-checks' : ''),
  };
}

/**
 * Creates chalko.config.json with the checks; refuses when the file, or anything at that path, exists. The checks go through the
 * parser discovery reads the file with first, so a config the gate would refuse is never written.
 */
async function writeConfig(root, checks) {
  const saved = checks.map(({ source: _source, ...check }) => check);
  if (saved.length > MAX_CHECKS)
    throw Error(
      saved.length +
        ' project checks were found, and chalko.config.json holds at most ' +
        MAX_CHECKS +
        ' checks; nothing was written. Write the file by hand with the checks that matter, or run init in a package folder.',
    );
  await configuredChecks(root, saved).catch(error => {
    throw Error('the checks found cannot be saved as they are (' + error.message + '); nothing was written', {
      cause: error,
    });
  });
  const content = JSON.stringify({ checks: saved }, null, 2) + '\n';
  try {
    await writeFile(join(root, 'chalko.config.json'), content, { flag: 'wx', mode: 0o644 });
  } catch (error) {
    if (error.code === 'EEXIST') throw Error('chalko.config.json already exists; edit it instead', { cause: error });
    throw error;
  }
}

/**
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(argv, { print = console.log, cwd, deps } = {}) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  const root = await realpath(given);
  const plan = await initPlan(root, { deps });
  if (values.write) {
    if (!plan.checks.length)
      throw Error('no project checks were found to save; add them to chalko.config.json by hand');
    await writeConfig(root, plan.checks);
  }
  if (values.json) {
    print(JSON.stringify({ ...plan, wrote: values.write ? 'chalko.config.json' : null }, null, 2));
    return 0;
  }
  const width = Math.max(0, ...plan.checks.map(check => check.id.length)) + 2;
  print(
    [
      plan.checks.length
        ? 'Project checks:'
        : 'Project checks: none found (add a test script, or checks in chalko.config.json)',
      ...plan.checks.map(
        check =>
          '  ' + check.id.padEnd(width) + check.command.join(' ') + (check.cwd ? '   (in ' + check.cwd + ')' : ''),
      ),
      'Rendered UI check: ' + (plan.ui.render ? plan.ui.detail : 'off: ' + plan.ui.detail),
      'Security scan: ' +
        (!plan.security
          ? 'off (security is false in chalko.config.json)'
          : 'on' + (plan.securityExempt ? ', except the paths in security.exempt in chalko.config.json' : '')),
      'Criteria files: ' + (plan.criteria.length ? plan.criteria.join(', ') : 'none'),
      ...(values.write ? ['', 'Wrote chalko.config.json with ' + plan.checks.length + ' check(s).'] : []),
      '',
      'Next: ' + plan.next,
    ].join('\n'),
  );
  return 0;
}
