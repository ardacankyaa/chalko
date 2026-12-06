import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, copyFileSync, statSync } from 'node:fs';
import { mkdtemp, writeFile, readFile, copyFile, rm, realpath, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, loadTask, runTask, statusReport, saveTask } from '../scripts/chalko/harness.mjs';
// A parallel group's reviews are recorded when the whole group settles. A crash after job A completed while job B still ran leaves A's
// log and its completed outcome, but no review. A completed job whose log hash-verifies is adopted on resume and is not dispatched
// again in a fresh session. Synthetic fixtures only; the provider is faked.
const pause = ms => new Promise(r => setTimeout(r, ms));
const paths = o => JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
const review = o => ({
  status: 'completed',
  providerInvoked: true,
  sessionId: 's-' + paths(o).join(','),
  usage: { inputTokens: 4, outputTokens: 2 },
  exitCode: 0,
  text: JSON.stringify({ findings: [], reviewedFiles: paths(o), summary: 'Fixture' }),
});
async function crashSnapshot(root) {
  // Wait for the durable completed-log receipt, not an earlier outcome or an arbitrary grace period. A missing receipt is a diagnostic
  // failure, never a null ID. On Windows any open handle on task.json fails the writer's replacing rename with EPERM (a tight
  // readFileSync loop failed most renames, a tight stat loop far fewer), so the helper polls metadata and opens the
  // file only when its size or modification time changed. The cap is generous because the wait ends on the receipt itself.
  const task = join(root, '.chalko/task.json'),
    deadline = Date.now() + 60000;
  let saved,
    lastError,
    seen = '';
  while (Date.now() < deadline) {
    try {
      const info = statSync(task),
        version = info.size + ':' + info.mtimeMs;
      if (version !== seen) {
        saved = JSON.parse(readFileSync(task, 'utf8'));
        seen = version;
        const completed = saved.reviewJobs.find(j => j.lastOutcomeStatus === 'completed' && j.completedLog);
        if (completed) {
          copyFileSync(task, task + '.crash');
          return completed.id;
        }
      }
    } catch (error) {
      lastError = error;
    }
    await pause(25);
  }
  throw Error(
    'Timed out waiting for durable completed-review receipt: ' +
      JSON.stringify({
        status: saved?.status,
        active: saved?.active,
        inFlight: Object.keys(saved?.inFlight ?? {}),
        jobs: saved?.reviewJobs?.map(j => ({ id: j.id, status: j.lastOutcomeStatus, receipt: !!j.completedLog })),
        lastError: lastError?.message,
      }),
  );
}
// runTask records a throwing provider as a failed call, which hid the helper's diagnostic and left the test to fail later as ENOENT.
// The second dispatch keeps the helper's error and the test rethrows it once runTask returns.
function crashAfterFirst(root) {
  const probe = { dispatches: 0, adopted: null, error: null };
  probe.invokeAgent = async o => {
    if (++probe.dispatches === 1) return review(o);
    try {
      probe.adopted = await crashSnapshot(root);
    } catch (error) {
      probe.error ??= error;
      throw error;
    }
    return review(o);
  };
  probe.check = () => {
    if (probe.error) throw probe.error;
  };
  return probe;
}
test('a completed review of an unfinished parallel group is adopted from its verified log on resume, not dispatched again', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-parallel-resume-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    reviewStrategy: 'independent',
    concurrency: 2,
    maxAgentCalls: 20,
  });
  assert.equal(state.reviewJobs.length, 2);
  const probe = crashAfterFirst(root);
  await runTask(state, { invokeAgent: probe.invokeAgent });
  probe.check();
  const adopted = probe.adopted;
  assert.ok(adopted, 'one job completed while the other still ran');
  await copyFile(join(root, '.chalko/task.json.crash'), join(root, '.chalko/task.json'));
  await rm(join(root, '.chalko/task.json.crash'));
  const crashed = await loadTask(root);
  assert.equal(crashed.reviews.length, 0, 'the crash left no recorded review');
  assert.equal(crashed.usage.unknownCalls, 1, 'the unfinished call stays unknown');
  const logs = (await readdir(join(root, '.chalko/logs'))).filter(f => f.endsWith('-' + adopted + '.json'));
  assert.equal(logs.length, 1);
  const resumed = [];
  await runTask(crashed, {
    invokeAgent: async o => {
      resumed.push(o.prompt);
      return review(o);
    },
  });
  assert.equal(resumed.length, 1, 'only the unfinished job is dispatched again');
  const record = crashed.reviews.find(r => r.jobId === adopted);
  assert.ok(record, 'the completed job has a review');
  assert.equal(record.log, '.chalko/logs/' + logs[0]);
  assert.equal(record.adopted, true);
  assert.ok(crashed.events.some(e => e.type === 'review-adopted' && e.detail.jobId === adopted));
  assert.equal(crashed.reviewJobs.find(j => j.id === adopted).completedLog, undefined, 'an adopted log is used once');
  assert.equal((await statusReport(crashed)).reviewedScopes, 2);
});
test('a completed log that fails its hash check is not adopted; the job runs again', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-parallel-resume-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    reviewStrategy: 'independent',
    concurrency: 2,
    maxAgentCalls: 20,
  });
  const probe = crashAfterFirst(root);
  await runTask(state, { invokeAgent: probe.invokeAgent });
  probe.check();
  const adopted = probe.adopted;
  await copyFile(join(root, '.chalko/task.json.crash'), join(root, '.chalko/task.json'));
  await rm(join(root, '.chalko/task.json.crash'));
  const log = (await readdir(join(root, '.chalko/logs'))).find(f => f.endsWith('-' + adopted + '.json'));
  await writeFile(
    join(root, '.chalko/logs', log),
    (await readFile(join(root, '.chalko/logs', log), 'utf8')).replace('Fixture', 'Altered'),
  );
  const crashed = await loadTask(root),
    resumed = [];
  await runTask(crashed, {
    invokeAgent: async o => {
      resumed.push(o.prompt);
      return review(o);
    },
  });
  assert.equal(resumed.length, 2, 'an altered log is no evidence; both jobs run');
  assert.ok(!crashed.events.some(e => e.type === 'review-adopted'));
});

test('a completed parallel review is not adopted after the source, criteria or model profile changes', async t => {
  for (const changed of ['source', 'criteria', 'profile', 'task-binding', 'route-binding']) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-parallel-binding-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
    const state = await createTask(root, 'audit', {
      adapter: 'codex',
      reviewStrategy: 'independent',
      concurrency: 2,
      maxAgentCalls: 20,
    });
    const probe = crashAfterFirst(root);
    await runTask(state, { invokeAgent: probe.invokeAgent });
    probe.check();
    await copyFile(join(root, '.chalko/task.json.crash'), join(root, '.chalko/task.json'));
    const crashed = await loadTask(root);
    if (changed === 'source') await writeFile(join(root, 'main.mjs'), 'export const value=43;\n');
    if (changed === 'criteria') await writeFile(join(root, 'ACCEPTANCE.md'), 'Require correct boundary behavior.\n');
    if (changed === 'profile') crashed.options.models = { standard: { model: 'different-model', effort: 'medium' } };
    if (changed === 'task-binding')
      for (const job of crashed.reviewJobs) if (job.completedLog) job.completedLog.taskId = 'different-task';
    if (changed === 'route-binding')
      for (const job of crashed.reviewJobs) if (job.completedLog) job.completedLog.route.effort = 'low';
    await saveTask(crashed);
    let resumed = 0;
    await runTask(crashed, {
      invokeAgent: async o => {
        resumed++;
        return review(o);
      },
    });
    assert.ok(resumed >= 2, changed + ' invalidates adoption');
    assert.ok(!crashed.events.some(e => e.type === 'review-adopted'), changed);
  }
});
