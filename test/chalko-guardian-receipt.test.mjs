import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGuardian, supervise, writeReceipt } from '../scripts/chalko/posix-guardian.mjs';
import { registerManagedProcess, terminateProcessTree } from '../scripts/chalko/process.mjs';

// The POSIX guardian records its target's process-group id in a receipt. After the guardian exits, the owner
// confirms termination only when that group has no member left; without a trustworthy receipt it stays unconfirmed.
const posix = process.platform === 'linux' || process.platform === 'darwin';
const guardian = fileURLToPath(new URL('../scripts/chalko/posix-guardian.mjs', import.meta.url));

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
// An already exited guardian, registered as the owner registers a guarded launch.
function exitedGuardian(receipt) {
  const child = new EventEmitter();
  child.pid = 99999999;
  child.exitCode = 0;
  child.signalCode = null;
  child.kill = () => {
    throw Error('An exited guardian must not be signalled');
  };
  const unregister = registerManagedProcess(child, [
    process.execPath,
    guardian,
    String(process.pid),
    String(Date.now() + 60000),
    '--receipt=' + receipt,
  ]);
  return { child, unregister };
}

test('the guardian writes its receipt exclusively and never replaces an existing file', async t => {
  const root = await folder(t);
  const file = join(root, 'target.pgid');
  writeReceipt(file, 4321);
  assert.equal(await readFile(file, 'utf8'), '4321');
  writeReceipt(file, 9876);
  assert.equal(await readFile(file, 'utf8'), '4321', 'An existing receipt must not be overwritten');
});

test('the guardian records the detached target pid in its receipt', () => {
  const written = [];
  const child = new EventEmitter();
  child.pid = 5150;
  const handle = supervise({
    owner: 4242,
    deadline: Date.now() + 60000,
    command: 'node',
    receipt: '/tmp/receipt.pgid',
    writeReceipt: (file, pgid) => written.push([file, pgid]),
    getPpid: () => 4242,
    spawnProcess: (command, args, options) => {
      assert.equal(options.detached, true, 'The target must lead its own process group');
      return child;
    },
    signals: { on() {}, off() {} },
    setExitCode() {},
  });
  handle.finish(0);
  assert.deepEqual(written, [['/tmp/receipt.pgid', 5150]]);
});

for (const [signal, expected] of [
  ['SIGINT', 'SIGKILL'],
  ['SIGTERM', 'SIGTERM'],
])
  test('a ' + signal + ' that arrives while the target starts still records the receipt and reaches the target', () => {
    // Before, the handlers were installed after the spawn: a stop in between ended the guardian by the default action, so
    // no receipt was written and the target outlived it.
    const written = [],
      sent = [];
    const signals = new EventEmitter();
    const child = new EventEmitter();
    child.pid = 6262;
    const handle = supervise({
      owner: 4242,
      deadline: Date.now() + 60000,
      command: 'node',
      receipt: '/tmp/receipt.pgid',
      writeReceipt: (file, pgid) => written.push(pgid),
      getPpid: () => 4242,
      kill: (pid, sig) => sent.push([pid, sig]),
      spawnProcess: () => {
        signals.emit(signal);
        return child;
      },
      signals,
      setExitCode() {},
    });
    try {
      assert.deepEqual(written, [6262]);
      assert.deepEqual(sent[0], [-6262, expected], 'the startup signal reaches the detached target group');
    } finally {
      handle.finish(0);
    }
  });

test('an empty receipt argument is refused with the containment sentinel', () => {
  let code = null,
    stderr = '';
  runGuardian(['4242', String(Date.now() + 60000), '--receipt=', 'node'], {
    platform: 'linux',
    getPpid: () => 4242,
    stderr: { write: text => (stderr += text) },
    setExitCode: value => (code = value),
    spawnProcess: () => {
      throw Error('no child may start with an invalid receipt');
    },
  });
  assert.equal(code, 125);
  assert.equal(stderr.trim(), 'CHALKO POSIX process containment unavailable.');
});

test('a receipt whose target group is gone confirms termination and is removed', { skip: !posix }, async t => {
  const root = await folder(t);
  const target = spawn(process.execPath, ['-e', ''], { detached: true, stdio: 'ignore' });
  await new Promise(done => target.once('close', done));
  const receipt = join(root, 'target.pgid');
  await writeFile(receipt, String(target.pid), { flag: 'wx', mode: 0o600 });
  const { child, unregister } = exitedGuardian(receipt);
  try {
    const outcome = await terminateProcessTree(child);
    assert.equal(outcome.scope, 'guardian');
    assert.equal(outcome.confirmed, true, JSON.stringify(outcome));
    await assert.rejects(access(receipt), { code: 'ENOENT' }, 'A read receipt must be removed');
  } finally {
    unregister();
  }
});

test('a receipt whose target group still has a member stays unconfirmed', { skip: !posix, timeout: 15000 }, async t => {
  const root = await folder(t);
  const target = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => {
    try {
      process.kill(-target.pid, 'SIGKILL');
    } catch {}
  });
  const receipt = join(root, 'target.pgid');
  await writeFile(receipt, String(target.pid), { flag: 'wx', mode: 0o600 });
  const { child, unregister } = exitedGuardian(receipt);
  try {
    const outcome = await terminateProcessTree(child);
    assert.equal(outcome.confirmed, false);
    assert.equal(outcome.reason, 'process_group_present');
  } finally {
    unregister();
  }
});

for (const [name, plant] of [
  ['a missing receipt', async () => {}],
  ['a non-numeric receipt', file => writeFile(file, '12abc', { mode: 0o600 })],
  [
    'a receipt that is a symbolic link',
    async (file, root) => {
      const real = join(root, 'elsewhere.pgid');
      await writeFile(real, '99999998', { mode: 0o600 });
      await symlink(real, file);
    },
  ],
])
  test(name + ' leaves guardian cleanup unverified', { skip: !posix }, async t => {
    const root = await folder(t);
    const receipt = join(root, 'target.pgid');
    await plant(receipt, root);
    const { child, unregister } = exitedGuardian(receipt);
    try {
      const outcome = await terminateProcessTree(child);
      assert.equal(outcome.confirmed, false);
      assert.equal(outcome.reason, 'guardian_cleanup_unverified');
    } finally {
      unregister();
    }
  });
