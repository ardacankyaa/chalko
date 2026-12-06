import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { currentProcessIdentity } from '../scripts/lib/process-identity.mjs';
import {
  ownerRecordPath,
  ownerRecordQueueState,
  readOwnerRecord,
  updateOwnerRecord,
  withOwnerRecordLock,
  writeOwnerRecord,
} from '../scripts/chalko/owner-records.mjs';

// The lock file retry budget: 9 retries after the first attempt, pausing 20, 40, ... 180 ms (owner-records.mjs LOCK_RETRY_LIMIT).
// Node timers may fire up to 1 ms early against performance.now(), so elapsed-time lower bounds allow 2 ms per pause.
const RETRY_BUDGET_MS = 900 - 18;
const OWNED = /^Checkpoint is already owned by a running controller\.$/;
// How long a queued caller waits to reach the head before it gives up (owner-records.mjs QUEUE_WAIT_LIMIT_MS).
const QUEUE_WAIT_LIMIT_MS = 10_000;
// Bounds against hanging, not timing assumptions: each awaited step takes milliseconds to a few seconds.
const HANG_LIMIT_MS = 60_000;

async function folder(t, prefix = 'chalko-owner-lock-') {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 4 }));
  return path;
}
async function within(promise, what) {
  let timer;
  const limit = new Promise((_, fail) => {
    timer = setTimeout(() => fail(Error(what + ' did not finish within ' + HANG_LIMIT_MS + ' ms')), HANG_LIMIT_MS);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}
const project = t => folder(t);
const tick = () => new Promise(done => setImmediate(done));
// Polls until `condition` holds; stops quietly once `cancelled()` is true, so a lost race leaves no polling behind.
async function until(condition, what, cancelled = () => false) {
  for (const stop = performance.now() + HANG_LIMIT_MS; !condition() && !cancelled(); await tick())
    if (performance.now() > stop) throw Error(what + ': ' + JSON.stringify(ownerRecordQueueState()));
}
const untilQueued = (callers, cancelled) =>
  until(() => ownerRecordQueueState().callers >= callers, 'callers never queued: ' + callers, cancelled);
const signal = () => {
  let fire;
  const fired = new Promise(done => (fire = done));
  return { fire, fired };
};
// Starts an update that holds the record lock until `finish()` is called, at the latest when the test ends.
async function holdRecord(t, root) {
  const entered = signal(),
    finished = signal();
  const update = updateOwnerRecord(root, 'accepted', async record => {
    entered.fire();
    await finished.fired;
    return record ?? { schema: 1, findings: [] };
  });
  t.after(finished.fire);
  await within(entered.fired, 'the holder');
  return { update, finish: finished.fire };
}
const append = (root, id, entries) =>
  updateOwnerRecord(root, 'accepted', record => {
    entries?.push(id);
    return { schema: 1, findings: [...(record?.findings ?? []), { id }] };
  });
const storedIds = async root => (await readOwnerRecord(root, 'accepted')).findings.map(f => f.id);

test('concurrent writers in one process take the lock in arrival order and lose no update', async t => {
  const root = await folder(t);
  const holder = await holdRecord(t, root);
  const ids = Array.from({ length: 20 }, (_, i) => 'writer-' + i),
    entries = [],
    writers = [];
  // Every writer is queued behind the holder before the next one starts, so all twenty overlap and their arrival order is known.
  // Polling the lock file on one shared back-off schedule instead, the last writers exhausted the retry budget even when idle.
  for (const [i, id] of ids.entries()) {
    writers.push(append(root, id, entries));
    await untilQueued(i + 2);
  }
  holder.finish();
  await within(Promise.all([holder.update, ...writers]), 'the queued writers');
  assert.deepEqual(entries, ids, 'callbacks ran in arrival order');
  assert.deepEqual(await storedIds(root), ids);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 }, 'a drained queue leaves no entry behind');
});

test('a linked spelling of the project root shares the queue for its record', async t => {
  const root = await folder(t),
    links = await folder(t, 'chalko-owner-lock-link-'),
    alias = join(links, 'project-link');
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.notEqual(alias, root);
  assert.equal(await realpath(alias), root, 'the link resolves to the project');
  const holder = await holdRecord(t, root);
  const writers = [];
  const ids = Array.from({ length: 6 }, (_, i) => 'writer-' + i);
  for (let i = 0; i < 6; i++) {
    writers.push(append(i % 2 ? root : alias, ids[i]));
    await untilQueued(i + 2);
  }
  assert.deepEqual(ownerRecordQueueState(), { records: 1, callers: 7 }, 'both spellings wait in one queue');
  holder.finish();
  await within(Promise.all([holder.update, ...writers]), 'the queued writers');
  assert.deepEqual(await storedIds(root), ids, 'writers on both paths keep every authority update in order');
});

test('an update that throws after waiting its turn does not stall the updates queued behind it', async t => {
  const root = await project(t);
  const holder = await holdRecord(t, root);
  const failing = updateOwnerRecord(root, 'accepted', () => {
    throw Error('updater failed');
  });
  await untilQueued(2);
  const next = append(root, 'after-failure');
  await untilQueued(3);
  const last = append(root, 'last');
  await untilQueued(4);
  holder.finish();
  await assert.rejects(within(failing, 'the failing update'), /updater failed/);
  await within(Promise.all([holder.update, next, last]), 'the updates behind it');
  assert.deepEqual(await storedIds(root), ['after-failure', 'last']);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('work a lock holder leaves running queues normally after the holder returns', async t => {
  const root = await project(t);
  const go = signal();
  let detached;
  await withOwnerRecordLock(root, 'accepted', async ({ write }) => {
    await write({ schema: 1, findings: [{ id: 'holder' }] });
    // Started inside the locked function, not awaited, and run only after the holder has returned.
    detached = (async () => {
      await go.fired;
      return append(root, 'detached');
    })();
  });
  const next = await holdRecord(t, root);
  go.fire();
  // Queued behind the active writer, not polling the lock file it holds (which would fail after the retry budget).
  let settled = false;
  const outcome = detached.then(
    () => 'settled before queuing',
    error => error,
  );
  outcome.finally(() => (settled = true));
  await within(Promise.race([untilQueued(2, () => settled), outcome]), 'the detached write');
  assert.equal(ownerRecordQueueState().callers, 2, 'the detached write queued behind the active writer');
  next.finish();
  await within(Promise.all([next.update, detached]), 'the detached write');
  assert.deepEqual(await storedIds(root), ['holder', 'detached']);
});

test('two callers that each hold one record and want the other fail with the lock error instead of waiting forever', async t => {
  const root = await project(t);
  const bothHold = { first: signal(), second: signal() };
  const crossed = (mine, other, theirs) =>
    withOwnerRecordLock(root, mine, async () => {
      bothHold[mine === 'accepted' ? 'first' : 'second'].fire();
      await Promise.all([bothHold.first.fired, bothHold.second.fired]);
      await withOwnerRecordLock(root, other, ({ write }) => write(theirs));
    });
  const results = await within(
    Promise.allSettled([
      crossed('accepted', 'worktree-baseline', { schema: 1, endViews: null }),
      crossed('worktree-baseline', 'accepted', { schema: 1, findings: [] }),
    ]),
    'two callers holding each other’s record',
  );
  for (const result of results) {
    // Each inner lock polls the other's lock file with the bounded budget; the first to give up releases its record, so the other
    // may then succeed. Any failure must be the existing lock error.
    if (result.status === 'rejected') assert.match(result.reason.message, OWNED);
  }
  assert.ok(
    results.some(result => result.status === 'rejected'),
    'both locks were held while each waited for the other',
  );
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('a holder awaiting a deferred write of its own record gets the lock error after the queue wait limit, and later callers still wait for it', async t => {
  const root = await project(t);
  const go = signal(),
    deferredFailed = signal(),
    keepHolding = signal();
  t.after(keepHolding.fire);
  let deferred;
  await withOwnerRecordLock(root, 'accepted', async () => {
    // Started under the first holder and run after it has returned, so it queues like any caller.
    deferred = (async () => {
      await go.fired;
      return append(root, 'deferred');
    })();
  });
  const started = performance.now();
  let deferredError;
  const holder = withOwnerRecordLock(root, 'accepted', async ({ write }) => {
    await write({ schema: 1, findings: [{ id: 'holder' }] });
    go.fire();
    // The deferred write waits behind this holder, which waits for it: without a bound on the queue wait neither would finish.
    try {
      await deferred;
    } catch (error) {
      deferredError = error;
    }
    deferredFailed.fire();
    await keepHolding.fired;
    throw deferredError ?? Error('the deferred write was expected to give up');
  });
  await within(deferredFailed.fired, 'the deferred write waiting behind its own holder');
  assert.match(deferredError?.message ?? 'no error', OWNED);
  await assert.rejects(deferred, error => OWNED.test(error.message));
  assert.deepEqual(ownerRecordQueueState(), { records: 1, callers: 1 }, 'the timed-out writer leaves the queue');
  // The interval contains the deferred write's whole queue wait.
  assert.ok(performance.now() - started >= QUEUE_WAIT_LIMIT_MS - 2, 'it gave up only after the queue wait limit');
  // A caller arriving after the deferred write gave up must still wait for the holder, not reach the lock file while the holder has
  // it. The holder keeps it 1.5 lock-file budgets longer, so a caller that skipped ahead would fail with the lock error first.
  const later = append(root, 'later');
  await untilQueued(2);
  await new Promise(done => setTimeout(done, 1350));
  keepHolding.fire();
  await assert.rejects(within(holder, 'the holder'), error => OWNED.test(error.message));
  await within(later, 'the later caller');
  assert.deepEqual(await storedIds(root), ['holder', 'later']);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('an expired queue deadline still rejects if lock release runs before the timeout callback', async t => {
  const root = await project(t);
  const holder = await holdRecord(t, root);
  const now = performance.now.bind(performance);
  let shift = 0;
  t.mock.method(performance, 'now', () => now() + shift);
  const entries = [];
  const late = append(root, 'too-late', entries);
  await untilQueued(2);
  shift = QUEUE_WAIT_LIMIT_MS + 1;
  const rejected = assert.rejects(late, error => OWNED.test(error.message));
  holder.finish();
  await within(Promise.all([holder.update, rejected]), 'the expired caller and releasing holder');
  assert.deepEqual(entries, [], 'an expired caller cannot enter its update');
  await append(root, 'next');
  assert.deepEqual(await storedIds(root), ['next']);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('a waiter fails at the queue cap while the holder is still unsettled', async t => {
  const root = await project(t);
  const holder = await holdRecord(t, root);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let waiterError;
  const waiter = append(root, 'timed-out').catch(error => {
    waiterError = error;
  });
  try {
    await untilQueued(2);
    t.mock.timers.tick(QUEUE_WAIT_LIMIT_MS - 1);
    assert.equal(ownerRecordQueueState().callers, 2, 'the waiter stays queued until the cap');
    t.mock.timers.tick(1);
    assert.equal(ownerRecordQueueState().callers, 1, 'the holder stays in place when the waiter times out');
    await waiter;
    assert.match(waiterError?.message ?? 'no error', OWNED);
  } finally {
    t.mock.timers.reset();
    holder.finish();
    await within(Promise.all([holder.update, waiter]), 'the holder and timed-out waiter');
  }
  assert.deepEqual(await storedIds(root), []);
});

test('a nested lock on a record the caller already holds fails after the retry budget instead of waiting forever', async t => {
  const root = await project(t);
  const started = performance.now();
  await assert.rejects(
    within(
      withOwnerRecordLock(root, 'accepted', () => writeOwnerRecord(root, 'accepted', { schema: 1, findings: [] })),
      'the nested lock',
    ),
    error => OWNED.test(error.message),
  );
  assert.ok(performance.now() - started >= RETRY_BUDGET_MS);
  await writeOwnerRecord(root, 'accepted', { schema: 1, findings: [{ id: 'after-nesting' }] });
  assert.deepEqual(await storedIds(root), ['after-nesting']);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('a lock held by a live owner outside the queue fails each queued writer after a full retry budget of its own', async t => {
  const root = await project(t);
  const file = await ownerRecordPath(root, 'accepted');
  // A holder that never went through this process's queue, as another process would: a lock file naming a live, verified owner.
  const identity = await currentProcessIdentity();
  assert.ok(identity, 'this process identity is needed to name a verified live owner');
  const holder = JSON.stringify({ pid: process.pid, nonce: randomUUID(), processIdentity: identity });
  await writeFile(file + '.lock', holder);
  t.after(() => rm(file + '.lock', { force: true }));
  const settle = promise =>
    promise.then(
      () => assert.fail('the lock is held'),
      error => ({ error, at: performance.now() }),
    );
  // Each interval below starts before the writers are called and ends at a rejection, so it contains whole retry windows: the
  // first writer's, and for the second writer both, which cannot overlap because the second makes its first lock-file attempt only
  // after the first has left the queue. Every window lasts at least the budget, so a correct run always meets these bounds however
  // scheduling delays fall; a second writer that shared the first one's budget would fail at once.
  const started = performance.now();
  const first = settle(writeOwnerRecord(root, 'accepted', { schema: 1, findings: [] }));
  await untilQueued(1);
  const second = settle(writeOwnerRecord(root, 'accepted', { schema: 1, findings: [] }));
  await untilQueued(2);
  const [a, b] = await within(Promise.all([first, second]), 'the writers behind the held lock');
  assert.match(a.error.message, OWNED);
  assert.match(b.error.message, OWNED);
  assert.ok(a.at - started >= RETRY_BUDGET_MS, 'the first writer waited a full budget: ' + (a.at - started));
  assert.ok(
    b.at - started >= 2 * RETRY_BUDGET_MS,
    'the second writer waited a full budget of its own: ' + (b.at - started),
  );
  assert.equal(await readFile(file + '.lock', 'utf8'), holder, 'the holder keeps its lock');
  assert.equal(await readOwnerRecord(root, 'accepted'), null);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('a caller reaching the head just before the queue deadline gets every retry and keeps the lock-file diagnostic', async t => {
  const root = await project(t);
  const file = await ownerRecordPath(root, 'accepted');
  const invalidLock = '{';
  await writeFile(file + '.lock', invalidLock);
  const diagnostic = /^Checkpoint is already owned; inspect its lock file\.$/;
  const started = performance.now();
  let handingOff = false;
  let clockReads = 0;
  const now = performance.now.bind(performance);
  const delays = [];
  const schedule = setTimeout;
  t.mock.method(performance, 'now', () => {
    if (!handingOff || ownerRecordQueueState().callers !== 1) return now();
    return ++clockReads === 1 ? started + QUEUE_WAIT_LIMIT_MS - 1 : now() + QUEUE_WAIT_LIMIT_MS;
  });
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (handingOff && ownerRecordQueueState().callers === 1 && ms <= 180) delays.push(ms);
    return schedule(fn, ms, ...args);
  });
  const first = assert.rejects(append(root, 'first'), error => diagnostic.test(error.message));
  await untilQueued(1);
  const second = assert.rejects(append(root, 'second'), error => diagnostic.test(error.message));
  await untilQueued(2);
  handingOff = true;
  await within(Promise.all([first, second]), 'the file-lock retry budget');
  assert.deepEqual(delays, [20, 40, 60, 80, 100, 120, 140, 160, 180], 'the second caller gets all nine pauses');
  assert.equal(await readFile(file + '.lock', 'utf8'), invalidLock);
  assert.equal(await readOwnerRecord(root, 'accepted'), null);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('a late queued writer can acquire a foreign lock released during its last back-off', async t => {
  const root = await project(t);
  const lock = (await ownerRecordPath(root, 'accepted')) + '.lock';
  // Simulate a foreign process that has exclusively opened its lock file and has not yet published its identity.
  await writeFile(lock, '{', { flag: 'wx' });
  const lastBackoff = signal();
  const foreignReleased = signal();
  t.after(foreignReleased.fire);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const schedule = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (now && ownerRecordQueueState().callers === 1 && ms <= 180) {
      // The clock passes the queue deadline during the second writer's own retry window.
      now += ms;
      if (ms === 180) {
        lastBackoff.fire();
        return schedule(() => foreignReleased.fired.then(() => fn(...args)), ms);
      }
    }
    return schedule(fn, ms, ...args);
  });

  const first = assert.rejects(append(root, 'first'), /Checkpoint is already owned; inspect its lock file/);
  await untilQueued(1);
  const second = append(root, 'second');
  await untilQueued(2);
  now = QUEUE_WAIT_LIMIT_MS - 100;
  await within(Promise.race([lastBackoff.fired, second]), 'the last file-lock back-off');
  await rm(lock);
  foreignReleased.fire();
  await within(Promise.all([first, second]), 'the writer after the foreign release');
  assert.deepEqual(await storedIds(root), ['second']);
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});

test('a lock held by another running process still stops a writer after the retry budget', async t => {
  const root = await project(t),
    scripts = await folder(t, 'chalko-owner-lock-child-');
  const file = await ownerRecordPath(root, 'accepted');
  const lockModule = pathToFileURL(join(import.meta.dirname, '../scripts/lib/checkpoint-lock.mjs')).href;
  const script = join(scripts, 'hold-lock.mjs');
  await writeFile(
    script,
    `const { ownCheckpoint } = await import(${JSON.stringify(lockModule)});
await ownCheckpoint(process.argv[2]);
process.send('held');
setInterval(() => {}, 1000);
`,
  );
  const child = fork(script, [file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(async () => {
    child.kill();
    await rm(file + '.lock', { force: true });
  });
  await within(
    new Promise((done, fail) => {
      child.once('message', message => (message === 'held' ? done() : fail(Error('unexpected message ' + message))));
      child.once('error', fail);
      child.once('exit', code => fail(Error('lock holder exited before holding the lock: ' + code)));
    }),
    'the other process taking the lock',
  );
  const holder = await readFile(file + '.lock', 'utf8');
  assert.equal(JSON.parse(holder).pid, child.pid);
  assert.ok(JSON.parse(holder).processIdentity, 'the other process recorded its identity');
  const started = performance.now();
  await assert.rejects(within(writeOwnerRecord(root, 'accepted', { schema: 1, findings: [] }), 'the writer'), error =>
    OWNED.test(error.message),
  );
  assert.ok(performance.now() - started >= RETRY_BUDGET_MS);
  assert.equal(await readFile(file + '.lock', 'utf8'), holder, 'the other process keeps its lock');
  assert.deepEqual(ownerRecordQueueState(), { records: 0, callers: 0 });
});
