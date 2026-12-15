import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, loadTask, runTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';

const executeCheck = async check => ({
  command: check.command,
  status: 'passed',
  exitCode: 0,
  output: 'ok',
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
});

// Short quota deadlines are measured on a test-controlled clock. The harness reads Date.now() right after a quota answer to decide
// whether that wait is still active, and again on its next scheduling pass. In between it does its own bookkeeping (ledger and
// checkpoint writes), which can take more than 20 ms on a loaded machine, so a real-clock deadline of a few dozen milliseconds can
// pass before the harness first looks at it and the run silently takes another path. On this clock time stands still during harness
// bookkeeping and moves only when a fake provider call says it took that long.
function controlledClock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return ms => t.mock.timers.tick(ms);
}

async function makeDualProviderRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-dual-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await mkdir(join(dir, 'server'), { recursive: true });
  await mkdir(join(dir, 'lib'), { recursive: true });
  await writeFile(
    join(dir, 'server', 'auth.mjs'),
    'export function auth(req) { return Boolean(req?.headers?.authorization); }\n',
  );
  await writeFile(join(dir, 'lib', 'util.mjs'), 'export const add = (a, b) => a + b;\n');
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false }));
  return dir;
}

function cleanReviewResponse(opts) {
  const paths = JSON.parse(opts.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    providerInvoked: true,
    usage: { inputTokens: 1, outputTokens: 1 },
    text: JSON.stringify({
      reviewedFiles: paths,
      reviewedCriteria: [],
      ...(opts.reviewObjectives ? { reviewedObjectives: opts.reviewObjectives } : {}),
      findings: [],
      priorFindings: [],
      summary: 'clean',
      unreviewed: [],
      coverageLimits: [],
    }),
  };
}

test('resuming with one provider already waiting drains all pending scopes of the other provider before parking', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const retryAt = new Date(Date.now() + 600_000).toISOString();
  task.quotaWaits = {
    agent: {
      role: 'agent',
      adapter: 'claude',
      retryAt,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Claude rate limited',
    },
  };
  task.retryAt = retryAt;
  task.retryAtSource = 'provider';
  task.resumeAfterQuota = true;
  task.waitingQuotaRole = 'agent';
  task.waitingQuotaAdapter = 'claude';

  const calls = [];
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      calls.push(opts.adapter);
      if (opts.adapter === 'claude') throw new Error('Must not dispatch waiting claude adapter');
      return cleanReviewResponse(opts);
    },
  });
  const expectedTwinCount = task.reviewJobs.filter(j => j.secondOpinion === true).length;
  assert.ok(expectedTwinCount >= 1);
  assert.equal(calls.length, expectedTwinCount);
  assert.ok(calls.every(a => a === 'codex'));
  assert.equal(out.status, 'waiting_limit');
  assert.equal(out.waitingQuotaRole, 'agent');
  assert.equal(out.waitingQuotaAdapter, 'claude');
  assert.equal(out.retryAt, retryAt);
});

test('mid-run quota hit on one provider drains ready scopes of the other provider and preserves deferred jobs on resume', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const codexRetryAt = new Date(Date.now() + 300_000).toISOString();
  const round1 = [];
  const paused = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      round1.push(opts.adapter);
      if (opts.adapter === 'codex') {
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: codexRetryAt,
          reason: 'Codex weekly cap',
          usage: { inputTokens: 1, outputTokens: 0 },
        };
      }
      return cleanReviewResponse(opts);
    },
  });
  const expectedClaude = task.reviewJobs.filter(j => j.secondOpinion !== true).length;
  assert.equal(round1.filter(a => a === 'claude').length, expectedClaude);
  assert.equal(paused.status, 'waiting_limit');
  assert.equal(paused.waitingQuotaRole, 'reviewer');
  assert.equal(paused.waitingQuotaAdapter, 'codex');
  assert.equal(paused.retryAt, codexRetryAt);

  const resumed = await loadTask(dir);
  resumed.quotaWaits.reviewer.retryAt = new Date(Date.now() - 1000).toISOString();
  const round2 = [];
  const final = await runTask(resumed, {
    executeCheck,
    invokeAgent: async opts => {
      round2.push(opts.adapter);
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(final.status, 'verified', final.stopReason);
  assert.ok(round2.length >= 1 && round2.every(a => a === 'codex'));
});

// A short provider deadline that passes while the other provider drains is retried once in the same run, not turned into a
// 5-minute access check that spends one of the bounded rechecks.
test('a deferred job whose provider deadline passed while the other provider drained is retried in the same run', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const calls = [];
  let codexQuota = 0;
  const advance = controlledClock(t);
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      calls.push(opts.adapter);
      if (opts.adapter === 'codex' && codexQuota++ === 0)
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: new Date(Date.now() + 60).toISOString(),
          reason: 'Codex short backoff',
          usage: { inputTokens: 1, outputTokens: 0 },
        };
      if (opts.adapter === 'claude') advance(80);
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'verified', out.stopReason + ' ' + JSON.stringify(calls));
  assert.equal(out.quotaWaits?.reviewer?.quotaRechecks, undefined, 'no access check was spent');
  // A second quota answer for the retried job parks instead of looping.
  const dir2 = await makeDualProviderRepo(t);
  const task2 = await createTask(dir2, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const codexCalls = [];
  const out2 = await runTask(task2, {
    executeCheck,
    invokeAgent: async opts => {
      if (opts.adapter === 'codex') {
        codexCalls.push(1);
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: new Date(Date.now() + (codexCalls.length === 1 ? 60 : 300_000)).toISOString(),
          reason: 'Codex cap',
          usage: { inputTokens: 1, outputTokens: 0 },
        };
      }
      advance(80);
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out2.status, 'waiting_limit', out2.stopReason);
  assert.ok(
    codexCalls.length <= task2.reviewJobs.filter(j => j.secondOpinion === true).length + 1,
    'bounded: ' + codexCalls.length,
  );
  // Simulate a checkpoint write taking longer than the provider wait. The deadline must still be live when processing
  // the result and expired when the scheduler looks for the next job.
  const dir3 = await makeDualProviderRepo(t);
  const task3 = await createTask(dir3, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 40,
  });
  const twins = task3.reviewJobs.filter(j => j.secondOpinion === true).length;
  let spins = 0,
    expiredWhileSaving = 0,
    retryAt;
  Object.defineProperty(task3, 'toJSON', {
    value() {
      if (this.active === null && retryAt && this.quotaWaits?.reviewer?.retryAt === retryAt) {
        advance(6);
        expiredWhileSaving++;
        retryAt = null;
      }
      return { ...this };
    },
  });
  const out3 = await runTask(task3, {
    executeCheck,
    invokeAgent: async opts => {
      if (opts.adapter === 'codex') {
        spins++;
        retryAt = new Date(Date.now() + 5).toISOString();
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt,
          reason: 'Codex flapping',
          usage: { inputTokens: 1, outputTokens: 0 },
        };
      }
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out3.status, 'waiting_limit', out3.stopReason);
  assert.ok(expiredWhileSaving >= 2, 'repeated provider waits expire between scheduling passes');
  assert.ok(spins <= 2 * twins, 'bounded retries: ' + spins + ' calls for ' + twins + ' twin(s)');
  const attemptsPerTwin = out3.reviewJobs.filter(job => job.secondOpinion === true).map(job => job.attempts ?? 0);
  assert.ok(attemptsPerTwin.includes(2), 'at least one twin was retried when its first deadline expired');
  assert.ok(
    attemptsPerTwin.every(attempts => attempts <= 2),
    'each twin was attempted at most twice, including its first attempt',
  );
});

test('when both providers hit quota with different deadlines, park uses the earliest valid future retryAt', async t => {
  for (const codexEarlier of [false, true]) {
    const dir = await makeDualProviderRepo(t);
    const task = await createTask(dir, 'audit', {
      adapter: 'claude',
      secondReview: true,
      secondReviewAdapter: 'codex',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 20,
    });
    const claudeAt = new Date(Date.now() + (codexEarlier ? 1_200_000 : 120_000)).toISOString();
    const codexAt = new Date(Date.now() + (codexEarlier ? 90_000 : 900_000)).toISOString();
    const out = await runTask(task, {
      executeCheck,
      invokeAgent: async opts => ({
        status: 'quota',
        providerInvoked: true,
        retryAt: opts.adapter === 'claude' ? claudeAt : codexAt,
        reason: opts.adapter + ' limit',
        usage: { inputTokens: 1, outputTokens: 0 },
      }),
    });
    assert.equal(out.status, 'waiting_limit');
    assert.equal(out.retryAt, codexEarlier ? codexAt : claudeAt);
    assert.equal(out.waitingQuotaRole, codexEarlier ? 'reviewer' : 'agent');
    assert.equal(out.waitingQuotaAdapter, codexEarlier ? 'codex' : 'claude');
  }
});

test('a resumed task with both roles waiting parks on the earliest wait even when the saved waiting role names the later one', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const earlierAgent = new Date(Date.now() + 120_000).toISOString();
  const laterReviewer = new Date(Date.now() + 1_200_000).toISOString();
  task.status = 'waiting_limit';
  task.stopReason = 'Codex 20m';
  task.resumeAfterQuota = true;
  task.waitingQuotaRole = 'reviewer';
  task.waitingQuotaAdapter = 'codex';
  task.retryAt = laterReviewer;
  task.retryAtSource = 'provider';
  task.quotaWaits = {
    agent: {
      role: 'agent',
      adapter: 'claude',
      retryAt: earlierAgent,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Claude 2m',
    },
    reviewer: {
      role: 'reviewer',
      adapter: 'codex',
      retryAt: laterReviewer,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Codex 20m',
    },
  };
  await saveTask(task);
  let invoked = 0;
  const out = await runTask(await loadTask(dir), {
    executeCheck,
    invokeAgent: async () => {
      invoked++;
      throw new Error('Must not dispatch when both roles wait');
    },
  });
  assert.equal(invoked, 0);
  assert.equal(out.status, 'waiting_limit');
  assert.equal(out.waitingQuotaRole, 'agent');
  assert.equal(out.waitingQuotaAdapter, 'claude');
  assert.equal(out.retryAt, earlierAgent);
  assert.equal(out.stopReason, 'Claude 2m');
});

test('a quota wait that already ended when its batch finished stops the run without re-dispatching that job or starting another scope', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-misswait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  for (const folder of ['a', 'b', 'c', 'd']) {
    await mkdir(join(dir, folder), { recursive: true });
    for (const file of ['one.mjs', 'two.mjs', 'three.mjs']) {
      await writeFile(join(dir, folder, file), `export const ${folder}_${file.replace('.mjs', '')} = 1;\n`);
    }
  }
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false }));
  const task = await createTask(dir, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 2,
    maxAgentCalls: 20,
  });
  assert.ok(
    task.reviewJobs.length >= 3,
    'Need >= 3 scopes so stopping early leaves pending work: ' + task.reviewJobs.map(j => j.id),
  );
  // Both jobs of the first batch are dispatched: job 0 answers with a 25 ms wait, and job 1 takes 80 ms counted from that answer, so
  // job 0's wait has ended when the batch is processed. The run must stop there instead of dispatching job 2 or retrying job 0.
  const dispatches = [];
  const advance = controlledClock(t);
  let deadlineSet;
  const deadlineCreated = new Promise(done => (deadlineSet = done));
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      const idx = dispatches.length;
      const paths = JSON.parse(opts.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      dispatches.push(paths);
      if (idx === 0) {
        const soon = new Date(Date.now() + 25).toISOString();
        deadlineSet();
        return {
          status: 'quota',
          providerInvoked: false,
          retryAt: soon,
          reason: 'Fleeting provider backoff',
          usage: null,
          text: '',
        };
      }
      await deadlineCreated;
      advance(80);
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'waiting_limit');
  assert.equal(
    dispatches.length,
    2,
    'Must stop after batch 1 without dispatching remaining scope or re-dispatching job 0: ' +
      JSON.stringify(dispatches),
  );
});

test('single-provider parallel quota responses preserve the later deadline and stopReason names that parked deadline', async t => {
  for (const laterFirst of [true, false]) {
    const dir = await makeDualProviderRepo(t);
    const task = await createTask(dir, 'audit', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 2,
      maxAgentCalls: 20,
    });
    assert.ok(task.reviewJobs.length >= 2);
    const earlier = new Date(Date.now() + 120_000).toISOString();
    const later = new Date(Date.now() + 900_000).toISOString();
    let idx = 0;
    const out = await runTask(task, {
      executeCheck,
      invokeAgent: async () => {
        const i = idx++;
        const firstIsLater = laterFirst ? i === 0 : i !== 0;
        if (!firstIsLater) await new Promise(r => setTimeout(r, 25));
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: firstIsLater ? later : earlier,
          reason: firstIsLater ? 'Later 15m limit' : 'Earlier 2m limit',
          usage: { inputTokens: 1, outputTokens: 0 },
        };
      },
    });
    assert.equal(out.status, 'waiting_limit');
    assert.equal(out.retryAt, later);
    assert.equal(out.stopReason, 'Later 15m limit');
    assert.equal(out.quotaWaits.agent.reason, 'Later 15m limit');
  }
});

test('without second-review twins, architecture runs alone and the early visual review runs before the remaining source slices, also after a format retry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-visorder-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'server'), { recursive: true });
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'lib'), { recursive: true });
  await mkdir(join(dir, 'docs'), { recursive: true });
  await mkdir(join(dir, '.chalko', 'captures'), { recursive: true });
  for (const [folder, name] of [
    ['server', 'a.mjs'],
    ['server', 'b.mjs'],
    ['server', 'c.mjs'],
    ['src', 'a.mjs'],
    ['src', 'b.mjs'],
    ['src', 'c.mjs'],
    ['lib', 'a.mjs'],
    ['lib', 'b.mjs'],
    ['lib', 'c.mjs'],
    ['docs', 'a.md'],
    ['docs', 'b.md'],
    ['docs', 'c.md'],
  ]) {
    await writeFile(join(dir, folder, name), `export const x = "${folder}/${name}";\n`);
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const sha = b => createHash('sha256').update(b).digest('hex');
  await writeFile(join(dir, '.chalko', 'captures', 'desk.png'), png);
  const capText = JSON.stringify({
    schema: 1,
    revision: 'r',
    capturedAt: new Date().toISOString(),
    views: [{ id: 'desk', path: '.chalko/captures/desk.png', sha256: sha(png) }],
  });
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'] }],
      visualReview: { packet: '.chalko/captures/review.json', views: ['desk'], criteria: 'Layout clean.' },
    }),
  );
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 2,
    maxAgentCalls: 30,
  });
  const order = [];
  let archRetries = 0;
  const out = await runTask(task, {
    executeCheck: async c => {
      const startedAt = new Date().toISOString();
      const revCap = JSON.stringify({
        schema: 1,
        revision: task.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desk', path: '.chalko/captures/desk.png', sha256: sha(png) }],
      });
      await writeFile(join(dir, '.chalko', 'captures', 'review.json'), revCap);
      return {
        command: c.command,
        status: 'passed',
        exitCode: 0,
        output: 'ok\nCHALKO_CAPTURE_SHA256 ' + sha(revCap),
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    },
    invokeAgent: async opts => {
      if (opts.purpose === 'visual-review') {
        order.push('visual');
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          imageCleanup: { complete: true },
          imageReceipts: [{ id: 'desk', sha256: sha(png), width: 1, height: 1, bytes: png.length }],
          text: JSON.stringify({
            reviewedImages: ['desk'],
            improvementReviews: [{ imageId: 'desk', status: 'reviewed', observation: 'ok' }],
            opportunities: [],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({ imageId: 'desk', dimension, status: 'pass', observation: 'ok' }),
            ),
            findings: [],
            summary: 'ok',
            limits: [],
          }),
        };
      }
      const isArch = opts.prompt.includes('architecture/security:');
      order.push(isArch ? 'arch' : 'source');
      if (isArch && archRetries === 0) {
        archRetries++;
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          text: 'not valid json for formatRetry',
        };
      }
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'verified', out.stopReason);
  const firstVisual = order.indexOf('visual');
  const firstArch = order.indexOf('arch');
  const lastArch = order.lastIndexOf('arch');
  assert.ok(
    firstArch >= 0 && firstVisual === firstArch + 1,
    'Set-at-dispatch must run early visual immediately after first architecture dispatch: ' + JSON.stringify(order),
  );
  assert.ok(lastArch > firstVisual, 'Retried architecture runs after early visual: ' + JSON.stringify(order));
  assert.ok(
    order.slice(firstVisual + 1).some(x => x === 'source'),
    'Early visual must precede remaining source slices: ' + JSON.stringify(order),
  );
});

test('without second-review twins, a format retry and an inline review asking for more context are re-queued and complete', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
    maxAgentCalls: 10,
  });
  let step = 0;
  const purposes = [];
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      step++;
      purposes.push(opts.purpose ?? 'tools');
      if (step === 1)
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          text: JSON.stringify({ needsContext: true, reason: 'Need git log check' }),
        };
      if (step === 2) return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'not json' };
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'verified', out.stopReason);
  assert.deepEqual(purposes, ['inline-review', 'tools', 'tools']);
});

test('a quota answer alongside a fatal error parks at once without draining remaining scopes, and checkpoints without quotaWaits still load and resume', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 2,
    maxAgentCalls: 20,
  });
  const waitAt = new Date(Date.now() + 240_000).toISOString();
  let calls = 0;
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      calls++;
      if (opts.adapter === 'codex')
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: waitAt,
          reason: 'Codex quota',
          usage: { inputTokens: 1, outputTokens: 0 },
        };
      return { status: 'blocked', reason: 'Fatal error', usage: { inputTokens: 1, outputTokens: 0 } };
    },
  });
  assert.equal(out.status, 'waiting_limit');
  assert.equal(calls, 2, 'Simultaneous fatal+quota stops after the batch without draining extra batches');

  // Legacy checkpoint without quotaWaits: future wait stays parked, elapsed wait resumes and completes.
  const dirLeg = await makeDualProviderRepo(t);
  const leg = await createTask(dirLeg, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 10,
  });
  const futureWait = new Date(Date.now() + 300_000).toISOString();
  delete leg.quotaWaits;
  leg.status = 'waiting_limit';
  leg.retryAt = futureWait;
  leg.retryAtSource = 'provider';
  leg.resumeAfterQuota = true;
  leg.waitingQuotaRole = 'agent';
  leg.quotaRechecks = 1;
  await saveTask(leg);
  const parkedLeg = await runTask(await loadTask(dirLeg), {
    executeCheck,
    invokeAgent: async () => {
      throw new Error('Should stay parked');
    },
  });
  assert.equal(parkedLeg.status, 'waiting_limit');
  assert.equal(parkedLeg.retryAt, futureWait);

  const loadedLeg = await loadTask(dirLeg);
  loadedLeg.retryAt = new Date(Date.now() - 1000).toISOString();
  delete loadedLeg.quotaWaits;
  await saveTask(loadedLeg);
  const doneLeg = await runTask(await loadTask(dirLeg), { executeCheck, invokeAgent: cleanReviewResponse });
  assert.equal(doneLeg.status, 'verified', doneLeg.stopReason);
});

test('a budget stop after an earlier quota answer keeps the per-role wait without a stale top-level retryAt in the status report', async t => {
  const dir = await makeDualProviderRepo(t);
  const t2 = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
    maxTokens: 1000,
  });
  let step = 0;
  const out2 = await runTask(t2, {
    executeCheck,
    invokeAgent: async opts => {
      step++;
      if (step === 1 && opts.adapter === 'claude') {
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: new Date(Date.now() + 300_000).toISOString(),
          reason: 'Claude rate limit',
          usage: null,
        };
      }
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out2.status, 'blocked');
  assert.equal(out2.resumeAfterQuota, undefined);
  assert.equal(out2.retryAt, undefined);
  assert.ok(out2.quotaWaits?.agent?.retryAt);
  const rep = await statusReport(out2);
  assert.equal(rep.status, 'blocked');
  assert.equal(rep.retryAt, null);
  assert.equal(rep.stop?.kind, 'usage_unknown_under_cap');
  assert.equal(rep.quotaRecovery?.byRole?.agent?.waiting, true);
  assert.ok(rep.quotaRecovery?.byRole?.agent?.retryAt);
});

test('a short quota wait that ends mid-run and a repeated quota answer leave a resumable checkpoint with a valid retryAt', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'codex',
    secondReview: true,
    secondReviewAdapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  let call = 0,
    codexRetried = false;
  const advance = controlledClock(t);
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      call++;
      if (call === 1 && opts.adapter === 'codex') {
        return {
          status: 'quota',
          providerInvoked: false,
          retryAt: new Date(Date.now() + 20).toISOString(),
          reason: 'Short codex backoff',
          usage: null,
          text: '',
        };
      }
      // The elapsed short wait is retried once in the same run; a second quota answer without a deadline gets an access check.
      if (opts.adapter === 'codex' && !codexRetried) {
        codexRetried = true;
        return { status: 'quota', providerInvoked: false, reason: 'Codex still limited', usage: null, text: '' };
      }
      if (opts.adapter === 'claude') {
        advance(45);
        return cleanReviewResponse(opts);
      }
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'waiting_limit');
  assert.ok(
    Number.isFinite(Date.parse(out.retryAt)),
    'Checkpoint must retain a valid recheck retryAt rather than undefined: ' +
      JSON.stringify({ retryAt: out.retryAt, quotaWaits: out.quotaWaits }),
  );
  assert.equal(out.resumeAfterQuota, true);
  // Resuming once the recheck is due completes cleanly without "Saved quota wait has no valid reset deadline".
  const loaded = await loadTask(dir);
  loaded.retryAt = new Date(Date.now() - 1000).toISOString();
  loaded.quotaWaits.agent.retryAt = loaded.retryAt;
  await saveTask(loaded);
  const resumed = await runTask(await loadTask(dir), { executeCheck, invokeAgent: cleanReviewResponse });
  assert.equal(resumed.status, 'verified', resumed.stopReason);
});

test('an early visual review that stops on an error after the other role hit quota clears the stale top-level retryAt and resumeAfterQuota', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-earlyvis-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  for (const [folder, name] of [
    ['server', 'a.mjs'],
    ['server', 'b.mjs'],
    ['server', 'c.mjs'],
    ['src', 'a.mjs'],
    ['src', 'b.mjs'],
    ['src', 'c.mjs'],
    ['lib', 'a.mjs'],
    ['lib', 'b.mjs'],
    ['lib', 'c.mjs'],
    ['docs', 'a.md'],
    ['docs', 'b.md'],
    ['docs', 'c.md'],
  ]) {
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, folder, name), `export const x = "${folder}/${name}";\n`);
  }
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'] }],
      visualReview: { packet: '.chalko/captures/review.json', views: ['desk'], criteria: 'Layout clean.' },
    }),
  );
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      if (opts.adapter === 'codex') {
        return {
          status: 'quota',
          providerInvoked: false,
          retryAt: new Date(Date.now() + 300_000).toISOString(),
          reason: 'Codex twin limit',
          usage: null,
          text: '',
        };
      }
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'needs_review');
  assert.equal(out.resumeAfterQuota, undefined);
  assert.equal(out.retryAt, undefined);
  assert.ok(out.quotaWaits?.reviewer?.retryAt);
});

test('--review-agent without --second-review batches a re-queued architecture review at the configured concurrency', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-revagent-parity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  for (const [folder, name] of [
    ['server', 'a.mjs'],
    ['server', 'b.mjs'],
    ['server', 'c.mjs'],
    ['src', 'a.mjs'],
    ['src', 'b.mjs'],
    ['src', 'c.mjs'],
    ['lib', 'a.mjs'],
    ['lib', 'b.mjs'],
    ['lib', 'c.mjs'],
    ['utils', 'a.mjs'],
    ['utils', 'b.mjs'],
    ['utils', 'c.mjs'],
    ['docs', 'a.md'],
    ['docs', 'b.md'],
    ['docs', 'c.md'],
  ]) {
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, folder, name), `export const x = "${folder}/${name}";\n`);
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const sha = b => createHash('sha256').update(b).digest('hex');
  await mkdir(join(dir, '.chalko', 'captures'), { recursive: true });
  await writeFile(join(dir, '.chalko', 'captures', 'desk.png'), png);
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'] }],
      visualReview: { packet: '.chalko/captures/review.json', views: ['desk'], criteria: 'Layout clean.' },
    }),
  );
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    reviewAgent: 'codex',
    trustChecks: true,
    concurrency: 2,
    maxAgentCalls: 30,
  });
  assert.equal(
    task.reviewJobs.some(j => j.secondOpinion === true),
    false,
  );
  let archRetries = 0;
  let inFlight = 0;
  let maxRequeuedBatch = 0;
  let sawArchRetryDispatch = false;
  let waitedForBatch = false;
  let sourceStarted = 0;
  const sourceJobs = task.reviewJobs.filter(j => j.id !== 'architecture-security').length;
  const overlap = Promise.withResolvers();
  // Wait for the re-queued review and its batch partner to be in flight together, bounded so that a scheduler that never
  // batches them still fails the assertion below.
  const untilOverlap = async () => {
    let timer;
    try {
      await Promise.race([overlap.promise, new Promise(r => (timer = setTimeout(r, 10000)))]);
    } finally {
      clearTimeout(timer);
    }
  };
  const out = await runTask(task, {
    executeCheck: async c => {
      const startedAt = new Date().toISOString();
      const revCap = JSON.stringify({
        schema: 1,
        revision: task.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desk', path: '.chalko/captures/desk.png', sha256: sha(png) }],
      });
      await writeFile(join(dir, '.chalko', 'captures', 'review.json'), revCap);
      return {
        command: c.command,
        status: 'passed',
        exitCode: 0,
        output: 'ok\nCHALKO_CAPTURE_SHA256 ' + sha(revCap),
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    },
    invokeAgent: async opts => {
      if (opts.purpose === 'visual-review') {
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          imageCleanup: { complete: true },
          imageReceipts: [{ id: 'desk', sha256: sha(png), width: 1, height: 1, bytes: png.length }],
          text: JSON.stringify({
            reviewedImages: ['desk'],
            improvementReviews: [{ imageId: 'desk', status: 'reviewed', observation: 'ok' }],
            opportunities: [],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({ imageId: 'desk', dimension, status: 'pass', observation: 'ok' }),
            ),
            findings: [],
            summary: 'ok',
            limits: [],
          }),
        };
      }
      if (opts.prompt.includes('architecture/security:') && archRetries === 0) {
        archRetries++;
        return {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 1, outputTokens: 1 },
          text: 'not-valid-json',
        };
      }
      const architecture = opts.prompt.includes('architecture/security:');
      if (architecture && archRetries > 0) {
        sawArchRetryDispatch = true;
      }
      if (!architecture) sourceStarted++;
      inFlight++;
      if (sawArchRetryDispatch) maxRequeuedBatch = Math.max(maxRequeuedBatch, inFlight);
      if (sawArchRetryDispatch && inFlight > 1) overlap.resolve();
      if (sawArchRetryDispatch && !waitedForBatch) {
        // The retry entered first: a busy runner can take more than 30 ms to dispatch its batch partner.
        waitedForBatch = true;
        await untilOverlap();
      } else if (!architecture && sourceStarted === sourceJobs && !sawArchRetryDispatch) {
        // The re-queued retry runs last, batched with the last source review; a busy runner can dispatch it more than
        // 30 ms after that partner, so the partner stays in flight until the retry enters.
        await untilOverlap();
      } else await new Promise(r => setTimeout(r, 30));
      inFlight--;
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'verified', out.stopReason);
  assert.equal(
    maxRequeuedBatch,
    2,
    'Non-twin --review-agent must batch re-queued architecture at maxBatch=2 like main',
  );
});

test('the early visual review waits for its role quota while ready scopes of the other role drain', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-viswait-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  for (const [folder, name] of [
    ['server', 'a.mjs'],
    ['server', 'b.mjs'],
    ['server', 'c.mjs'],
    ['src', 'a.mjs'],
    ['src', 'b.mjs'],
    ['src', 'c.mjs'],
    ['lib', 'a.mjs'],
    ['lib', 'b.mjs'],
    ['lib', 'c.mjs'],
    ['docs', 'a.md'],
    ['docs', 'b.md'],
    ['docs', 'c.md'],
  ]) {
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, folder, name), `export const x = "${folder}/${name}";\n`);
  }
  await writeFile(
    join(dir, 'server', 'auth.mjs'),
    'export function auth(req) { return Boolean(req?.headers?.authorization); }\n',
  );
  await writeFile(
    join(dir, 'src', 'auth.mjs'),
    'export async function login(req, res) { const token = req.headers.authorization; if (!token) throw Error(401); return res.json({ session: token, passwordReset: true }); }\n',
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const sha = b => createHash('sha256').update(b).digest('hex');
  await mkdir(join(dir, '.chalko', 'captures'), { recursive: true });
  await writeFile(join(dir, '.chalko', 'captures', 'desk.png'), png);
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'] }],
      visualReview: { packet: '.chalko/captures/review.json', views: ['desk'], criteria: 'Layout clean.' },
    }),
  );
  // Pass 1 completes source-server, its twin, architecture-security and its twin, so architecture counts as seen and the codex
  // twin of source-src is the first ready scope in pass 2.
  const pass1 = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 4,
    partialAudit: true,
  });
  await runTask(pass1, {
    executeCheck: async c => {
      const startedAt = new Date().toISOString();
      const revCap = JSON.stringify({
        schema: 1,
        revision: pass1.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desk', path: '.chalko/captures/desk.png', sha256: sha(png) }],
      });
      await writeFile(join(dir, '.chalko', 'captures', 'review.json'), revCap);
      return {
        command: c.command,
        status: 'passed',
        exitCode: 0,
        output: 'ok\nCHALKO_CAPTURE_SHA256 ' + sha(revCap),
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    },
    invokeAgent: async opts => cleanReviewResponse(opts),
  });
  // Pass 2: the agent role, which runs the visual review, has an active quota wait while codex twin scopes are ready; codex must
  // drain them before the run parks, and the visual review must not run.
  const loaded = await loadTask(dir);
  loaded.options.maxAgentCalls = 30;
  loaded.quotaWaits = {
    agent: {
      role: 'agent',
      adapter: 'claude',
      retryAt: new Date(Date.now() + 300_000).toISOString(),
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Claude wait',
    },
  };
  await saveTask(loaded);
  const events = [];
  const out = await runTask(await loadTask(dir), {
    executeCheck: async c => {
      const startedAt = new Date().toISOString();
      const revCap = JSON.stringify({
        schema: 1,
        revision: loaded.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desk', path: '.chalko/captures/desk.png', sha256: sha(png) }],
      });
      await writeFile(join(dir, '.chalko', 'captures', 'review.json'), revCap);
      return {
        command: c.command,
        status: 'passed',
        exitCode: 0,
        output: 'ok\nCHALKO_CAPTURE_SHA256 ' + sha(revCap),
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    },
    invokeAgent: async opts => {
      if (opts.purpose === 'visual-review') {
        events.push('visual');
        return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: '{}' };
      }
      events.push(opts.adapter);
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'waiting_limit');
  assert.ok(
    events.includes('codex'),
    'Codex twin scope must drain even when seenArchitecture=true and primaryVisualRole waits: ' +
      JSON.stringify(events),
  );
  assert.equal(
    events.includes('visual'),
    false,
    'visualPhase must not run while primaryVisualRole wait is active: ' + JSON.stringify(events),
  );
});

test('an architecture review deferred by quota is retried once before the early visual review, which never runs ahead of it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-archdefer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  for (const [folder, name] of [
    ['server', 'a.mjs'],
    ['server', 'b.mjs'],
    ['server', 'c.mjs'],
    ['src', 'a.mjs'],
    ['src', 'b.mjs'],
    ['src', 'c.mjs'],
    ['lib', 'a.mjs'],
    ['lib', 'b.mjs'],
    ['lib', 'c.mjs'],
    ['docs', 'a.md'],
    ['docs', 'b.md'],
    ['docs', 'c.md'],
  ]) {
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, folder, name), `export const x = "${folder}/${name}";\n`);
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const sha = b => createHash('sha256').update(b).digest('hex');
  await mkdir(join(dir, '.chalko', 'captures'), { recursive: true });
  await writeFile(join(dir, '.chalko', 'captures', 'desk.png'), png);
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'] }],
      visualReview: { packet: '.chalko/captures/review.json', views: ['desk'], criteria: 'Layout clean.' },
    }),
  );
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 30,
  });
  let archQuotaCount = 0;
  let visualCalled = false;
  const advance = controlledClock(t);
  const out = await runTask(task, {
    executeCheck: async c => {
      const startedAt = new Date().toISOString();
      const revCap = JSON.stringify({
        schema: 1,
        revision: task.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desk', path: '.chalko/captures/desk.png', sha256: sha(png) }],
      });
      await writeFile(join(dir, '.chalko', 'captures', 'review.json'), revCap);
      return {
        command: c.command,
        status: 'passed',
        exitCode: 0,
        output: 'ok\nCHALKO_CAPTURE_SHA256 ' + sha(revCap),
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    },
    invokeAgent: async opts => {
      if (opts.purpose === 'visual-review') {
        visualCalled = true;
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          imageCleanup: { complete: true },
          imageReceipts: [{ id: 'desk', sha256: sha(png), width: 1, height: 1, bytes: png.length }],
          text: JSON.stringify({
            reviewedImages: ['desk'],
            improvementReviews: [{ imageId: 'desk', status: 'reviewed', observation: 'ok' }],
            opportunities: [],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({ imageId: 'desk', dimension, status: 'pass', observation: 'ok' }),
            ),
            findings: [],
            summary: 'ok',
            limits: [],
          }),
        };
      }
      if (opts.adapter === 'claude' && opts.prompt.includes('architecture/security:')) {
        archQuotaCount++;
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: new Date(Date.now() + 20).toISOString(),
          reason: 'Short arch backoff',
          usage: { inputTokens: 1, outputTokens: 0 },
        };
      }
      if (opts.adapter === 'codex') advance(60);
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(visualCalled, false, 'visualPhase must NOT run before deferred primary architecture completes');
  assert.equal(out.status, 'waiting_limit');
  assert.equal(archQuotaCount, 2, 'the elapsed short wait is retried once in the run, then parks');
});

test('an ended quota wait is removed from the checkpoint once a later call for that role succeeds', async t => {
  const dir = await makeDualProviderRepo(t);
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const advance = controlledClock(t);
  const staleRetryAt = new Date(Date.now() + 25).toISOString();
  task.quotaWaits = {
    agent: {
      role: 'agent',
      adapter: 'claude',
      retryAt: staleRetryAt,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Elapsed sentinel reason',
    },
  };
  task.retryAt = staleRetryAt;
  task.retryAtSource = 'provider';
  task.resumeAfterQuota = true;
  task.waitingQuotaRole = 'agent';
  task.waitingQuotaAdapter = 'claude';
  // The agent starts with a 25 ms wait, so the reviewer (codex) is dispatched first; its call takes 65 ms, after which the agent's
  // wait has ended and its next call succeeds.
  let codexCount = 0;
  const out = await runTask(task, {
    executeCheck,
    invokeAgent: async opts => {
      if (opts.adapter === 'codex' && codexCount === 0) {
        codexCount++;
        advance(65);
      }
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'verified', out.stopReason);
  const reloaded = await loadTask(dir);
  assert.equal(
    reloaded.quotaWaits?.agent,
    undefined,
    'Elapsed agent quotaWait must be deleted so stale retryAt/reason do not remain',
  );
  assert.equal(reloaded.retryAt, undefined);
  assert.equal(reloaded.waitingQuotaRole, undefined);
});

test('--second-review keeps architecture twin isolated before early visual under concurrency > 1', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-twinarch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  for (const [folder, name] of [
    ['server', 'a.mjs'],
    ['server', 'b.mjs'],
    ['server', 'c.mjs'],
    ['src', 'a.mjs'],
    ['src', 'b.mjs'],
    ['src', 'c.mjs'],
    ['lib', 'a.mjs'],
    ['lib', 'b.mjs'],
    ['lib', 'c.mjs'],
    ['docs', 'a.md'],
    ['docs', 'b.md'],
    ['docs', 'c.md'],
  ]) {
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, folder, name), `export const x = "${folder}/${name}";\n`);
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const sha = b => createHash('sha256').update(b).digest('hex');
  await mkdir(join(dir, '.chalko', 'captures'), { recursive: true });
  await writeFile(join(dir, '.chalko', 'captures', 'desk.png'), png);
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'] }],
      visualReview: { packet: '.chalko/captures/review.json', views: ['desk'], criteria: 'Layout clean.' },
    }),
  );
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 2,
    maxAgentCalls: 30,
  });
  const order = [];
  const out = await runTask(task, {
    executeCheck: async c => {
      const startedAt = new Date().toISOString();
      const revCap = JSON.stringify({
        schema: 1,
        revision: task.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desk', path: '.chalko/captures/desk.png', sha256: sha(png) }],
      });
      await writeFile(join(dir, '.chalko', 'captures', 'review.json'), revCap);
      return {
        command: c.command,
        status: 'passed',
        exitCode: 0,
        output: 'ok\nCHALKO_CAPTURE_SHA256 ' + sha(revCap),
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    },
    invokeAgent: async opts => {
      if (opts.purpose === 'visual-review') {
        order.push('visual');
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          imageCleanup: { complete: true },
          imageReceipts: [{ id: 'desk', sha256: sha(png), width: 1, height: 1, bytes: png.length }],
          text: JSON.stringify({
            reviewedImages: ['desk'],
            improvementReviews: [{ imageId: 'desk', status: 'reviewed', observation: 'ok' }],
            opportunities: [],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({ imageId: 'desk', dimension, status: 'pass', observation: 'ok' }),
            ),
            findings: [],
            summary: 'ok',
            limits: [],
          }),
        };
      }
      order.push((opts.prompt.includes('architecture/security:') ? 'arch' : 'source') + ':' + opts.adapter);
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(out.status, 'verified', out.stopReason);
  const firstVisual = order.indexOf('visual');
  const twinArch = order.indexOf('arch:codex');
  assert.ok(
    twinArch >= 0 && twinArch === firstVisual - 1,
    'Architecture twin runs alone right before early visual: ' + JSON.stringify(order),
  );
  assert.equal(
    firstVisual,
    4,
    'No extra source slice batches alongside arch~second before early visual: ' + JSON.stringify(order),
  );
});

test('a short quota wait alongside a parallel call that exhausts its access checks blocks instead of waiting without a retryAt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-quota-exhsib-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  for (const folder of ['a', 'b', 'c', 'd']) {
    await mkdir(join(dir, folder), { recursive: true });
    for (const file of ['one.mjs', 'two.mjs', 'three.mjs']) {
      await writeFile(join(dir, folder, file), `export const ${folder}_${file.replace('.mjs', '')} = 1;\n`);
    }
  }
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false }));
  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 2,
    maxAgentCalls: 20,
  });
  assert.ok(task.reviewJobs.length >= 2);
  task.quotaWaits = { agent: { role: 'agent', adapter: 'claude', quotaRechecks: 3 } };
  await saveTask(task);
  let call = 0;
  const out = await runTask(await loadTask(dir), {
    executeCheck,
    invokeAgent: async () => {
      const idx = call++;
      if (idx === 0) {
        return {
          status: 'quota',
          providerInvoked: true,
          retryAt: new Date(Date.now() + 20).toISOString(),
          reason: 'Brief wait',
          usage: null,
        };
      }
      await new Promise(r => setTimeout(r, 45));
      return { status: 'quota', providerInvoked: true, reason: 'No retryAt after 3 rechecks', usage: null };
    },
  });
  assert.equal(out.status, 'blocked');
  assert.notEqual(out.stopReason, 'Brief wait');
  assert.equal(out.retryAt, undefined);
});

test('resume completes cleanly when waiting provider has no remaining scopes, and invalid waiting deadline fails closed to blocked', async t => {
  const codexWait = new Date(Date.now() + 300_000).toISOString();

  // Case A: codex has an active quotaWait, all codex ~second scopes already have real sealed reviews, and only claude scopes remain -> completes and reaches verified.
  const dir2 = await makeDualProviderRepo(t);
  const t2 = await createTask(dir2, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  const seeded = await runTask(t2, {
    executeCheck,
    invokeAgent: async opts => cleanReviewResponse(opts),
  });
  assert.equal(seeded.status, 'verified');
  seeded.reviews = seeded.reviews.filter(r => r.jobId.endsWith('~second'));
  for (const j of seeded.reviewJobs) if (!j.secondOpinion) delete j.completedLog;
  seeded.status = 'waiting_limit';
  seeded.retryAt = codexWait;
  seeded.retryAtSource = 'provider';
  seeded.resumeAfterQuota = true;
  seeded.waitingQuotaRole = 'reviewer';
  seeded.waitingQuotaAdapter = 'codex';
  seeded.quotaWaits = {
    reviewer: {
      role: 'reviewer',
      adapter: 'codex',
      retryAt: codexWait,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Codex waiting',
    },
  };
  await saveTask(seeded);

  const loaded = await loadTask(dir2);
  const resumeAdapters = [];
  const verifiedOut = await runTask(loaded, {
    executeCheck,
    invokeAgent: async opts => {
      resumeAdapters.push(opts.adapter);
      if (opts.adapter === 'codex') throw new Error('Codex is waiting and must not be invoked');
      return cleanReviewResponse(opts);
    },
  });
  assert.equal(verifiedOut.status, 'verified', verifiedOut.stopReason);
  assert.ok(resumeAdapters.length >= 2 && resumeAdapters.every(a => a === 'claude'));

  // Case B: corrupt/invalid reset deadline on waiting role fails closed to blocked.
  const dir3 = await makeDualProviderRepo(t);
  const t3 = await createTask(dir3, 'audit', {
    adapter: 'claude',
    secondReview: true,
    secondReviewAdapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
  });
  t3.quotaWaits = {
    agent: {
      role: 'agent',
      adapter: 'claude',
      retryAt: 'not-a-valid-date',
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Broken reset',
    },
    reviewer: {
      role: 'reviewer',
      adapter: 'codex',
      retryAt: codexWait,
      retryAtSource: 'provider',
      resumeAfterQuota: true,
      reason: 'Codex waiting',
    },
  };
  const blockedOut = await runTask(t3, {
    executeCheck,
    invokeAgent: async () => {
      throw new Error('Must not invoke waiting providers');
    },
  });
  assert.equal(blockedOut.status, 'blocked');
  assert.match(blockedOut.stopReason, /no valid reset deadline/);
});
