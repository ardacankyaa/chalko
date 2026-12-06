import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hash } from './evidence.mjs';

export const RED_BEFORE_GREEN_PREFIX = 'red-before-green:';
export const RED_ACCEPTED = Object.freeze(['failed_before', 'evidence']);
export const BASELINE_PROTOCOL = 2;

export async function snapshotDigest(folder) {
  const entries = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw Error('Snapshot holds a link: ' + relative(folder, path));
      if (entry.isDirectory()) await walk(path);
      else
        entries.push([
          relative(folder, path).split(sep).join('/'),
          createHash('sha256')
            .update(await readFile(path))
            .digest('hex'),
        ]);
    }
  }
  await walk(folder);
  return hash(entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

// Keep the isolated process's normal exit status and separately report whether the test loaded and
// produced a failure. A loader error also exits nonzero, so its exit code alone proves nothing.
const BASELINE_RUNNER = `
import {run} from 'node:test';
import {pathToFileURL} from 'node:url';
const [node, , path, marker] = process.argv;
process.argv = [node, path];
const write = process.stderr.write.bind(process.stderr);
const emit = kind => write('\\n' + marker + ' ' + kind + '\\n');
const entry = pathToFileURL(path).href + ':';
const testFrames = error => String(error?.stack ?? '').split('\\n').filter(line => /^\\s+at .*file:\\/\\//.test(line));
const isTestAssertion = error => error?.code === 'ERR_ASSERTION' && testFrames(error).some(frame => frame.includes(entry));
const isExplicitCaseFailure = error => error?.failureType === 'testCodeFailure' && error.cause?.constructor === Error &&
  !error.cause.code && error.cause.message.trim() && testFrames(error.cause)[0]?.includes(entry);
const exit = process.exit.bind(process);
let outcome;
let assertions = 0;
let executionErrors = 0;
let attributedExitCode = false;
// process.exitCode is a non-configurable accessor. Observe writes through the usual global process
// without replacing its native setter or counting assignments made by imported product code.
globalThis.process = new Proxy(process, {
  set(target, key, value) {
    const assigned = Reflect.set(target, key, value, target);
    if (assigned && key === 'exitCode') attributedExitCode = Number(target.exitCode) === 1 &&
      new Error().stack?.split('\\n')[2]?.includes(entry);
    return assigned;
  }
});
process.exit = code => {
  const caller = new Error().stack?.split('\\n')[2];
  const exitCode = Number(code ?? process.exitCode ?? 0);
  const direct = caller?.includes(entry);
  outcome = direct && exitCode === 1 ? 'test_exit' : direct && exitCode === 0 ? 'completed' : 'runtime_error';
  return exit(code);
};
process.on('uncaughtExceptionMonitor', () => { outcome = 'runtime_error'; });
process.on('exit', () => emit(outcome ?? 'indeterminate'));
for await (const event of run({files: [path], isolation: 'none'})) {
  if (event.type !== 'test:fail' || event.data.todo || event.data.skip) continue;
  const error = event.data.details?.error;
  if (error?.failureType === 'subtestsFailed') continue;
  if (isTestAssertion(error) || isTestAssertion(error?.cause) || isExplicitCaseFailure(error)) assertions++;
  else executionErrors++;
  console.error(error);
}
if (executionErrors) { outcome = 'load_error'; process.exitCode = 1; }
else if (assertions) { outcome = 'assertion'; process.exitCode = 1; }
else if (attributedExitCode && process.exitCode === 1) outcome = 'test_exit';
else if (!process.exitCode) outcome = 'completed';
`;

const latestBaselineRecord = (state, path) =>
  (state.evidence ?? []).findLast(record => record.checkId === RED_BEFORE_GREEN_PREFIX + path);
export { latestBaselineRecord };

export async function currentBaselineRecord(state, path, manifest, sealStatus) {
  const record = latestBaselineRecord(state, path);
  if (!record || record.testHash !== manifest.fileHashes?.[path] || (await sealStatus(state, record)) !== 'valid')
    return null;
  // A previously sealed nonzero exit may describe a timeout or loader failure. Recheck it with the new receipt.
  if (record.status === 'failed_before' && record.baselineProtocol !== BASELINE_PROTOCOL) return null;
  return record;
}

export async function runBaselineRegression(state, path, runCheck, deadline, now) {
  const first = state.firstCheckpoint;
  const checkpoints = join(state.root, '.chalko', 'checkpoints');
  const snapshot = first?.path ? resolve(state.root, first.path, 'files') : null;
  const fromCheckpoints = snapshot && relative(checkpoints, snapshot);
  if (
    !fromCheckpoints ||
    isAbsolute(fromCheckpoints) ||
    fromCheckpoints === '..' ||
    fromCheckpoints.startsWith('..' + sep)
  ) {
    return { status: 'unavailable', reason: 'No snapshot of the code before this task’s repairs' };
  }
  let copy;
  try {
    if (deadline - now() < 5000)
      return { status: 'error', reason: 'No time left to run the test on the code before the repairs' };
    copy = await mkdtemp(join(state.root, '.chalko', 'red-'));
    await cp(snapshot, copy, { recursive: true });
    if (!first.filesDigest || (await snapshotDigest(copy)) !== first.filesDigest) {
      return { status: 'unavailable', reason: 'The snapshot of the code before the repairs changed or is incomplete' };
    }
    const bytes = await readFile(join(state.root, path));
    if (hash(bytes) !== state.manifest.fileHashes?.[path])
      return { status: 'error', reason: 'The regression test changed before baseline execution' };
    const test = join(copy, path);
    await mkdir(dirname(test), { recursive: true });
    await writeFile(test, bytes);
    const runId = randomUUID();
    const runner = join(copy, '.chalko-baseline-' + runId + '.mjs');
    await writeFile(runner, BASELINE_RUNNER, { flag: 'wx' });
    const remaining = deadline - now();
    if (remaining <= 0)
      return { status: 'error', reason: 'No time left to run the test on the code before the repairs' };
    const marker = 'CHALKO_BASELINE_' + runId;
    const command = [
      process.execPath,
      '--permission',
      '--frozen-intrinsics',
      '--no-warnings',
      '--allow-fs-read=' + copy,
      '--allow-fs-read=' + join(state.root, 'node_modules'),
      runner,
      test,
      marker,
    ];
    const result = await runCheck({
      command,
      cwd: copy,
      timeoutMs: Math.max(1, Math.min(state.options.timeoutMs, remaining)),
    });
    const receipt = String(result?.output ?? '')
      .split(/\r?\n/)
      .findLast(line => line.startsWith(marker + ' '))
      ?.slice(marker.length + 1);
    if (!result?.reason && !result?.termination) {
      if (result?.status === 'passed' && result.exitCode === 0 && receipt === 'completed')
        return { status: 'passed_before', result };
      if (result?.status === 'failed' && result.exitCode === 1 && ['test_exit', 'assertion'].includes(receipt)) {
        return { status: 'failed_before', result };
      }
    }
    const reason =
      receipt === 'load_error'
        ? 'The regression test could not load or stopped before its assertion'
        : receipt === 'runtime_error'
          ? 'The regression test stopped with an uncaught runtime error'
          : 'No successful startup and explicit regression failure were recorded';
    return { status: 'error', reason: String(result?.reason || reason).slice(0, 300), result };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'unavailable' : 'error', reason: String(error.message).slice(0, 300) };
  } finally {
    if (copy) await rm(copy, { recursive: true, force: true }).catch(() => {});
  }
}
