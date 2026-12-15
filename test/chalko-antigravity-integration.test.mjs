import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, access, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep, basename } from 'node:path';
import { createTask, runTask, loadTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
import { decideGate, gatePolicy } from '../scripts/chalko/gate.mjs';
import { allowMessage } from '../scripts/chalko/gate-report.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
const model = 'gemini-3.8-flash-low',
  sid = '12345678-1234-4234-8234-123456789abc';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-antigravity-integration-'));
  t.after(async () => {
    const base = await realpath(tmpdir()),
      target = await realpath(root),
      r = relative(base, target);
    assert.ok(
      r &&
        !isAbsolute(r) &&
        r !== '..' &&
        !r.startsWith('..' + sep) &&
        basename(target).startsWith('chalko-antigravity-integration-'),
    );
    await rm(target, { recursive: true, force: true });
  });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  return root;
}
const passed = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'synthetic fixture check',
});
function reviewText(prompt, findings = []) {
  const paths = JSON.parse(prompt.split('Assigned paths: ')[1].split('\n')[0]),
    criteria = JSON.parse(prompt.split('Required criteria paths: ')[1].split('\n')[0]),
    objectives = JSON.parse(prompt.match(/reviewedObjectives: (\[[^\]]+\])/)[1]);
  return JSON.stringify({
    findings,
    summary: 'Synthetic native ACP boundary fixture',
    reviewedFiles: paths,
    reviewedCriteria: criteria,
    reviewedObjectives: objectives,
    unreviewed: [],
    coverageLimits: [],
    priorFindings: [],
  });
}
test('Antigravity fails closed on unsupported caps, effort, visual and native mutation policy before creating state', async t => {
  const root = await fixture(t),
    base = { adapter: 'antigravity', models: { standard: { model } } };
  for (const extra of [
    { models: {} },
    { models: { standard: { model: 'gemini-3.8-flash-medium' } } },
    { models: { standard: { model }, deep: { model: 'claude-opus-5-5-low' } } },
    { concurrency: 2 },
    { maxTokens: 100 },
    { maxBudgetUsd: 1 },
    { improveUX: true },
    { repairStrategy: 'native' },
    { reviewContext: 'tools' },
    { models: { standard: { model, effort: 'low' } } },
  ])
    await assert.rejects(createTask(root, 'audit', { ...base, ...extra }));
  await assert.rejects(access(join(root, '.chalko')));
});
test('Antigravity defaults to serial bounded snapshots and rejects unsupported cached model changes', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'audit', {
      adapter: 'antigravity',
      models: { standard: { model } },
      trustChecks: true,
    });
  assert.equal(state.options.concurrency, 1);
  assert.equal(state.options.reviewContext, 'inline-small');
  assert.equal(state.options.repairStrategy, 'proposal');
  assert.equal(state.options.maxBudgetUsd, null);
  let calls = 0;
  const invokeAgent = async options => {
    calls++;
    assert.equal(options.purpose, 'inline-review');
    assert.equal(options.readOnly, true);
    assert.equal(options.effort, undefined);
    assert.equal(options.model, model);
    assert.ok(options.prompt.includes('export const answer=42;'));
    await options.onSession(sid);
    return {
      status: 'completed',
      providerInvoked: true,
      sessionId: sid,
      usage: null,
      text: reviewText(options.prompt),
    };
  };
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal(calls, 1);
  const changed = await loadTask(root);
  changed.options.models.standard.model = 'gemini-3.8-flash-medium';
  assert.notEqual(
    (await statusReport(changed)).gate.status,
    'Verified',
    'A formerly clean cache cannot qualify a different unsupported model',
  );
  await assert.rejects(runTask(changed, { executeCheck: passed, invokeAgent }), /qualified|model/i);
  assert.equal(calls, 1);
  await saveTask(changed);
  await assert.rejects(loadTask(root), /qualified|model/i);
});

test('Antigravity supporting-context requests block after one call rather than switching to repository tools', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'audit', {
      adapter: 'antigravity',
      models: { standard: { model } },
      trustChecks: true,
      concurrency: 1,
    });
  let calls = 0;
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async () => {
      calls++;
      return {
        status: 'completed',
        providerInvoked: true,
        usage: null,
        text: JSON.stringify({ needsContext: true, reason: 'A required supporting implementation is omitted.' }),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /Antigravity ACP review needs supporting context/);
  assert.equal(state.reviewJobs[0].nativeReviewRequired, false);
});
test('Antigravity generic native failure keeps the exact checkpoint but never invents quota wait or retries', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'audit', {
      adapter: 'antigravity',
      models: { standard: { model } },
      trustChecks: true,
      concurrency: 1,
    });
  const calls = [];
  const invokeAgent = async options => {
    calls.push(options);
    await options.onSession(sid);
    return calls.length === 1
      ? {
          status: 'blocked',
          providerInvoked: true,
          sessionId: sid,
          usage: null,
          reason: 'antigravity_native_rpc_error',
          text: '',
        }
      : { status: 'completed', providerInvoked: true, sessionId: sid, usage: null, text: reviewText(options.prompt) };
  };
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(state.status, 'blocked');
  assert.equal(calls.length, 1);
  assert.equal(state.retryAt, undefined);
  const resumed = await loadTask(root);
  await runTask(resumed, { executeCheck: passed, invokeAgent });
  assert.equal(resumed.status, 'verified', resumed.stopReason);
  assert.equal(calls[1].sessionId, sid);
  assert.equal(calls[1].prompt, calls[0].prompt);
});
test('Antigravity repair is a host-applied bounded proposal and never native file-tool execution', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'fix', {
      adapter: 'antigravity',
      models: { standard: { model } },
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 8,
    });
  let reviews = 0,
    proposals = 0;
  const invokeAgent = async options => {
    if (options.purpose === 'edit-proposal') {
      proposals++;
      assert.equal(options.readOnly, true);
      assert.equal(options.effort, undefined);
      const old = await readFile(join(root, 'app.js'), 'utf8'),
        { createHash } = await import('node:crypto');
      return {
        status: 'completed',
        providerInvoked: true,
        usage: null,
        text: JSON.stringify({
          edits: [
            {
              path: 'app.js',
              expectedHash: createHash('sha256').update(old).digest('hex'),
              content: 'export const answer=43;\n',
            },
          ],
          summary: 'Synthetic host-applied proposal',
        }),
      };
    }
    assert.equal(options.purpose, 'inline-review');
    const broken = (await readFile(join(root, 'app.js'), 'utf8')).includes('42');
    reviews++;
    return withVerdicts(
      options.prompt,
      {
        status: 'completed',
        providerInvoked: true,
        usage: null,
        text: reviewText(
          options.prompt,
          broken
            ? [
                {
                  path: 'app.js',
                  line: 1,
                  title: 'Wrong exported answer',
                  severity: 'high',
                  expected: '43',
                  actual: '42',
                  reproduction: ['Inspect the exported answer'],
                  evidence: ['app.js:1 exports 42'],
                },
              ]
            : [],
        ),
      },
      () => broken,
    );
  };
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal(proposals, 1);
  assert.ok(reviews >= 2);
  assert.equal(await readFile(join(root, 'app.js'), 'utf8'), 'export const answer=43;\n');
  assert.equal(state.repairs[0].method, 'proposal');
});

test('Antigravity checks-only gate runs and resumes checks without validating or invoking a dormant reviewer', async t => {
  const policy = gatePolicy('antigravity');
  assert.equal(policy.task.checksOnly, true);
  assert.equal(policy.task.reviewContext, 'tools');
  for (const extra of [
    {},
    {
      maxTokens: 100,
      maxBudgetUsd: 1,
      repairStrategy: 'native',
      models: { standard: { model: 'unused-host-model', effort: 'low' } },
    },
  ]) {
    const root = await fixture(t),
      state = await createTask(root, 'fix', { ...policy.task, ...extra, trustChecks: true });
    await saveTask(state);
    const resumed = await loadTask(root);
    let checks = 0;
    await runTask(resumed, {
      executeCheck: async options => {
        checks++;
        return passed(options);
      },
      invokeAgent: async () => assert.fail('Checks-only must never invoke a reviewer or repair agent'),
    });
    assert.ok(checks > 0);
    assert.equal(resumed.calls, 0);
    assert.equal(resumed.reviews.length, 0);
    assert.equal(resumed.repairs.length, 0);
    assert.equal(resumed.status, 'needs_review');
    assert.equal(await readFile(join(root, 'app.js'), 'utf8'), 'export const answer=42;\n');
    assert.notEqual((await statusReport(resumed)).gate.status, 'Verified');
    resumed.options.checksOnly = false;
    await saveTask(resumed);
    await assert.rejects(loadTask(root));
  }
});

test('Antigravity checks-only preserves declared visual review while running checks without claiming review completion', async t => {
  const root = await fixture(t),
    config = {
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['main'],
        criteria: 'The declared view requires visual inspection.',
      },
    };
  await writeFile(join(root, 'capture.mjs'), 'export {};\n');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify(config));
  await assert.rejects(
    createTask(root, 'audit', { adapter: 'antigravity', models: { standard: { model } }, trustChecks: true }),
    /does not support the declared visualReview criteria/,
  );
  const state = await createTask(root, 'audit', { ...gatePolicy('antigravity').task, trustChecks: true });
  await saveTask(state);
  const resumed = await loadTask(root);
  let checks = 0;
  await runTask(resumed, {
    executeCheck: async options => {
      checks++;
      return passed(options);
    },
    invokeAgent: async () => assert.fail('Checks-only must never invoke source or visual review'),
  });
  const report = await statusReport(resumed);
  assert.ok(checks > 0);
  assert.ok(resumed.evidence.some(e => e.checkId === 'runtime-ui' && e.status === 'passed'));
  assert.equal(resumed.calls, 0);
  assert.equal(resumed.reviews.length, 0);
  assert.equal(resumed.repairs.length, 0);
  assert.equal(resumed.status, 'needs_review');
  assert.notEqual(report.gate.status, 'Verified');
  assert.ok(report.gate.reasons.some(reason => reason.startsWith('Visual review ')));
  assert.deepEqual(JSON.parse(await readFile(join(root, 'chalko.config.json'), 'utf8')), config);
  assert.deepEqual(resumed.manifest.visualReview, state.manifest.visualReview);
  resumed.options = {
    ...resumed.options,
    concurrency: 1,
    checksOnly: false,
    reviewContext: 'inline-small',
    repairStrategy: 'proposal',
    models: { standard: { model } },
    maxBudgetUsd: null,
  };
  await saveTask(resumed);
  const actualReview = await loadTask(root);
  await runTask(actualReview, {
    executeCheck: () => assert.fail('Unsupported visual reviewer must block before checks'),
    invokeAgent: () => assert.fail('Unsupported visual reviewer must never run'),
  });
  assert.equal(actualReview.status, 'blocked');
  assert.match(actualReview.stopReason, /does not support the declared visualReview criteria/);
});

test('checks-only Stop message names an incomplete declared visual review instead of only the passing checks', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'capture.mjs'), 'export {};\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['main'],
        criteria: 'The declared view requires visual inspection.',
      },
    }),
  );
  const state = await createTask(root, 'audit', { ...gatePolicy('antigravity').task, trustChecks: true });
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async () => assert.fail('Checks-only must never invoke source or visual review'),
  });
  const report = await statusReport(state);
  assert.equal(report.gate.status, 'Needs review');
  const visual = report.gate.reasons.find(reason => reason.startsWith('Visual review '));
  assert.ok(visual, 'the real report records the missing visual review');
  const verdict = decideGate({
    report,
    state,
    gate: { rounds: 0, lastRevision: null, sentImprovements: [] },
    policy: { maxRounds: 3, requireTests: false },
  });
  assert.equal(verdict.kind, 'not_actionable');
  const message = allowMessage(verdict.kind, { report, verdict, max: 3, checksOnly: true, why: 'stop allowed', root });
  assert.ok(message.includes(visual), 'the Stop message names the incomplete visual review: ' + message);
  assert.doesNotMatch(message, /required checks pass; source review not run \(checks-only\)/);
});

// A dormant checks-only checkpoint contains shared defaults (two workers and a
// dollar budget). Explicit native opt-in must replace those unsupported defaults
// while keeping the saved token, call, elapsed-time and timeout boundaries.
test('explicit Antigravity gate opt-in converts an existing checks-only task and preserves execution bounds', async t => {
  for (const maxTokens of [null, 100]) {
    const root = await fixture(t),
      implicit = gatePolicy('antigravity', { maxAgentCalls: 3, maxMinutes: 4 }),
      state = await createTask(
        root,
        'audit',
        { ...implicit.task, trustChecks: true, maxTokens, timeoutMs: 7777 },
        { origin: 'gate' },
      );
    assert.equal(state.options.concurrency, 2);
    assert.equal(state.options.maxBudgetUsd, 1);
    await runTask(state, {
      executeCheck: passed,
      invokeAgent: async () => assert.fail('Dormant checks-only task must not review'),
    });
    state.calls = 1;
    state.usage.unknownCalls = 1;
    state.activeMs = 1250;
    await saveTask(state);
    const resumed = await loadTask(root),
      explicit = gatePolicy('antigravity', {
        adapter: 'antigravity',
        model,
        maxAgentCalls: 3,
        maxMinutes: 4,
        trustChecks: true,
      });
    resumed.options = { ...resumed.options, ...explicit.task };
    let calls = 0;
    const deps = {
      executeCheck: passed,
      invokeAgent: async options => {
        calls++;
        assert.equal(options.model, model);
        assert.equal(options.purpose, 'inline-review');
        assert.equal(options.readOnly, true);
        return { status: 'completed', providerInvoked: true, usage: null, text: reviewText(options.prompt) };
      },
    };
    if (maxTokens !== null) {
      await assert.rejects(runTask(resumed, deps), /max-tokens|usage is unknown/i);
      assert.equal(calls, 0);
      assert.equal(resumed.options.maxTokens, 100);
      assert.equal(resumed.calls, 1);
    } else {
      await runTask(resumed, deps);
      assert.equal(resumed.status, 'needs_review', resumed.stopReason);
      assert.match(resumed.stopReason, /Regression-test criterion lacks current gate evidence/);
      assert.equal(calls, 1);
      assert.equal(resumed.reviews.length, 1);
      assert.equal(resumed.reviews[0].status, 'completed');
      assert.equal(resumed.calls, 2);
      assert.equal(resumed.usage.unknownCalls, 2);
      assert.equal(resumed.options.concurrency, 1);
      assert.equal(resumed.options.maxBudgetUsd, null);
    }
    assert.equal(resumed.options.maxAgentCalls, 3);
    assert.equal(resumed.options.maxMinutes, 4);
    assert.equal(resumed.options.timeoutMs, 7777);
    assert.ok(resumed.activeMs >= 1250);
  }
});
