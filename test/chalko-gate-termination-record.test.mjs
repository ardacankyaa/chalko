import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withProcessSignal, runCommand, registerProcess } from '../scripts/chalko/process.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
import { loadTask, saveTask } from '../scripts/chalko/harness.mjs';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
const exec = promisify(execFile),
  cli = new URL('../scripts/chalko.mjs', import.meta.url).href;
const delay = ms => new Promise(done => setTimeout(done, ms));
async function temp(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}

test(
  'an interrupted Stop persists scoped termination evidence before releasing its checkpoint',
  { timeout: 30000 },
  async t => {
    const root = await temp(t, 'chalko-gate-termination-');
    await writeFile(
      join(root, 'long-check.mjs'),
      "import{writeFileSync}from'node:fs';writeFileSync('.chalko/check-started',String(process.pid));setInterval(()=>{},1000);",
    );
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({ checks: [{ id: 'first', command: ['node', 'long-check.mjs'] }] }),
    );
    const args = ['gate', '--harness', 'claude', '--root', root, '--checks-only', '--trust-checks', '--allow-untested'];
    const driver =
      'import{main}from' +
      JSON.stringify(cli) +
      ";import{existsSync}from'node:fs';import{setTimeout as delay}from'node:timers/promises';let finished=false;const work=main(" +
      JSON.stringify(args) +
      ').finally(()=>finished=true);while(!finished&&!existsSync(' +
      JSON.stringify(join(root, '.chalko/check-started')) +
      "))await delay(10);if(!finished){if(process.platform==='win32')process.emit('SIGTERM');else process.kill(process.pid,'SIGTERM');}process.exitCode=await work;";
    const child = exec(process.execPath, ['--input-type=module', '-e', driver], {
      cwd: root,
      timeout: 25000,
      windowsHide: true,
    });
    child.child.stdin.end(JSON.stringify({ cwd: root, session_id: 'termination-test' }));
    const { stdout } = await child;
    assert.match(JSON.parse(stdout).systemMessage, /interrupted/i);
    const state = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8')),
      record = state.interruption;
    assert.equal(state.status, 'paused');
    assert.ok(record, 'The gate discarded its scoped termination evidence');
    assert.ok(Number.isFinite(Date.parse(record.stopRequestedAt)));
    assert.ok(record.processes.length >= 1, JSON.stringify(record));
    if (process.platform === 'win32') {
      assert.ok(Number.isFinite(Date.parse(record.terminationConfirmedAt)), JSON.stringify(record));
      assert.ok(Date.parse(record.terminationConfirmedAt) >= Date.parse(record.stopRequestedAt));
      assert.ok(
        record.processes.every(p => p.confirmed === true),
        JSON.stringify(record),
      );
      assert.deepEqual(record.terminationUnconfirmed, []);
    } else {
      assert.equal(record.terminationConfirmedAt, null, 'A guardian exit alone does not establish descendant cleanup');
      assert.ok(record.terminationUnconfirmed.length >= 1, JSON.stringify(record));
    }
    const gate = JSON.parse(await readFile(join(root, '.chalko/gate.json'), 'utf8'));
    assert.equal(gate.interruption.stopRequestedAt, record.stopRequestedAt);
    assert.equal(gate.suspended, true);
    assert.match(
      await readFile(join(root, '.chalko/gate-report.md'), 'utf8'),
      process.platform === 'win32' ? /Termination confirmed/ : /Termination unconfirmed/,
    );
    const entries = (await readFile(join(root, '.chalko/gate.log'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.at(-1).interruption.stopRequestedAt, record.stopRequestedAt);
    await assert.rejects(readFile(join(root, '.chalko/task.json.lock')), { code: 'ENOENT' });
  },
);

test(
  'scoped stop supplies its observed outcomes without globally preventing later commands',
  { timeout: 20000 },
  async t => {
    const root = await temp(t, 'chalko-scoped-termination-'),
      controller = new AbortController();
    let stopped;
    const result = await withProcessSignal(
      controller.signal,
      async () => {
        const pending = runCommand({
          command: ['node', '-e', "require('node:fs').writeFileSync('started','yes');setInterval(()=>{},1000)"],
          cwd: root,
          timeoutMs: 10000,
        });
        const until = Date.now() + 10000;
        while (Date.now() < until) {
          try {
            await readFile(join(root, 'started'));
            break;
          } catch {
            await delay(10);
          }
        }
        controller.abort();
        return pending;
      },
      {
        onStop: outcome => {
          stopped = outcome;
        },
      },
    );
    assert.equal(result.status, 'failed');
    assert.ok(stopped && stopped.processes.length === 1, 'No scoped termination outcome was supplied');
    assert.equal(stopped.processes[0].confirmed, process.platform === 'win32', JSON.stringify(stopped));
    assert.ok(Number.isFinite(Date.parse(stopped.stopRequestedAt)));
    assert.equal(
      (await runCommand({ command: ['node', '-e', '0'], cwd: root, timeoutMs: 10000 })).status,
      'passed',
      'A reusable gate must not latch global shutdown',
    );
  },
);

test('normal scoped execution does not report a stop', async () => {
  let called = false;
  assert.equal(
    await withProcessSignal(new AbortController().signal, async () => 42, {
      onStop: () => {
        called = true;
      },
    }),
    42,
  );
  assert.equal(called, false);
});

const waitFor = async (read, what, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(10);
  }
  throw Error('Timed out waiting for ' + what);
};
const testStop = root => ({ cwd: root, session_id: 'pending-outcome', hook_event_name: 'Stop' });
async function simpleProject(t) {
  const root = await temp(t, 'chalko-gate-stop-contract-');
  await writeFile(join(root, 'index.js'), 'export const value=1;');
  return root;
}

test(
  'the gate persists a pending stop request while scoped termination is still unconfirmed',
  { timeout: 15000 },
  async t => {
    const root = await simpleProject(t),
      controller = new AbortController(),
      child = new EventEmitter();
    child.kill = () => false;
    let unregister;
    const running = runGate({
      harness: 'claude',
      root,
      input: testStop(root),
      options: { checksOnly: true, requireTests: false },
      signal: controller.signal,
      deps: {
        env: {},
        runTask: async state => {
          unregister = registerProcess(child);
          controller.abort();
          return state;
        },
      },
    });
    try {
      const pending = await waitFor(async () => {
        try {
          const state = JSON.parse(readFileSync(join(root, '.chalko/task.json'), 'utf8'));
          return state.interruption?.termination === 'pending' ? state : null;
        } catch {
          return null;
        }
      }, 'durable stop request');
      assert.equal(pending.interruption.terminationConfirmedAt, null);
      assert.equal(pending.interruption.processes, null);
      await readFile(join(root, '.chalko/task.json.lock'));
      const result = await running;
      assert.equal(result.kind, 'human');
      const final = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
      assert.equal(final.interruption.termination, 'unconfirmed');
      assert.equal(final.interruption.processes[0].reason, 'exit_not_observed');
      await assert.rejects(readFile(join(root, '.chalko/task.json.lock')), { code: 'ENOENT' });
    } finally {
      unregister?.();
      child.emit('close');
      await running;
    }
  },
);

test(
  'a later completed gate supersedes a prior interruption in task, owner record and report',
  { timeout: 15000 },
  async t => {
    const root = await simpleProject(t),
      options = { checksOnly: true, requireTests: false },
      deps = {
        env: {},
        runTask: async state => {
          state.status = 'needs_review';
          return state;
        },
      };
    await runGate({ harness: 'claude', root, input: testStop(root), options, deps });
    const state = await loadTask(root);
    state.interruption = {
      stopRequestedAt: new Date().toISOString(),
      termination: 'confirmed',
      terminationConfirmedAt: new Date().toISOString(),
      processes: [],
      terminationUnconfirmed: [],
    };
    state.status = 'pending';
    await saveTask(state);
    await writeFile(join(root, 'index.js'), 'export const value=2;');
    await runGate({ harness: 'claude', root, input: { ...testStop(root), stop_hook_active: true }, options, deps });
    const after = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
    assert.equal(after.interruption, undefined, 'A completed gate retained an old interruption');
    assert.equal(JSON.parse(await readFile(join(root, '.chalko/gate.json'), 'utf8')).interruption, undefined);
    assert.doesNotMatch(await readFile(join(root, '.chalko/gate-report.md'), 'utf8'), /## Interruption/);
  },
);

test('failed stop-request persistence still drains scoped processes before reporting the error', async () => {
  const controller = new AbortController(),
    child = new EventEmitter();
  let killed = false,
    observed;
  child.kill = () => {
    killed = true;
    child.exitCode = 0;
    child.emit('close');
  };
  await assert.rejects(
    withProcessSignal(
      controller.signal,
      async () => {
        registerProcess(child);
        controller.abort();
      },
      {
        onStopRequested: async () => {
          throw Error('simulated record write failure');
        },
        onStop: value => {
          observed = value;
        },
      },
    ),
    /simulated record write failure/,
  );
  assert.equal(killed, true);
  assert.equal(observed.processes.length, 1);
  assert.equal(observed.processes[0].confirmed, true);
});

test('a child registered after scoped abort remains in the saved termination receipt', async () => {
  const controller = new AbortController(),
    child = new EventEmitter();
  let observed, unregister;
  child.kill = () => {
    child.exitCode = 0;
    child.emit('close');
  };
  try {
    await withProcessSignal(
      controller.signal,
      async () => {
        controller.abort();
        await delay(10);
        unregister = registerProcess(child);
      },
      {
        onStop: value => {
          observed = value;
        },
      },
    );
    assert.equal(observed.processes.length, 1, 'The scoped receipt silently omitted a late child');
    assert.equal(observed.processes[0].confirmed, true);
    assert.equal(observed.processes[0].lateStart, true);
  } finally {
    unregister?.();
  }
});

for (const status of ['blocked', 'waiting_limit'])
  test('a later ' + status + ' gate keeps its prior interruption evidence', { timeout: 15000 }, async t => {
    const root = await simpleProject(t),
      options = { checksOnly: true, requireTests: false },
      deps = {
        env: {},
        runTask: async state => {
          state.status = 'needs_review';
          return state;
        },
      };
    await runGate({ harness: 'claude', root, input: testStop(root), options, deps });
    const state = await loadTask(root),
      stopRequestedAt = new Date().toISOString();
    state.interruption = {
      stopRequestedAt,
      termination: 'confirmed',
      terminationConfirmedAt: new Date().toISOString(),
      processes: [],
      terminationUnconfirmed: [],
    };
    state.status = 'pending';
    await saveTask(state);
    await writeFile(join(root, 'index.js'), 'export const value=2;');
    await runGate({
      harness: 'claude',
      root,
      input: { ...testStop(root), stop_hook_active: true },
      options,
      deps: {
        ...deps,
        runTask: async state => {
          state.status = status;
          state.stopReason = 'Synthetic incomplete execution';
          if (status === 'waiting_limit') {
            state.retryAt = new Date(Date.now() + 60000).toISOString();
            state.resumeAfterQuota = true;
          }
          return state;
        },
      },
    });
    const after = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
    assert.equal(
      after.interruption?.stopRequestedAt,
      stopRequestedAt,
      'An incomplete gate discarded recovery evidence',
    );
  });

for (const origin of ['gate', 'non-gate'])
  for (const termination of ['pending', 'unconfirmed', 'unknown', 'contradictory-confirmed', 'contradictory-process'])
    test(
      'the gate refuses an unresolved ' + termination + ' stop before replacing another ' + origin + ' session task',
      { timeout: 15000 },
      async t => {
        const root = await simpleProject(t),
          state = await (await import('../scripts/chalko/harness.mjs')).createTask(root, 'audit', { checksOnly: true });
        state.interruption = {
          termination: termination.startsWith('contradictory-') ? 'confirmed' : termination,
          stopRequestedAt: new Date().toISOString(),
          terminationConfirmedAt: null,
          processes: termination === 'contradictory-process' ? [{ pid: null, confirmed: false }] : null,
          terminationUnconfirmed: termination === 'contradictory-confirmed' ? [123] : null,
        };
        state.origin = origin === 'gate' ? 'gate' : undefined;
        state.status = origin === 'gate' ? 'pending' : 'verified';
        await saveTask(state);
        const before = await readFile(join(root, '.chalko/task.json'), 'utf8');
        await writeFile(join(root, 'index.js'), 'export const value=2;');
        await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false }));
        let dispatched = 0,
          created = 0;
        const result = await runGate({
          harness: 'claude',
          root,
          input: { ...testStop(root), session_id: 'new-session' },
          options: { checksOnly: true, requireTests: false },
          deps: {
            env: {},
            runTask: async () => {
              dispatched++;
              throw Error('must not dispatch');
            },
            createTask: async () => {
              created++;
              throw Error('must not create replacement');
            },
          },
        });
        assert.equal(result.kind, 'human');
        assert.match(result.output.systemMessage, /resume --reconcile/);
        assert.equal(dispatched, 0);
        assert.equal(created, 0);
        const after = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
        assert.equal(after.id, state.id, 'The interrupted task must not be replaced');
        assert.deepEqual(after.interruption, JSON.parse(before).interruption);
        await assert.rejects(readFile(join(root, '.chalko/task.json.lock')), { code: 'ENOENT' });
      },
    );

// A reader holding task.json open on Windows fails every checkpoint save during stop handling (each after the bounded ~5 s retry).
// The gate still records its interruption, marks the save deferred, and leaves the previous checkpoint whole.
test(
  'a locked checkpoint during stop handling still records the interruption in the gate record',
  { skip: process.platform !== 'win32' && 'Windows replacement semantics', timeout: 60000 },
  async t => {
    const root = await simpleProject(t),
      controller = new AbortController(),
      child = new EventEmitter();
    child.kill = () => {
      child.exitCode = 0;
      child.emit('close');
    };
    let unregister, handle, before;
    try {
      const result = await runGate({
        harness: 'claude',
        root,
        input: testStop(root),
        options: { checksOnly: true, requireTests: false },
        signal: controller.signal,
        deps: {
          env: {},
          runTask: async state => {
            unregister = registerProcess(child);
            before = await readFile(join(root, '.chalko/task.json'), 'utf8');
            handle = await open(join(root, '.chalko/task.json'), 'r');
            controller.abort();
            return state;
          },
        },
      });
      assert.equal(result.kind, 'human');
      const gate = JSON.parse(await readFile(join(root, '.chalko/gate.json'), 'utf8'));
      assert.equal(gate.suspended, true);
      assert.equal(gate.interruption.termination, 'confirmed');
      assert.equal(gate.interruption.checkpointSaveDeferred, true);
      assert.equal(gate.interruption.processes.length, 1);
      assert.equal(
        await readFile(join(root, '.chalko/task.json'), 'utf8'),
        before,
        'the previous checkpoint stays whole',
      );
    } finally {
      unregister?.();
      await handle?.close();
    }
    await assert.rejects(readFile(join(root, '.chalko/task.json.lock')), { code: 'ENOENT' });
  },
);
// The gate record is the only durable copy of a stop whose checkpoint save was deferred; task.json still holds the stale pre-stop
// state (here a running review). Every load restores that interruption, so neither the next gate cycle nor resume dispatches work.
test(
  'a deferred stop with unconfirmed termination keeps the next gate cycle and resume blocked',
  { timeout: 30000 },
  async t => {
    const { readOwnerRecord, writeOwnerRecord } = await import('../scripts/chalko/owner-records.mjs');
    const { runTask } = await import('../scripts/chalko/harness.mjs');
    const root = await simpleProject(t),
      options = { checksOnly: true, requireTests: false };
    await runGate({
      harness: 'claude',
      root,
      input: testStop(root),
      options,
      deps: {
        env: {},
        runTask: async state => {
          state.status = 'needs_review';
          return state;
        },
      },
    });
    const stale = await loadTask(root);
    stale.status = 'running';
    stale.active = { kind: 'review', id: 'stale-review' };
    await saveTask(stale);
    await delay(5);
    const gate = await readOwnerRecord(root, 'gate'),
      stopRequestedAt = new Date().toISOString();
    gate.interruption = {
      signal: 'abort',
      executionId: null,
      gateCycleId: null,
      stopRequestedAt,
      termination: 'unconfirmed',
      terminationConfirmedAt: null,
      terminationUnconfirmed: [{ pid: null, reason: 'exit_not_observed' }],
      processes: [{ pid: null, confirmed: false, reason: 'exit_not_observed' }],
      checkpointSaveDeferred: true,
    };
    Object.assign(gate, { suspended: true, lastDecision: 'allow', lastKind: 'human' });
    await writeOwnerRecord(root, 'gate', gate);
    const loaded = await loadTask(root);
    assert.equal(loaded.interruption?.stopRequestedAt, stopRequestedAt, 'the deferred interruption was not restored');
    assert.equal(loaded.interruption.termination, 'unconfirmed');
    assert.equal(loaded.status, 'paused');
    assert.equal(loaded.active, null);
    let dispatched = 0,
      created = 0;
    const next = await runGate({
      harness: 'claude',
      root,
      input: { ...testStop(root), stop_hook_active: true },
      options,
      deps: {
        env: {},
        runTask: async () => {
          dispatched++;
          throw Error('must not dispatch');
        },
        createTask: async () => {
          created++;
          throw Error('must not create replacement');
        },
      },
    });
    assert.equal(next.kind, 'human');
    assert.match(next.output.systemMessage, /resume --reconcile/);
    assert.equal(dispatched, 0);
    assert.equal(created, 0);
    let checks = 0;
    const resumed = await runTask(await loadTask(root), {
      executeCheck: async () => {
        checks++;
        throw Error('must not run checks');
      },
      invokeAgent: async () => {
        throw Error('must not dispatch');
      },
    });
    assert.equal(resumed.status, 'blocked');
    assert.equal(resumed.stopDetail?.kind, 'process_termination_unconfirmed');
    assert.equal(checks, 0);
    const { main } = await import(cli);
    assert.notEqual(await main(['resume', root]), 0, 'resume must refuse');
    const saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
    assert.equal(
      saved.interruption?.stopRequestedAt,
      stopRequestedAt,
      'a successful save persists the restored interruption',
    );
    assert.equal(saved.status, 'blocked');
  },
);
test('a stale checkpoint left running without a deferred stop is requeued as interrupted on load', async t => {
  const root = await simpleProject(t),
    options = { checksOnly: true, requireTests: false };
  await runGate({
    harness: 'claude',
    root,
    input: testStop(root),
    options,
    deps: {
      env: {},
      runTask: async state => {
        state.status = 'needs_review';
        return state;
      },
    },
  });
  const stale = await loadTask(root);
  stale.status = 'running';
  stale.active = { kind: 'review', id: 'stale-review' };
  await saveTask(stale);
  const loaded = await loadTask(root);
  assert.equal(loaded.status, 'pending');
  assert.equal(loaded.active, null);
  assert.match(loaded.stopReason, /Interrupted read-only work/);
  assert.equal(loaded.interruption, undefined);
});
test('a checkpoint saved after a deferred stop stays authoritative and is not paused again on every load', async t => {
  const { readOwnerRecord, writeOwnerRecord } = await import('../scripts/chalko/owner-records.mjs');
  const root = await simpleProject(t),
    options = { checksOnly: true, requireTests: false };
  await runGate({
    harness: 'claude',
    root,
    input: testStop(root),
    options,
    deps: {
      env: {},
      runTask: async state => {
        state.status = 'needs_review';
        return state;
      },
    },
  });
  await delay(5);
  const gate = await readOwnerRecord(root, 'gate'),
    at = new Date().toISOString();
  gate.interruption = {
    signal: 'abort',
    stopRequestedAt: at,
    termination: 'confirmed',
    terminationConfirmedAt: at,
    terminationUnconfirmed: [],
    processes: [],
    checkpointSaveDeferred: true,
  };
  await writeOwnerRecord(root, 'gate', gate);
  const merged = await loadTask(root);
  assert.equal(merged.interruption?.stopRequestedAt, at);
  assert.equal(merged.status, 'paused');
  await delay(5);
  delete merged.interruption;
  merged.status = 'needs_review';
  merged.stopReason = null;
  await saveTask(merged);
  const later = await loadTask(root);
  assert.equal(later.interruption, undefined);
  assert.equal(later.status, 'needs_review');
});
