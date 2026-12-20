// chalko status: which hooks are installed, whether chalko.config.json still matches its pin, and the last gate result.
import { realpath } from 'node:fs/promises';
import { installedHarnesses } from '../hooks/install.mjs';
import { configFingerprint, INSTALL_RECORD } from '../state/config-pin.mjs';
import { ACCEPTED_RECORD, ERROR_RECORD, FINDINGS_RECORD, openProjectState } from '../state/store.mjs';
import { parseCommand } from './args.mjs';

export const help = `Usage: chalko status [folder] [--json]

Shows the installed hooks, whether chalko.config.json still matches the version install-hooks
recorded, and the result of the last gate run.

Options:
  --json        Print the status as JSON
  -h, --help    Show this help`;

export const options = { json: { type: 'boolean' } };

/**
 * @param {string} root
 * @param {{ env?: NodeJS.ProcessEnv }} [context]
 */
export async function status(root, { env } = {}) {
  const state = await openProjectState(root, { env });
  const install = await state.read(INSTALL_RECORD);
  let config;
  try {
    const current = await configFingerprint(root);
    config = !install?.config ? 'not pinned' : install.config === current ? 'matches' : 'changed since install-hooks';
  } catch (error) {
    config = error.message;
  }
  const last = await state.read(FINDINGS_RECORD);
  // A gate that could not run after the last result leaves that result standing, so the failure is shown beside it.
  const error = await state.read(ERROR_RECORD);
  const failedSince = error?.at && (!last?.at || error.at > last.at);
  return {
    root,
    hooks: await installedHarnesses(root),
    config,
    last: last ? { at: last.at, harness: last.harness, status: last.status, open: last.findings.length } : null,
    ...(failedSince ? { failedSince: { at: error.at, harness: error.harness, error: error.error } } : {}),
    accepted: ((await state.read(ACCEPTED_RECORD))?.findings ?? []).length,
  };
}

/**
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(argv, { print = console.log, cwd, env } = {}) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  const report = await status(await realpath(given), { env });
  if (values.json) print(JSON.stringify(report, null, 2));
  else
    print(
      [
        'Hooks:      ' + (report.hooks.length ? report.hooks.join(', ') : 'none (run chalko install-hooks)'),
        'Config:     ' + report.config,
        'Last stop:  ' +
          (report.last
            ? report.last.status +
              ' (' +
              report.last.harness +
              ', ' +
              report.last.at +
              ', ' +
              report.last.open +
              ' open)'
            : 'none yet'),
        ...(report.failedSince
          ? ['Since then:  the gate could not run (' + report.failedSince.at + '): ' + report.failedSince.error]
          : []),
        'Accepted:   ' + report.accepted,
      ].join('\n'),
    );
  return 0;
}
