// The command the built-in chalko:ui check runs: node main.mjs --root <folder> [--json]. Exit status 0 passed, 1 failed, 2 could
// not run.
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openServers, runUiCheck } from './run.mjs';

const stopServers = () => Promise.allSettled([...openServers].map(server => server.close()));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stopServers().finally(() => process.exit(130)));

try {
  const { values } = parseArgs({
    options: { root: { type: 'string', default: '.' }, json: { type: 'boolean', default: false } },
  });
  const result = await runUiCheck(await realpath(resolve(values.root)));
  console.log(values.json ? JSON.stringify({ ...result, text: undefined }) : result.text);
  process.exitCode = result.passed ? 0 : result.unavailable ? 2 : 1;
} catch (error) {
  console.log('The Chalko UI check could not run: ' + String(error.message).slice(0, 400));
  process.exitCode = 2;
}
