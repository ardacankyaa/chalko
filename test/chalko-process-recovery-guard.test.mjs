import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, link, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { supervisorRecoveryBlock, interruptionUnresolved } from '../scripts/chalko/process-recovery.mjs';
const stamp = () => new Date().toISOString();
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-process-recovery-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await mkdir(join(root, '.chalko/supervisor'), { recursive: true });
  const path = join(root, '.chalko/supervisor/state.json');
  return {
    root,
    path,
    record: {
      schema: 1,
      root,
      nonce: 'episode',
      taskId: 'task',
      pid: 99999999,
      phase: 'stopped',
      childPid: null,
      childLaunchPending: false,
    },
  };
}
const store = (f, record = f.record) => writeFile(f.path, JSON.stringify(record));

test('missing supervisor journal permits normal work without creating state', async t => {
  const f = await fixture(t);
  assert.equal(await supervisorRecoveryBlock(f.root), null);
  await assert.rejects(readFile(f.path), { code: 'ENOENT' });
});
test('uncertain task interruption uses one conservative shared predicate', () => {
  for (const record of [
    null,
    undefined,
    { termination: 'confirmed', terminationConfirmedAt: stamp() },
    {
      termination: 'confirmed',
      terminationConfirmedAt: stamp(),
      processes: [{ confirmed: true }],
      terminationUnconfirmed: [],
    },
    { termination: 'unconfirmed', reconciledAt: stamp() },
  ])
    assert.equal(interruptionUnresolved(record), false, JSON.stringify(record));
  for (const record of [
    true,
    {},
    { termination: 'confirmed' },
    { termination: 'confirmed', terminationConfirmedAt: 'bad' },
    { termination: 'pending' },
    { termination: 'unknown' },
    { termination: 'confirmed', processes: [{ confirmed: false }] },
    { termination: 'confirmed', terminationUnconfirmed: [123] },
    { termination: 'confirmed', processes: {} },
    { termination: 'unconfirmed', reconciledAt: 'bad' },
  ])
    assert.equal(interruptionUnresolved(record), true, JSON.stringify(record));
});
for (const phase of ['starting', 'running', 'waiting_limit', 'recovering'])
  test('a dead ' + phase + ' supervisor without durable child receipts remains unresolved', async t => {
    const f = await fixture(t);
    f.record.phase = phase;
    await store(f);
    assert.match((await supervisorRecoveryBlock(f.root)).reason, /without durable child-start or exit evidence/);
  });
test('a legacy active journal missing its owner PID does not imply no child was launched', async t => {
  const f = await fixture(t);
  f.record.phase = 'running';
  delete f.record.pid;
  await store(f);
  assert.ok(await supervisorRecoveryBlock(f.root));
});
test('a dead waiting owner with observed ordinary CLI exit may recover without fabricating proof', async t => {
  const f = await fixture(t);
  f.record.phase = 'waiting_limit';
  f.record.childExit = { pid: 99999998, code: 2, signal: null, observedAt: stamp() };
  await store(f);
  const before = await readFile(f.path, 'utf8');
  assert.equal(await supervisorRecoveryBlock(f.root), null);
  assert.equal(await readFile(f.path, 'utf8'), before);
});
test('an abnormal observed CLI exit without a tree receipt requires inspection', async t => {
  const f = await fixture(t);
  f.record.childExit = { pid: 99999998, code: null, signal: 'SIGKILL', observedAt: stamp() };
  await store(f);
  assert.ok(await supervisorRecoveryBlock(f.root));
});

test('the running supervisor own native CLI and launch-handshake window are allowed', async t => {
  const f = await fixture(t);
  f.record.pid = process.ppid;
  f.record.phase = 'running';
  f.record.childPid = process.pid;
  await store(f);
  assert.equal(await supervisorRecoveryBlock(f.root, { taskId: 'task' }), null);
  f.record.childPid = null;
  f.record.childLaunchPending = true;
  await store(f);
  assert.equal(await supervisorRecoveryBlock(f.root, { taskId: 'task' }), null);
  assert.ok(await supervisorRecoveryBlock(f.root, { taskId: 'another-task' }));
  assert.ok(await supervisorRecoveryBlock(f.root, { processId: process.pid + 1, parentProcessId: 0 }));
});
test('embedded supervisor execution permits its own dispatch but never an explicit unknown stop', async t => {
  const f = await fixture(t);
  Object.assign(f.record, {
    phase: 'running',
    pid: process.pid,
    processLifetimeOwned: false,
    childLaunchPending: true,
  });
  await store(f);
  assert.equal(await supervisorRecoveryBlock(f.root, { taskId: 'task' }), null);
  f.record.childTermination = { pid: 123, confirmed: false, scope: 'process-tree' };
  await store(f);
  assert.ok(await supervisorRecoveryBlock(f.root));
  f.record.phase = 'stopped';
  await store(f);
  assert.ok(await supervisorRecoveryBlock(f.root));
});

test('oversized and malformed journals are actionable blocks, never absent state', async t => {
  const f = await fixture(t);
  for (const text of ['{bad', 'x'.repeat(262145)]) {
    await writeFile(f.path, text);
    assert.match((await supervisorRecoveryBlock(f.root)).reason, /journal/);
  }
});
test('hard-linked journal evidence is rejected without modifying its bytes', async t => {
  const f = await fixture(t);
  await store(f);
  const duplicate = join(f.root, 'duplicate.json');
  await link(f.path, duplicate);
  assert.match((await supervisorRecoveryBlock(f.root)).reason, /regular file/);
  assert.equal(await readFile(f.path, 'utf8'), await readFile(duplicate, 'utf8'));
});
test('a supervisor journal linked outside its project is rejected', async t => {
  const f = await fixture(t),
    outside = join(f.root, 'elsewhere.json');
  await writeFile(outside, JSON.stringify(f.record));
  try {
    await symlink(outside, f.path, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip('file symlink creation unavailable on this host');
      return;
    }
    throw error;
  }
  assert.ok(await supervisorRecoveryBlock(f.root));
});
