import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, saveTask, runTask } from '../scripts/chalko/harness.mjs';
// On Windows an open handle on task.json (a polling reader, an indexer or an antivirus scan) makes the replacing rename fail with
// EPERM until it closes. The replace retries long enough for that contention to clear, so the checkpoint still saves under load.
// Real handles, synthetic fixtures, no provider.
const win = process.platform === 'win32';
async function task(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-checkpoint-replace-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await writeFile(join(root, 'main.mjs'), 'export const value=1;\n');
  return {
    root,
    file: join(root, '.chalko', 'task.json'),
    state: await createTask(root, 'audit', { checksOnly: true }),
  };
}
test(
  'a checkpoint save outlasts a reader holding task.json open for longer than the earlier 0.6 s retry budget',
  { skip: !win && 'Windows replacement semantics', timeout: 20000 },
  async t => {
    const { file, state } = await task(t);
    const handle = await open(file, 'r');
    const released = new Promise(done => setTimeout(() => done(handle.close()), 1500));
    state.stopReason = 'saved while a reader held the checkpoint';
    try {
      await saveTask(state);
    } finally {
      await released;
    }
    assert.equal(JSON.parse(await readFile(file, 'utf8')).stopReason, 'saved while a reader held the checkpoint');
  },
);
test(
  'a lock that outlasts the bounded budget is a typed failure that keeps the previous checkpoint and does not poison later saves',
  { skip: !win && 'Windows replacement semantics', timeout: 30000 },
  async t => {
    const { file, state } = await task(t);
    const before = await readFile(file, 'utf8');
    const handle = await open(file, 'r');
    let error;
    const started = Date.now();
    state.stopReason = 'never written';
    try {
      await saveTask(state);
    } catch (caught) {
      error = caught;
    } finally {
      await handle.close();
    }
    const elapsed = Date.now() - started;
    assert.ok(error, 'the save must fail while the handle stays open');
    assert.equal(error.code, 'CHALKO_CHECKPOINT_REPLACE');
    assert.equal(error.cause?.code, 'EPERM');
    assert.equal(error.checkpointPreserved, true);
    assert.match(error.message, /previous checkpoint is unchanged/);
    assert.ok(elapsed < 15000, 'the retry stays bounded: ' + elapsed + ' ms');
    assert.equal(
      await readFile(file, 'utf8'),
      before,
      'the previous checkpoint is never deleted or partially replaced',
    );
    state.stopReason = 'written after release';
    await saveTask(state);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).stopReason, 'written after release');
  },
);
test(
  'a provider failure keeps its own error when the checkpoint is locked while that failure is saved',
  { skip: !win && 'Windows replacement semantics', timeout: 60000 },
  async t => {
    const { root, file } = await task(t);
    const state = await createTask(root, 'audit', {
      adapter: 'codex',
      reviewStrategy: 'independent',
      concurrency: 1,
      maxAgentCalls: 4,
    });
    let handle, released;
    await runTask(state, {
      invokeAgent: async () => {
        if (!handle) {
          handle = await open(file, 'r');
          released = new Promise(done => setTimeout(() => done(handle.close()), 6500));
        }
        throw Error('provider exploded');
      },
    });
    await released;
    const reasons = (state.reviewFailures ?? []).map(f => f.reason);
    assert.ok(reasons.length, 'the failed review is recorded');
    assert.ok(
      reasons.every(r => /provider exploded/.test(r) && !/CHALKO checkpoint/.test(r)),
      JSON.stringify(reasons),
    );
    assert.equal(state.usage.unknownCalls, reasons.length, 'the failed call stays unknown usage');
  },
);
