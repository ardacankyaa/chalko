// The chalko command: finds the subcommand, prints help, and turns errors into one line and exit status 1.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import * as accept from './accept.mjs';
import * as check from './check.mjs';
import * as doctor from './doctor.mjs';
import * as init from './init.mjs';
import * as installHooks from './install-hooks.mjs';
import * as mcp from './mcp.mjs';
import * as status from './status.mjs';
import { gateMain } from '../gate/hook.mjs';
import { GATE_COMMAND_OPTIONS } from '../gate/options.mjs';

const gate = {
  help: `Usage: chalko gate --harness claude|codex|antigravity --root DIR [options]

The Stop hook itself. Claude Code, Codex and Antigravity run it with one JSON event on stdin;
it prints one decision as JSON. install-hooks writes this command for you. Any error lets the
agent stop, with a message saying the work was not verified.

Options: the gate options of install-hooks, plus --prompt-snapshot for the UserPromptSubmit hook.`,
  options: { ...GATE_COMMAND_OPTIONS, args: { type: 'string' } },
  run: (argv, io) => gateMain(argv, io),
};

const COMMANDS = { init, 'install-hooks': installHooks, check, status, doctor, accept, mcp, gate };

export const version = () => JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export const help = () => `Chalko ${version()}: a completion gate for coding agents.

Usage: chalko <command> [folder] [options]

Commands:
  init            Show what the gate will run here and how to install it
  install-hooks   Add the Stop hook for Claude Code, Codex or Antigravity
  check           Run the checks once and print the result (exit 0, 2 or 3)
  status          Show the hooks, the config pin and the last gate result
  doctor          Find what would stop the gate from working here, with fixes
  accept          Accept a review, visual or security finding (interactive terminal only)
  mcp             Serve the gate to an agent over MCP (stdio)
  gate            The Stop hook itself; agent harnesses run it

Run chalko <command> --help for its options.`;

/** True when --help or -h appears as an option. Tokens keep option values apart, so `--reason -h` is a reason, not a request. */
function asksForHelp(argv, options) {
  const { tokens } = parseArgs({
    args: argv,
    options: { ...options, help: { type: 'boolean', short: 'h' } },
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  return tokens.some(token => token.kind === 'option' && token.name === 'help');
}

/** Runs one command and returns its exit status. */
export async function main(argv, io = {}) {
  const print = io.print ?? console.log;
  const printError = io.printError ?? console.error;
  const [name, ...rest] = argv;
  if (!name || name === '--help' || name === '-h' || name === 'help') {
    print(help());
    return name ? 0 : 1;
  }
  if (name === '--version' || name === '-v') {
    print(version());
    return 0;
  }
  const command = COMMANDS[name];
  if (!command) {
    printError('chalko: unknown command ' + JSON.stringify(name) + '. Run chalko --help.');
    return 1;
  }
  if (asksForHelp(rest, command.options)) {
    print(command.help);
    return 0;
  }
  try {
    return await command.run(rest, { ...io, print, version: version() });
  } catch (error) {
    printError('chalko ' + name + ': ' + String(error?.message ?? error));
    return 1;
  }
}
