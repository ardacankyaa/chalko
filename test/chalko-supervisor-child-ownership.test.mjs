import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask, readTaskSnapshot, saveTask } from '../scripts/chalko/harness.mjs';
import * as supervisor from '../scripts/chalko/supervisor.mjs';
const { runSupervisor } = supervisor;
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-child-owner-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  const state = await createTask(root, 'audit', { checksOnly: true });
  return { root, state };
}
const record = root => join(root, '.chalko/supervisor/state.json');
const read = async root => JSON.parse(await readFile(record(root), 'utf8'));
async function child(t) {
  const live = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((ok, fail) => {
    live.once('error', fail);
    live.stdout.once('data', ok);
  });
  t.after(async () => {
    if (live.exitCode === null && live.signalCode === null) {
      const closed = new Promise(ok => live.once('close', ok));
      live.kill('SIGKILL');
      await closed;
    }
  });
  return live;
}
const pause = async root => {
  const state = await readTaskSnapshot(root);
  state.status = 'paused';
  await saveTask(state);
};

test('the child start handshake durably records ownership before work continues', async t => {
  const { root } = await fixture(t),
    live = await child(t);
  await assert.rejects(
    runSupervisor(root, {
      invoke: async (_root, _stop, onChild) => {
        await onChild(live.pid);
        const journal = await read(root);
        assert.equal(journal.childPid, live.pid, 'Owned CLI PID was not persisted before dispatch continued');
        assert.equal(journal.childLaunchPending, false);
        throw Error('synthetic after-child crash');
      },
    }),
    /synthetic after-child crash/,
  );
});

test('a prior live child with an unobserved exit blocks restart without overwriting its journal', async t => {
  const { root } = await fixture(t),
    live = await child(t);
  await assert.rejects(
    runSupervisor(root, {
      invoke: async (_root, _stop, onChild) => {
        await onChild(live.pid);
        throw Error('synthetic crash');
      },
    }),
    /synthetic crash/,
  );
  const before = await readFile(record(root), 'utf8');
  let dispatched = false;
  await assert.rejects(
    runSupervisor(root, {
      invoke: async () => {
        dispatched = true;
        throw Error('unexpected dispatch');
      },
    }),
    /previous.*child|unresolved|process-tree termination remains unconfirmed/i,
  );
  assert.equal(dispatched, false);
  assert.equal(await readFile(record(root), 'utf8'), before, 'The unresolved ownership journal was overwritten');
});

test('a launch intent is persisted before dispatch and an unresolved intent blocks later dispatch', async t => {
  const { root } = await fixture(t);
  await assert.rejects(
    runSupervisor(root, {
      invoke: async () => {
        const journal = await read(root);
        assert.equal(journal.childLaunchPending, true);
        assert.equal(journal.childPid, null);
        throw Error('synthetic spawn-window crash');
      },
    }),
    /synthetic spawn-window crash/,
  );
  let dispatched = false;
  await assert.rejects(
    runSupervisor(root, {
      invoke: async () => {
        dispatched = true;
        throw Error('unexpected dispatch');
      },
    }),
    /launch.*(?:unresolved|unconfirmed)|unresolved.*launch/i,
  );
  assert.equal(dispatched, false);
});

test('a definite no-PID spawn failure permits a later attempt', async t => {
  const { root } = await fixture(t);
  await assert.rejects(
    runSupervisor(root, {
      invoke: async (_root, _stop, onChild) => {
        await onChild(null);
        throw Error('synthetic ENOENT');
      },
    }),
    /synthetic ENOENT/,
  );
  const result = await runSupervisor(root, {
    invoke: async () => {
      await pause(root);
      return { code: 0 };
    },
  });
  assert.equal(result.phase, 'stopped');
});

test('a child whose exit is unobserved cannot be replaced within one supervisor run', async t => {
  const { root } = await fixture(t),
    live = await child(t);
  let calls = 0;
  const result = await runSupervisor(root, {
    invoke: async (_root, _stop, onChild) => {
      calls++;
      if (calls > 1) throw Error('Unexpected replacement of a live child');
      await onChild(live.pid);
      return { code: 0 };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.phase, 'blocked');
  assert.equal(result.childPid, live.pid);
  assert.equal(result.childExitUnconfirmed, true);
  assert.match(result.reason, /exit.*not observed|unobserved/i);
});

test('an observed CLI exit does not erase an explicitly unconfirmed tree stop', async t => {
  const { root } = await fixture(t);
  await runSupervisor(root, {
    invoke: async (_root, _stop, onChild, onExit) => {
      await onChild(99999999);
      await onExit({ code: 0, signal: null });
      await pause(root);
      return {
        code: 0,
        termination: { pid: 99999999, scope: 'process-tree', confirmed: false, reason: 'descendants_unverified' },
      };
    },
  });
  const state = await readTaskSnapshot(root);
  state.status = 'pending';
  await saveTask(state);
  const before = await readFile(record(root), 'utf8');
  let calls = 0;
  await assert.rejects(
    runSupervisor(root, {
      invoke: async () => {
        calls++;
        throw Error('unexpected dispatch');
      },
    }),
    /process tree|termination.*unconfirmed/i,
  );
  assert.equal(calls, 0);
  assert.equal(await readFile(record(root), 'utf8'), before);
});

test('a naturally observed CLI exit without an uncertain stop can start another saved run', async t => {
  const { root } = await fixture(t);
  await runSupervisor(root, {
    invoke: async (_root, _stop, onChild, onExit) => {
      await onChild(99999999);
      await onExit({ code: 0, signal: null });
      await pause(root);
      return { code: 0 };
    },
  });
  const state = await readTaskSnapshot(root);
  state.status = 'pending';
  await saveTask(state);
  let calls = 0;
  const result = await runSupervisor(root, {
    invoke: async () => {
      calls++;
      await pause(root);
      return { code: 0 };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.phase, 'stopped');
  assert.equal(result.previousChild.exit.pid, 99999999);
});

test('explicit reconciliation preserves the unconfirmed stop receipt and permits a checked restart', async t => {
  assert.equal(typeof supervisor.reconcileSupervisorTermination, 'function');
  const { root } = await fixture(t);
  await runSupervisor(root, {
    invoke: async (_root, _stop, onChild, onExit) => {
      await onChild(99999999);
      await onExit({ code: 0, signal: null });
      await pause(root);
      return {
        code: 0,
        termination: { pid: 99999999, scope: 'process-tree', confirmed: false, reason: 'descendants_unverified' },
      };
    },
  });
  const before = await read(root),
    ack = await supervisor.reconcileSupervisorTermination(root);
  assert.deepEqual(ack.childTermination, before.childTermination);
  assert.equal(ack.terminationReconciliation.nonce, before.nonce);
  assert.equal(ack.terminationReconciliation.taskId, before.taskId);
  assert.equal(ack.terminationReconciliation.kind, 'operator-inspection');
  const state = await readTaskSnapshot(root);
  state.status = 'pending';
  await saveTask(state);
  let calls = 0;
  const result = await runSupervisor(root, {
    invoke: async () => {
      calls++;
      await pause(root);
      return { code: 0 };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.previousChild.termination.confirmed, false);
  assert.equal(result.previousChild.reconciliation.kind, 'operator-inspection');
});

test('reconciliation never signals or clears a still-live recorded PID', async t => {
  assert.equal(typeof supervisor.reconcileSupervisorTermination, 'function');
  const { root } = await fixture(t),
    live = await child(t);
  await assert.rejects(
    runSupervisor(root, {
      invoke: async (_root, _stop, onChild) => {
        await onChild(live.pid);
        throw Error('synthetic crash');
      },
    }),
    /synthetic crash/,
  );
  const before = await readFile(record(root), 'utf8');
  await assert.rejects(supervisor.reconcileSupervisorTermination(root), /PID.*alive|child.*alive/i);
  assert.equal(await readFile(record(root), 'utf8'), before);
  assert.equal(live.exitCode, null);
  assert.equal(live.signalCode, null);
});

test('a late exit callback after a failed invocation cannot erase unresolved ownership', async t => {
  const { root } = await fixture(t),
    live = await child(t);
  let lateExit;
  await assert.rejects(
    runSupervisor(root, {
      invoke: async (_root, _stop, onChild, onExit) => {
        await onChild(live.pid);
        lateExit = () => onExit({ code: 0, signal: null });
        throw Error('synthetic before-exit failure');
      },
    }),
    /synthetic before-exit failure/,
  );
  const before = await readFile(record(root), 'utf8');
  await lateExit();
  assert.equal(await readFile(record(root), 'utf8'), before);
  assert.equal((await read(root)).childPid, live.pid);
});
