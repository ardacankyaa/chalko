import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseArguments } from '../scripts/chalko.mjs';
import { createTask, saveTask, readTaskSnapshot } from '../scripts/chalko/harness.mjs';
import { stopSupervisor, supervisorStatus } from '../scripts/chalko/supervisor.mjs';
const cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url)),
  exec = promisify(execFile);
async function invoke(args) {
  try {
    return {
      code: 0,
      ...(await exec(process.execPath, [cli, ...args], { timeout: 20000, maxBuffer: 300000, windowsHide: true })),
    };
  } catch (e) {
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}
// Windows keeps an exiting supervisor's working directory locked briefly after stopSupervisor returns.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-background-cli-'));
  t.after(async () => {
    await stopSupervisor(root);
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node check.mjs' } }));
  await writeFile(
    join(root, 'check.mjs'),
    "import{writeFileSync}from'node:fs';writeFileSync('.chalko/check-ran.txt','actual unattended check');",
  );
  return root;
}
async function until(fn) {
  const end = Date.now() + 16000;
  while (Date.now() < end) {
    const r = await fn();
    if (r) return r;
    await new Promise(r => setTimeout(r, 30));
  }
  throw Error('Background process did not reach its expected checkpoint');
}
test('single background command returns before independently running saved checks without a second prompt', async t => {
  const root = await fixture(t),
    r = await invoke(['fix', root, '--background', '--checks-only', '--trust-checks', '--json']);
  assert.equal(r.code, 2, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.background.requested, true);
  assert.ok(report.background.supervisor.pid);
  assert.notEqual(report.gate.status, 'Verified');
  const ended = await until(async () => {
    const x = await supervisorStatus(root);
    if (['blocked', 'failed'].includes(x.phase)) assert.fail(JSON.stringify(x));
    return x.phase === 'needs_review' ? x : null;
  });
  assert.equal(await readFile(join(root, '.chalko/check-ran.txt'), 'utf8'), 'actual unattended check');
  const saved = await readTaskSnapshot(root);
  assert.equal(saved.id, report.taskId);
  assert.equal(saved.id, ended.taskId);
  assert.equal(saved.calls, 0);
  assert.equal(saved.evidence[0].exitCode, 0);
  assert.equal(saved.options.checksOnly, true);
});
test('background resume keeps a future quota deadline and refuses replacement of its live supervisor task', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  s.status = 'waiting_limit';
  s.retryAt = new Date(Date.now() + 3600000).toISOString();
  await saveTask(s);
  const r = await invoke(['resume', root, '--background', '--json']);
  assert.equal(r.code, 2, r.stderr);
  await until(async () => {
    const x = await supervisorStatus(root);
    return x.phase === 'waiting_limit';
  });
  await assert.rejects(access(join(root, '.chalko/check-ran.txt')), { code: 'ENOENT' });
  assert.equal((await readTaskSnapshot(root)).retryAt, s.retryAt);
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8'),
    replacement = await invoke(['fix', root, '--background', '--new', '--checks-only', '--json']);
  assert.equal(replacement.code, 1);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
});
test('background mode never bypasses reconciliation for an interrupted mutation', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'fix', { checksOnly: true });
  s.pendingMutation = true;
  s.status = 'blocked';
  s.stopReason = 'Interrupted mutation';
  await saveTask(s);
  const r = await invoke(['resume', root, '--background', '--json']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(JSON.parse(r.stdout).pendingMutation, true);
  assert.equal((await supervisorStatus(root)).phase, 'not_started');
});
test('background flags are explicit and cannot be silently ignored on status/pause/doctor', () => {
  assert.equal(parseArguments(['audit', '.', '--background']).flags.background, true);
  for (const args of [
    ['status', '.', '--background'],
    ['pause', '.', '--background'],
    ['doctor', '.', '--background'],
    ['fix', '.', '--background', '--watch'],
  ])
    assert.throws(() => parseArguments(args));
});
