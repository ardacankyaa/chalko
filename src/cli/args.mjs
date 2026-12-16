import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

/**
 * Parses one command's arguments: its options plus at most one project folder, which defaults to the current folder. Unknown
 * options are errors.
 */
export function parseCommand(argv, options, { cwd = process.cwd() } = {}) {
  const { values, positionals } = parseArgs({ args: argv, options, strict: true, allowPositionals: true });
  if (positionals.length > 1) throw Error('Unexpected argument: ' + positionals[1]);
  return { values, root: resolve(cwd, positionals[0] ?? '.') };
}

/** Picks some of a parseArgs option table, so a command accepts only the options that mean something to it. */
export const pick = (table, keys) => Object.fromEntries(keys.map(key => [key, table[key]]));
