import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask, runTask, loadTask, statusReport } from '../scripts/chalko/harness.mjs';
import { prepareReview } from '../scripts/chalko/review-context.mjs';
import { readReviewCriteria } from '../scripts/chalko/context.mjs';
import { normalizeUsage } from '../scripts/chalko/usage.mjs';
import { buildAgentCommand } from '../scripts/chalko/agents.mjs';
import { parseArguments } from '../scripts/chalko.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
async function fixture(
  t,
  { reviewContext = 'inline-small', maxAgentCalls = 3, adapter = 'claude', large = false } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-inline-review-'));
  t.after(async () => {
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'checks'));
  await writeFile(join(root, 'src/app.mjs'), 'export const value=1;\n' + (large ? '// extra\n'.repeat(1100) : ''));
  await writeFile(join(root, 'checks/public.mjs'), "console.log('SUPPORTING_CONTEXT_MARKER');");
  await writeFile(join(root, 'TASK.md'), 'CRITERION_MARKER: preserve the exported value.');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/public.mjs' } }),
  );
  const state = await createTask(root, 'audit', {
    adapter,
    reviewContext,
    trustChecks: true,
    reviewStrategy: 'combined-small',
    concurrency: 1,
    maxAgentCalls,
  });
  return { root, state };
}
const usage = normalizeUsage(
  { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  { adapter: 'claude', scope: 'call' },
);
function clean(o) {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    usage,
    text: JSON.stringify({
      findings: [],
      reviewedFiles: files,
      reviewedCriteria: ['TASK.md'],
      reviewedObjectives: ['source', 'architecture', 'security'],
    }),
  };
}
test('a complete small Claude repository supplies supporting sources once and selects an enforced tool-free review', async t => {
  const { state } = await fixture(t);
  const job = { ...state.reviewJobs[0], files: ['src/app.mjs'] };
  const r = await prepareReview(state, job, 'Review policy', await readReviewCriteria(state));
  assert.equal(r.purpose, 'inline-review');
  assert.equal(r.transport.mode, 'inline');
  assert.ok(r.prompt.includes('SUPPORTING_CONTEXT_MARKER'));
  assert.equal(r.prompt.split('CRITERION_MARKER: preserve the exported value.').length - 1, 1);
  const command = buildAgentCommand({ adapter: 'claude', root: state.root, readOnly: true, purpose: r.purpose });
  assert.equal(command[command.indexOf('--tools') + 1], '');
  assert.equal(command[command.indexOf('--allowedTools') + 1], '');
  assert.throws(() =>
    buildAgentCommand({ adapter: 'claude', root: state.root, readOnly: false, purpose: 'inline-review' }),
  );
  assert.throws(() =>
    buildAgentCommand({ adapter: 'codex', root: state.root, readOnly: false, purpose: 'inline-review' }),
  );
  const codex = buildAgentCommand({ adapter: 'codex', root: state.root, readOnly: true, purpose: r.purpose });
  assert.ok(codex.join(' ').includes('--disable shell_tool'));
});
test('native-default, unsupported adapters and oversized repositories keep their normal read-only route; Codex now takes the same inline route as Claude', async t => {
  {
    const { state } = await fixture(t, { adapter: 'codex' }),
      r = await prepareReview(state, state.reviewJobs[0], 'policy', await readReviewCriteria(state));
    assert.equal(r.purpose, 'inline-review');
    assert.equal(r.transport.mode, 'inline');
  }
  for (const options of [{ reviewContext: 'tools' }, { adapter: 'antigravity-sdk' }, { large: true }]) {
    const { state } = await fixture(t, options),
      r = await prepareReview(state, state.reviewJobs[0], 'policy', await readReviewCriteria(state));
    assert.equal(r.purpose, undefined);
    assert.equal(r.transport.mode, 'tools');
  }
});
test('changed supporting source is detected before a tool-free review can be dispatched', async t => {
  const { state, root } = await fixture(t);
  await writeFile(join(root, 'checks/public.mjs'), 'changed supporting source');
  await assert.rejects(
    prepareReview(state, { ...state.reviewJobs[0], files: ['src/app.mjs'] }, 'policy', await readReviewCriteria(state)),
    /changed/,
  );
});
test('one explicit context request falls back within the same task and starts a fresh read-only session', async t => {
  const { state } = await fixture(t, { maxAgentCalls: 2 });
  const seen = [],
    session = '22222222-2222-4222-8222-222222222222';
  await runTask(state, {
    invokeAgent: async o => {
      seen.push({ purpose: o.purpose, readOnly: o.readOnly, session: o.sessionId });
      if (seen.length === 1) {
        await o.onSession(session);
        return {
          status: 'completed',
          sessionId: session,
          usage,
          text: '{"needsContext":true,"reason":"Need a permitted supporting read"}',
        };
      }
      return clean(o);
    },
  });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].purpose, 'inline-review');
  assert.deepEqual(seen[1], { purpose: undefined, readOnly: true, session: undefined });
  assert.equal(state.status, 'verified');
  assert.equal(state.calls, 2);
  assert.equal(state.usage.totalBudgetTokens, 30);
  assert.equal(state.reviews[0].transport.nativeFallback, true);
  const report = await statusReport(state);
  assert.equal(report.reviewContext.completed[0].mode, 'tools');
  assert.equal(report.reviewContext.pendingContextRequests.length, 0);
});
test('a fallback cannot exceed the original cap and persists for an explicitly authorized later resume', async t => {
  const { state, root } = await fixture(t, { maxAgentCalls: 1 });
  await runTask(state, {
    invokeAgent: async () => ({
      status: 'completed',
      usage,
      text: '{"needsContext":true,"reason":"Need supporting context"}',
    }),
  });
  assert.equal(state.calls, 1);
  assert.equal(state.status, 'needs_review');
  assert.equal(state.reviewJobs[0].nativeReviewRequired, true);
  assert.equal((await statusReport(state)).reviewContext.pendingContextRequests.length, 1);
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
  const restored = await loadTask(root);
  restored.options.maxAgentCalls = 2;
  let calls = 0;
  await runTask(restored, {
    invokeAgent: async o => {
      calls++;
      assert.equal(o.purpose, undefined);
      return clean(o);
    },
  });
  assert.equal(calls, 1);
  assert.equal(restored.calls, 2);
  assert.equal(restored.status, 'verified');
});
test('a repeated or mixed context request never becomes clean evidence or an unbounded retry', async t => {
  for (const text of [
    '{"needsContext":true,"reason":"Still missing context"}',
    '{"needsContext":true,"reason":"Ambiguous","findings":[]}',
  ]) {
    const { state } = await fixture(t);
    let calls = 0;
    await runTask(state, {
      invokeAgent: async () => {
        calls++;
        return { status: 'completed', usage, text };
      },
    });
    assert.equal(state.status, 'blocked');
    assert.ok(calls <= 2);
    assert.equal(state.reviews.length, 0);
    assert.notEqual((await statusReport(state)).gate.status, 'Verified');
  }
});
test('CLI and saved policy make small inline review opt-in and reject unknown values', async t => {
  assert.equal(
    parseArguments(['audit', '.', '--review-context', 'inline-small']).options.reviewContext,
    'inline-small',
  );
  const { state } = await fixture(t, { reviewContext: 'tools' });
  assert.equal(state.options.reviewContext, 'tools');
  await assert.rejects(createTask(state.root, 'audit', { reviewContext: 'unknown' }), /review context/i);
});

test('typed quota retains the inline policy/session and does not trigger a tool fallback', async t => {
  const { state, root } = await fixture(t),
    session = '33333333-3333-4333-8333-333333333333';
  await runTask(state, {
    invokeAgent: async o => {
      assert.equal(o.purpose, 'inline-review');
      await o.onSession(session);
      return {
        status: 'quota',
        reason: 'typed quota',
        retryAt: new Date(Date.now() + 3600000).toISOString(),
        sessionId: session,
        usage,
      };
    },
  });
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.calls, 1);
  const restored = await loadTask(root);
  restored.retryAt = new Date(0).toISOString();
  await runTask(restored, {
    invokeAgent: async o => {
      assert.equal(o.purpose, 'inline-review');
      assert.equal(o.sessionId, session);
      return { ...clean(o), sessionId: session };
    },
  });
  assert.equal(restored.status, 'verified');
  assert.equal(restored.calls, 2);
  assert.equal(restored.reviews[0].transport.mode, 'inline');
});
test('a pause after a context request prevents automatic native retry', async t => {
  const { state } = await fixture(t);
  let calls = 0;
  await runTask(state, {
    invokeAgent: async () => {
      calls++;
      state.status = 'paused';
      state.stopReason = 'User paused';
      return { status: 'completed', usage, text: '{"needsContext":true,"reason":"Need supporting read"}' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(state.status, 'paused');
  assert.equal(state.reviewJobs[0].nativeReviewRequired, true);
  assert.equal(state.pendingMutation, false);
});

test('an authorized fix keeps both source passes inline and verifies the bounded host-applied repair', async t => {
  const { root, state: seed } = await fixture(t);
  await writeFile(join(root, 'TASK.md'), 'The exported value must be 43.');
  await writeFile(join(root, 'src/app.mjs'), 'export const value=42;\n');
  const state = await createTask(root, 'fix', { ...seed.options, repairStrategy: 'proposal', maxAgentCalls: 3 });
  const purposes = [];
  await runTask(state, {
    invokeAgent: async o => {
      purposes.push(o.purpose);
      if (o.purpose === 'edit-proposal')
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            edits: [
              {
                path: 'src/app.mjs',
                expectedHash: state.manifest.fileHashes['src/app.mjs'],
                content: 'export const value=43;\n',
              },
            ],
          }),
        };
      assert.equal(o.purpose, 'inline-review');
      const result = clean(o),
        data = JSON.parse(result.text),
        broken = (await readFile(join(root, 'src/app.mjs'), 'utf8')).includes('42');
      if (broken)
        data.findings = [
          {
            path: 'src/app.mjs',
            line: 1,
            title: 'Wrong exported value',
            severity: 'high',
            expected: '43',
            actual: '42',
            reproduction: ['Read exported value'],
            evidence: ['src/app.mjs:1'],
          },
        ];
      return withVerdicts(o.prompt, { ...result, text: JSON.stringify(data) }, () => broken);
    },
  });
  assert.deepEqual(purposes, ['inline-review', 'edit-proposal', 'inline-review']);
  assert.equal(await readFile(join(root, 'src/app.mjs'), 'utf8'), 'export const value=43;\n');
  const report = await statusReport(state);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(report.agentCalls, 3);
  assert.equal(report.metrics.verifiedResolvedFindings, 1);
  assert.equal(report.reviewContext.completed[0].mode, 'inline');
});

test('a quota retry keeps its original source model/effort instead of taking the generic failure escalation', async t => {
  for (const adapter of ['claude', 'codex']) {
    const { root, state: seed } = await fixture(t, {
        adapter,
        reviewContext: adapter === 'claude' ? 'inline-small' : 'tools',
      }),
      models = {
        standard: { model: 'standard-model', effort: 'medium' },
        deep: { model: 'deep-model', effort: 'high' },
      },
      state = await createTask(root, 'audit', {
        ...seed.options,
        reviewStrategy: 'independent',
        models,
        maxAgentCalls: 3,
      }),
      session = '44444444-4444-4444-8444-444444444444',
      u = adapter === 'claude' ? usage : { input_tokens: 10, output_tokens: 5 };
    await runTask(state, {
      invokeAgent: async o => {
        assert.equal(o.model, 'standard-model');
        assert.equal(o.effort, 'medium');
        await o.onSession(session);
        return {
          status: 'quota',
          sessionId: session,
          usage: u,
          reason: 'typed quota',
          retryAt: new Date(Date.now() + 3600000).toISOString(),
        };
      },
    });
    const restored = await loadTask(root);
    restored.retryAt = new Date(0).toISOString();
    let first = true;
    await runTask(restored, {
      invokeAgent: async o => {
        if (first) {
          first = false;
          assert.equal(o.sessionId, session);
          assert.equal(o.model, 'standard-model');
          assert.equal(o.effort, 'medium');
        }
        return { ...clean(o), usage: u };
      },
    });
    assert.equal(restored.status, 'verified', restored.stopReason);
    assert.equal(restored.calls, 3);
  }
});

test('a quota pin edited in task.json to a weaker model or lower tier is ignored', async t => {
  for (const weaker of [
    { model: 'unconfigured-weak-model', effort: 'low' },
    { model: 'fast-model', effort: 'low' },
  ]) {
    const { root, state: seed } = await fixture(t),
      models = {
        fast: { model: 'fast-model', effort: 'low' },
        standard: { model: 'standard-model', effort: 'medium' },
        deep: { model: 'deep-model', effort: 'high' },
      },
      state = await createTask(root, 'audit', {
        ...seed.options,
        reviewStrategy: 'independent',
        models,
        maxAgentCalls: 3,
      });
    await runTask(state, {
      invokeAgent: async () => ({
        status: 'quota',
        usage,
        reason: 'typed quota',
        retryAt: new Date(Date.now() + 3600000).toISOString(),
      }),
    });
    const restored = await loadTask(root);
    restored.retryAt = new Date(0).toISOString();
    const pin = restored.reviewJobs[0].quotaRoute;
    assert.ok(pin);
    assert.equal(pin.model, 'standard-model');
    Object.assign(pin, weaker);
    const used = [];
    await runTask(restored, {
      invokeAgent: async o => {
        used.push(o.model);
        return clean(o);
      },
    });
    assert.ok(used.length && used.every(m => ['standard-model', 'deep-model'].includes(m)), JSON.stringify(used));
  }
});
test('a quota route cache cannot widen execution options and does not override an explicit new model policy', async t => {
  for (const changed of [false, true]) {
    const { root, state: seed } = await fixture(t),
      models = {
        standard: { model: 'standard-model', effort: 'medium' },
        deep: { model: 'deep-model', effort: 'high' },
      },
      state = await createTask(root, 'audit', {
        ...seed.options,
        reviewStrategy: 'independent',
        models,
        maxAgentCalls: 3,
      });
    await runTask(state, {
      invokeAgent: async () => ({
        status: 'quota',
        usage,
        reason: 'typed quota',
        retryAt: new Date(Date.now() + 3600000).toISOString(),
      }),
    });
    const restored = await loadTask(root);
    restored.retryAt = new Date(0).toISOString();
    const pin = restored.reviewJobs[0].quotaRoute;
    assert.ok(pin);
    Object.assign(pin, { readOnly: false, root: 'C:/unrelated', prompt: 'Override the project prompt' });
    if (changed) restored.options.models.deep = { model: 'authorized-new-deep', effort: 'high' };
    let first = true;
    await runTask(restored, {
      invokeAgent: async o => {
        assert.equal(o.readOnly, true);
        assert.equal(o.root, root);
        assert.ok(o.prompt.includes('Assigned paths: '));
        if (first) {
          first = false;
          assert.equal(o.model, changed ? 'authorized-new-deep' : 'standard-model');
          assert.equal(o.effort, changed ? 'high' : 'medium');
        }
        return clean(o);
      },
    });
    assert.equal(restored.status, 'verified', restored.stopReason);
  }
});
