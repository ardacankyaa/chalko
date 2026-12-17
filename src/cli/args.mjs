import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

/**
 * Parses one command's arguments: its options plus at most one project folder, which defaults to the current folder. Unknown
 * options are errors. The values' types follow the option table, so they are left open here.
 * @returns {{ values: Record<string, any>, root: string }}
 */
export function parseCommand(argv, options, { cwd = process.cwd() } = {}) {
  const { values, positionals } = parseArgs({ args: argv, options, strict: true, allowPositionals: true });
  if (positionals.length > 1) throw Error('Unexpected argument: ' + positionals[1]);
  return { values, root: resolve(cwd, positionals[0] ?? '.') };
}

/** Picks some of a parseArgs option table, so a command accepts only the options that mean something to it. */
export const pick = (table, keys) => Object.fromEntries(keys.map(key => [key, table[key]]));

/**
 * What main.mjs hands each command; a test passes its own values in their place.
 * @typedef {Record<string, any>} CommandIo
 * @property {(text: string) => void} [print]
 * @property {string} [cwd]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {Record<string, any>} [deps] replacements for the functions a command calls
 * @property {string} [version]
 * @property {NodeJS.ReadStream} [stdin]
 * @property {NodeJS.WriteStream} [stdout]
 * @property {Record<string, any>} [io] the MCP server's streams
 */
