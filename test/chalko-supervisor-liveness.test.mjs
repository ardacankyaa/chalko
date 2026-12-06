import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createTask, saveTask, readTaskSnapshot } from '../scripts/chalko/harness.mjs';
import { supervisorStatus } from '../scripts/chalko/supervisor.mjs';
test('a lost supervisor reports interruption and a concrete next step without erasing saved task/quota state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-liveness-'));
  let child;
  t.after(async () => {
    if (child?.exitCode === null && child?.signalCode === null) {
      const closed = new Promise(r => child.once('close', r));
      child.kill();
      await closed;
    }
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), '{}');
  const task = await createTask(root, 'audit', { checksOnly: true });
  task.status = 'waiting_limit';
  task.retryAt = new Date(Date.now() + 3600000).toISOString();
  await saveTask(task);
  child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../scripts/chalko/supervisor-entry.mjs', import.meta.url)), root],
    { windowsHide: true, stdio: 'ignore' },
  );
  child.once('error', () => {});
  const end = Date.now() + 10000;
  while ((await supervisorStatus(root)).phase !== 'waiting_limit') {
    if (Date.now() > end) throw Error('Owned supervisor did not enter wait');
    await new Promise(r => setTimeout(r, 20));
  }
  const closed = new Promise(r => child.once('close', r));
  child.kill('SIGKILL');
  await closed;
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8'),
    status = await supervisorStatus(root);
  assert.equal(status.phase, 'interrupted');
  assert.equal(status.recordedPhase, 'waiting_limit');
  assert.equal(status.running, false);
  assert.match(status.reason, /restart supervision/i);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
  const saved = await readTaskSnapshot(root);
  assert.equal(saved.id, task.id);
  assert.equal(saved.retryAt, task.retryAt);
  assert.equal(saved.calls, 0);
  const path = join(root, '.chalko/supervisor/state.json'),
    journal = JSON.parse(await readFile(path, 'utf8'));
  journal.phase = 'needs_review';
  journal.reason = 'Agent call budget reached';
  await writeFile(path, JSON.stringify(journal));
  assert.equal((await supervisorStatus(root)).phase, 'needs_review');
});

test('a moved-project supervisor journal reports its original root without rewriting it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-moved-'));
  t.after(async () => {
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await new Promise((ok, bad) => {
    child.once('error', bad);
    child.once('exit', ok);
  });
  const folder = join(root, '.chalko/supervisor'),
    path = join(folder, 'state.json'),
    oldRoot = join(root, 'old');
  await mkdir(folder, { recursive: true });
  const dead = JSON.stringify({ schema: 1, root: oldRoot, pid: child.pid, nonce: 'old-owner', phase: 'waiting_limit' });
  await writeFile(path, dead);
  const moved = await supervisorStatus(root);
  assert.equal(moved.phase, 'interrupted');
  assert.equal(moved.running, false);
  assert.equal(moved.recordedRoot, oldRoot);
  assert.match(moved.reason, /previous project folder/i);
  assert.equal(await readFile(path, 'utf8'), dead);
  const live = JSON.stringify({ ...JSON.parse(dead), pid: process.pid });
  await writeFile(path, live);
  const ambiguous = await supervisorStatus(root);
  assert.equal(ambiguous.phase, 'blocked');
  assert.equal(ambiguous.running, true);
  assert.match(ambiguous.reason, /still alive/i);
  assert.equal(await readFile(path, 'utf8'), live);
});
