// chalko mcp: the command-line side of src/mcp/server.mjs.
import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createHandler, serve } from '../mcp/server.mjs';
import { sessionHead } from '../platform/git.mjs';
import { configFingerprint } from '../state/config-pin.mjs';
import { gateOptionsFrom, GATE_OPTIONS } from '../gate/options.mjs';
import { pick } from './args.mjs';

export const help = `Usage: chalko mcp [folder] [options]

Serves the gate over MCP on stdin and stdout, for an agent or client that wants to ask it
directly. The tools are gate_status, findings and run_check; none accepts a finding.
Without a folder it only describes itself and reads no project.

Options:
  --trust-checks      Let run_check run the project's checks and the rendered UI check
  --allow-untested    Do not require a test for changed behavior
  --max-minutes N     Time budget for run_check (default 10)
  -h, --help          Show this help`;

export const options = pick(GATE_OPTIONS, ['trust-checks', 'allow-untested', 'max-minutes']);

/**
 * Serves until stdin closes. The folder is optional here, unlike the other commands: without it the server is discovery only.
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(argv, { cwd = process.cwd(), env, version, io = {} } = {}) {
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  if (positionals.length > 1) throw Error('Unexpected argument: ' + positionals[1]);
  let project = null;
  if (positionals.length) {
    const root = await realpath(resolve(cwd, positionals[0])).catch(() => null);
    if (!root || !(await stat(root)).isDirectory()) throw Error('not a folder: ' + positionals[0]);
    project = {
      root,
      trustChecks: values['trust-checks'] === true,
      options: gateOptionsFrom(values),
      startPin: await configFingerprint(root),
      startHead: await sessionHead(root),
    };
  } else if (Object.keys(values).length)
    throw Error('--trust-checks, --allow-untested and --max-minutes need a project folder');
  await serve(createHandler({ project, version, env }), io);
  return 0;
}
