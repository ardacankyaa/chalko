import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { createTask } from '../scripts/chalko/harness.mjs';
import { runSupervisor, startSupervisor, stopSupervisor } from '../scripts/chalko/supervisor.mjs';

const delay = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};
async function until(read, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await delay(25);
  }
  throw Error('Fixture readiness timeout');
}
async function fixture(t, options = { checksOnly: true }) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-journal-'));
  t.after(async () => {
    try {
      await stopSupervisor(root);
    } catch {}
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  return { root, state: await createTask(root, 'audit', options) };
}
const journalOf = async root => JSON.parse(await readFile(join(root, '.chalko/supervisor/state.json'), 'utf8'));

test('the supervisor journal persists a stop request before, and separately from, an observed child exit', async t => {
  const { root } = await fixture(t);
  let during;
  const result = await runSupervisor(root, {
    invoke: async (_root, stopped, onChild, onExit) => {
      onChild(424242);
      const { nonce } = await journalOf(root);
      await writeFile(
        join(root, '.chalko/supervisor/stop.json'),
        JSON.stringify({ nonce, at: new Date().toISOString() }),
      );
      assert.equal(await stopped(), true);
      during = await journalOf(root);
      onExit({ code: null, signal: 'SIGKILL' });
      return {
        code: null,
        signal: 'SIGKILL',
        stopped: true,
        termination: { pid: 424242, confirmed: true, scope: 'process-tree' },
      };
    },
  });
  assert.ok(
    Number.isFinite(Date.parse(during.stopRequestedAt)),
    'Stop request must be persisted as soon as it is observed',
  );
  assert.equal(during.childPid, 424242, 'A stop request is not a child exit');
  assert.equal(during.childExit ?? null, null);
  assert.equal(result.phase, 'stopped');
  const final = await journalOf(root);
  assert.equal(final.stopRequestedAt, during.stopRequestedAt);
  assert.equal(final.childPid, null);
  assert.equal(final.childExit.pid, 424242);
  assert.ok(Number.isFinite(Date.parse(final.childExit.observedAt)));
  assert.deepEqual(final.childTermination, { pid: 424242, confirmed: true, scope: 'process-tree' });
});

test('a supervisor failure without an observed child exit keeps the child PID and marks its exit unconfirmed', async t => {
  const { root } = await fixture(t);
  await assert.rejects(
    runSupervisor(root, {
      invoke: async (_root, _stopped, onChild) => {
        onChild(434343);
        throw Error('synthetic invoke failure');
      },
    }),
    /synthetic invoke failure/,
  );
  const final = await journalOf(root);
  assert.equal(final.phase, 'failed');
  assert.equal(final.childPid, 434343, 'An unobserved exit must not be recorded as stopped');
  assert.equal(final.childExitUnconfirmed, true);
});

test(
  'a real supervisor stop records the request, the observed CLI exit and an honest tree termination outcome',
  { timeout: 60000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-journal-'));
    t.after(async () => {
      try {
        await stopSupervisor(root);
      } catch {}
      const rel = relative(resolve(tmpdir()), resolve(root));
      assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    });
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node slow.mjs' } }));
    await writeFile(
      join(root, 'slow.mjs'),
      "import{writeFileSync}from'node:fs';writeFileSync('started.txt',String(process.pid));setTimeout(()=>process.exit(0),30000);",
    );
    await createTask(root, 'audit', { checksOnly: true, trustChecks: true, timeoutMs: 60000, maxMinutes: 2 });
    await startSupervisor(root);
    const checkPid = Number(await until(() => readFile(join(root, 'started.txt'), 'utf8'), 40000));
    const stopped = await stopSupervisor(root);
    assert.equal(stopped.running, false);
    const journal = await journalOf(root);
    assert.equal(journal.phase, 'stopped');
    assert.ok(Number.isFinite(Date.parse(journal.stopRequestedAt)));
    assert.equal(journal.childPid, null);
    assert.ok(
      Number.isSafeInteger(journal.childExit?.pid) && Number.isFinite(Date.parse(journal.childExit.observedAt)),
    );
    assert.ok(Date.parse(journal.childExit.observedAt) >= Date.parse(journal.stopRequestedAt));
    // The supervisor cannot observe the CLI's contained checks (Windows: an orphaned
    // descendant is out of taskkill's reach; POSIX: guardians in their own sessions),
    // so the honest outcome is unconfirmed even though the tree is in fact stopped.
    assert.equal(journal.childTermination?.pid, journal.childExit.pid);
    assert.equal(journal.childTermination.confirmed, false, JSON.stringify(journal.childTermination));
    assert.equal(
      journal.childTermination.reason,
      process.platform === 'win32' ? 'descendants_unverified' : 'nested_process_groups_unverified',
    );
    await until(() => !alive(checkPid), 2000);
  },
);
