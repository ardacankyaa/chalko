import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArguments } from '../scripts/chalko.mjs';
import { createTask, loadTask, runTask, saveTask } from '../scripts/chalko/harness.mjs';
import { buildAgentCommand } from '../scripts/chalko/agents.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
// `chalko fix --agent codex --model gpt-6-astra --effort medium` must not save only models.standard: a deep-tier source review
// (the scope holds an auth file) would then launch Codex without --model and with model_reasoning_effort="high". An explicit
// model/effort selection must reach every tier and call kind. Synthetic fixtures only; the provider is faked and no model is called.
const hash = s => createHash('sha256').update(s).digest('hex');
async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-explicit-model-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'lib'));
  await writeFile(join(root, 'lib', 'auth.mjs'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'contract', command: [process.execPath, '-e', 'process.exit(0)'] }] }),
  );
  return root;
}
const assigned = o => JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
async function review(o) {
  const files = assigned(o),
    broken = [];
  for (const p of files)
    if (p.endsWith('.mjs') && (await readFile(join(o.root, p), 'utf8')).includes('42')) broken.push(p);
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 2, outputTokens: 1 },
      exitCode: 0,
      text: JSON.stringify({
        findings: broken.map(p => ({
          title: 'Wrong answer in ' + p,
          severity: 'high',
          path: p,
          line: 1,
          expected: '43',
          actual: '42',
          reproduction: ['node -e import'],
          evidence: [p + ':1 exports 42'],
        })),
        reviewedFiles: files,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'fixture',
      }),
    },
    f => broken.includes(f.path),
  );
}
const timeout = {
  status: 'blocked',
  providerInvoked: true,
  reason: 'timeout',
  usage: { inputTokens: 1, outputTokens: 0 },
  text: '',
};
const cliOptions = (root, extra = []) =>
  parseArguments([
    'fix',
    root,
    '--agent',
    'codex',
    '--client-mode',
    'codex-exec',
    '--model',
    'gpt-6-astra',
    '--effort',
    'medium',
    '--trust-checks',
    '--review-strategy',
    'independent',
    '--workers',
    '1',
    '--max-calls',
    '40',
    ...extra,
  ]).options;
function codexArgv(o) {
  return buildAgentCommand({
    adapter: 'codex',
    root: o.root,
    readOnly: o.readOnly,
    purpose: o.purpose,
    model: o.model,
    effort: o.effort,
  });
}
function assertExplicit(calls, label) {
  assert.ok(calls.length > 0, label + ': no calls recorded');
  for (const o of calls) {
    assert.equal(o.model, 'gpt-6-astra', label + ': ' + (o.purpose ?? 'source') + ' call lost the explicit model');
    assert.equal(o.effort, 'medium', label + ': ' + (o.purpose ?? 'source') + ' call lost the explicit effort');
    const argv = codexArgv(o),
      at = argv.indexOf('--model');
    assert.ok(
      at > 0 && argv[at + 1] === 'gpt-6-astra',
      label + ': codex argv lacks --model gpt-6-astra: ' + argv.join(' '),
    );
    assert.ok(
      argv.includes('model_reasoning_effort="medium"'),
      label + ': codex argv lacks model_reasoning_effort="medium"',
    );
    assert.ok(
      !argv.some(a => /model_reasoning_effort="(?!medium")/.test(a)),
      label + ': codex argv carries another effort',
    );
  }
}

test('explicit --model/--effort reach the deep-tier source review, architecture review, native repair and a retry', async t => {
  const root = await project(t);
  const options = cliOptions(root, ['--repair-strategy', 'native']);
  assert.deepEqual(
    options.models,
    { standard: { model: 'gpt-6-astra', effort: 'medium' } },
    'the CLI saves the selection once, as the standard profile',
  );
  const state = await createTask(root, 'fix', options);
  const calls = [];
  let failedFirst = false;
  const agent = async o => {
    calls.push(o);
    if (o.readOnly === false) {
      await writeFile(join(root, 'lib', 'auth.mjs'), 'export const answer=43;\n');
      return {
        status: 'completed',
        providerInvoked: true,
        usage: { inputTokens: 1, outputTokens: 1 },
        exitCode: 0,
        text: 'done',
      };
    }
    // The first source review fails once, so the same job is dispatched again on resume.
    if (!failedFirst && assigned(o).includes('lib/auth.mjs') && !o.reviewObjectives?.includes('architecture')) {
      failedFirst = true;
      return timeout;
    }
    return review(o);
  };
  await runTask(state, { invokeAgent: agent });
  assert.equal(failedFirst, true, 'the first source review was dispatched and failed');
  await runTask(state, { invokeAgent: agent });
  assert.equal(state.status, 'verified', state.stopReason);
  const ledger = state.callLedger;
  const sourceJob = ledger.find(e => e.readOnly && e.files.includes('lib/auth.mjs') && e.status !== 'completed');
  assert.ok(sourceJob, 'the failed first source review is in the ledger');
  assert.equal(sourceJob.route.tier, 'deep', 'an auth file puts the first source review on the deep tier');
  assert.ok(ledger.filter(e => e.job === sourceJob.job).length >= 2, 'the failed review was retried');
  assert.ok(
    ledger.some(e => e.job === 'architecture-security'),
    'an architecture review ran',
  );
  assert.ok(
    ledger.some(e => !e.readOnly && e.stage === 'repair'),
    'a native repair ran',
  );
  for (const e of ledger) {
    assert.equal(e.route.model, 'gpt-6-astra', JSON.stringify(e.route));
    assert.equal(e.route.effort, 'medium', JSON.stringify(e.route));
    assert.equal(e.route.escalatedFrom, undefined, 'an unchanged explicit profile is not reported as an escalation');
  }
  assert.ok(
    !state.events.some(e => e.type === 'route-escalated'),
    'no escalation event when the profile does not change',
  );
  assertExplicit(calls, 'native');
});

test('explicit --model/--effort reach a read-only edit-proposal repair', async t => {
  const root = await project(t);
  const state = await createTask(root, 'fix', cliOptions(root, ['--repair-strategy', 'proposal']));
  const calls = [];
  await runTask(state, {
    invokeAgent: async o => {
      calls.push(o);
      if (o.purpose === 'edit-proposal') {
        const source = await readFile(join(root, 'lib', 'auth.mjs'), 'utf8');
        return {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 1, outputTokens: 1 },
          exitCode: 0,
          text: JSON.stringify({
            edits: [{ path: 'lib/auth.mjs', expectedHash: hash(source), content: source.replace('42', '43') }],
          }),
        };
      }
      return review(o);
    },
  });
  assert.equal(state.status, 'verified', state.stopReason);
  assert.ok(
    calls.some(o => o.purpose === 'edit-proposal'),
    'an edit proposal ran',
  );
  assertExplicit(calls, 'proposal');
});

test('an old checkpoint with only models.standard applies the explicit profile to every tier on resume', async t => {
  const root = await project(t);
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    concurrency: 1,
    maxAgentCalls: 20,
    reviewStrategy: 'independent',
    models: { standard: { model: 'gpt-6-astra', effort: 'medium' } },
  });
  // The task is saved with only models.standard and loaded again before any call.
  await saveTask(state);
  const restored = await loadTask(root);
  assert.deepEqual(
    restored.options.models,
    { standard: { model: 'gpt-6-astra', effort: 'medium' } },
    'the saved checkpoint is not rewritten',
  );
  const calls = [];
  await runTask(restored, {
    invokeAgent: async o => {
      calls.push(o);
      return review(o);
    },
  });
  assert.ok(
    restored.callLedger.some(e => e.route.tier === 'deep'),
    'a deep-tier call ran',
  );
  assertExplicit(calls, 'resume');
});

test('a quota pin saved from the old default deep route is not replayed over an explicit selection', async t => {
  const root = await project(t);
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    concurrency: 1,
    maxAgentCalls: 20,
    reviewStrategy: 'independent',
    models: { standard: { model: 'gpt-6-astra', effort: 'medium' } },
  });
  let first = true;
  await runTask(state, {
    invokeAgent: async o => {
      if (first) {
        first = false;
        return {
          status: 'quota',
          providerInvoked: true,
          reason: 'rate_limit',
          retryAt: new Date(Date.now() + 60000).toISOString(),
          usage: { inputTokens: 1, outputTokens: 0 },
          text: '',
        };
      }
      return review(o);
    },
  });
  assert.equal(state.status, 'waiting_limit');
  const pinned = state.reviewJobs.find(j => j.quotaRoute);
  assert.ok(pinned, 'the quota-interrupted job carries a route pin');
  // Rewrite the pin to what the pre-fix harness saved for the deep tier: no model and the default deep effort.
  pinned.quotaRoute = { ...pinned.quotaRoute, model: undefined, effort: 'high', tier: 'deep' };
  state.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(state);
  const restored = await loadTask(root),
    calls = [];
  await runTask(restored, {
    invokeAgent: async o => {
      calls.push(o);
      return review(o);
    },
  });
  assertExplicit(calls, 'pin');
});

test('without an explicit model or effort the tier defaults are unchanged', async t => {
  const root = await project(t);
  const options = parseArguments([
    'fix',
    root,
    '--agent',
    'codex',
    '--trust-checks',
    '--review-strategy',
    'independent',
    '--repair-strategy',
    'native',
    '--workers',
    '1',
    '--max-calls',
    '40',
  ]).options;
  assert.equal(options.models, undefined);
  const state = await createTask(root, 'fix', options),
    calls = [];
  await runTask(state, {
    invokeAgent: async o => {
      calls.push(o);
      if (o.readOnly === false) {
        await writeFile(join(root, 'lib', 'auth.mjs'), 'export const answer=43;\n');
        return {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 1, outputTokens: 1 },
          exitCode: 0,
          text: 'done',
        };
      }
      return review(o);
    },
  });
  assert.equal(state.status, 'verified', state.stopReason);
  for (const o of calls) {
    assert.equal(o.model, undefined, 'no model is invented');
    const argv = codexArgv(o);
    assert.ok(!argv.includes('--model'), 'Codex keeps its own default model');
  }
  const deep = state.callLedger.filter(e => e.route.tier === 'deep');
  assert.ok(
    deep.length > 0 && deep.every(e => e.route.effort === 'high'),
    'the deep tier keeps its default high effort',
  );
  assert.ok(
    state.callLedger.some(e => !e.readOnly && e.route.tier === 'deep'),
    'the repair runs on the deep tier',
  );
});

// A review whose saved route omits the explicitly selected model must not stay current, or a checkpoint holding it could reach
// Verified on a deep-tier review run by the CLI default model at high effort. These records keep the task's modelsHash and are
// re-sealed with that route: {model: null, effort: 'high', tier: 'deep'}.
const BUGGY_ROUTE = { model: null, effort: 'high', tier: 'deep' };
async function reseal(root, state, record, patch) {
  const { loadEvidenceKey, sealTaskEvidence } = await import('../scripts/chalko/evidence-seal.mjs');
  const { seal, logSeal, ...rest } = record;
  return sealTaskEvidence(await loadEvidenceKey(root), state, patch(rest));
}
async function verifiedExplicitAudit(t, extra = {}) {
  const root = await project(t);
  await writeFile(join(root, 'lib', 'auth.mjs'), 'export const answer=43;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    concurrency: 1,
    maxAgentCalls: 20,
    reviewStrategy: 'independent',
    trustChecks: true,
    models: { standard: { model: 'gpt-6-astra', effort: 'medium' } },
    ...extra,
  });
  await runTask(state, { invokeAgent: review });
  assert.equal(state.status, 'verified', state.stopReason);
  return { root, state };
}
test('a review sealed under the pre-fix deep route is not current: status flags it and resume re-reviews once', async t => {
  const { root, state } = await verifiedExplicitAudit(t);
  assert.ok(
    state.reviews.every(r => r.route?.tier === 'deep'),
    'every scope of this fixture is deep-tier',
  );
  state.reviews = await Promise.all(
    state.reviews.map(r => reseal(root, state, r, x => ({ ...x, route: BUGGY_ROUTE }))),
  );
  // The crash-recovery copy each completed review keeps (job.completedLog) carried the same route; it must not be adopted either.
  const adoptable = state.reviewJobs.filter(j => j.completedLog);
  assert.ok(adoptable.length > 0, 'the fixture keeps adoptable review copies');
  for (const job of adoptable)
    job.completedLog = await reseal(root, state, job.completedLog, x => ({ ...x, route: BUGGY_ROUTE }));
  state.callLedger = state.callLedger.map(e => ({ ...e, route: { ...BUGGY_ROUTE } }));
  await saveTask(state);
  const restored = await loadTask(root);
  const { statusReport } = await import('../scripts/chalko/harness.mjs');
  const before = await statusReport(restored);
  assert.notEqual(
    before.gate.status,
    'Verified',
    'a review by another model/effort than the current routing is not verified evidence',
  );
  assert.ok(
    before.gate.reasons.some(r => /different model\/effort/.test(r)),
    before.gate.reasons.join('; '),
  );
  assert.ok(before.routing.mismatchedCalls.length > 0, 'status flags calls that ran with another route');
  assert.deepEqual(before.routing.mismatchedCalls[0].route, BUGGY_ROUTE);
  const calls = [];
  await runTask(restored, {
    invokeAgent: async o => {
      calls.push(o);
      return review(o);
    },
  });
  assert.equal(restored.status, 'verified', restored.stopReason);
  assert.equal(calls.length, restored.reviewJobs.length, 'each stale review runs again, once');
  assertExplicit(calls, 'rereview');
  const events = restored.events.filter(e => e.type === 'route-mismatch-rereview');
  assert.equal(events.length, restored.reviewJobs.length);
  assert.deepEqual(events[0].detail.route, BUGGY_ROUTE);
  assert.deepEqual(
    { model: events[0].detail.current.model, effort: events[0].detail.current.effort },
    { model: 'gpt-6-astra', effort: 'medium' },
  );
  const again = [];
  await runTask(restored, {
    invokeAgent: async o => {
      again.push(o);
      return review(o);
    },
  });
  assert.equal(again.length, 0, 'no second re-review');
  const after = await statusReport(restored);
  assert.equal(after.gate.status, 'Verified');
});
test('unaffected tasks keep their reviews and report no route mismatch', async t => {
  for (const models of [{ standard: { model: 'gpt-6-astra', effort: 'medium' } }, {}]) {
    const { state } = await verifiedExplicitAudit(t, { models });
    const calls = [];
    await runTask(state, {
      invokeAgent: async o => {
        calls.push(o);
        return review(o);
      },
    });
    assert.equal(calls.length, 0, 'no re-review for ' + JSON.stringify(models));
    const { statusReport } = await import('../scripts/chalko/harness.mjs');
    const report = await statusReport(state);
    assert.equal(report.gate.status, 'Verified');
    assert.deepEqual(report.routing.mismatchedCalls, []);
    assert.ok(!state.events.some(e => e.type === 'route-mismatch-rereview'));
  }
});
test('a review record without a route is accepted only where the old routing equals the current one', async () => {
  const { routeIsCurrent } = await import('../scripts/chalko/execution-options.mjs');
  assert.equal(
    routeIsCurrent({ adapter: 'codex', models: {} }, undefined),
    true,
    'no selection: old and new routing agree',
  );
  assert.equal(
    routeIsCurrent(
      {
        adapter: 'codex',
        models: {
          standard: { model: 'm', effort: 'medium' },
          deep: { model: 'd', effort: 'high' },
          fast: { model: 'f', effort: 'low' },
        },
      },
      undefined,
    ),
    true,
    'every tier set: unchanged',
  );
  assert.equal(
    routeIsCurrent({ adapter: 'codex', models: { standard: { model: 'm', effort: 'medium' } } }, undefined),
    false,
    'standard-only selection: the deep tier changed',
  );
  assert.equal(
    routeIsCurrent({ adapter: 'api', models: { standard: { model: 'm' } } }, undefined),
    true,
    'the API already fell back to the standard model',
  );
  assert.equal(
    routeIsCurrent(
      { adapter: 'codex', models: { standard: { model: 'm', effort: 'medium' } } },
      { model: 'm', effort: 'medium', tier: 'deep' },
    ),
    true,
  );
  assert.equal(
    routeIsCurrent({ adapter: 'codex', models: { standard: { model: 'm', effort: 'medium' } } }, BUGGY_ROUTE),
    false,
  );
  assert.equal(
    routeIsCurrent({ adapter: 'codex', models: {} }, BUGGY_ROUTE),
    true,
    'the deep default is current without a selection',
  );
  // A deliberate reviewer change on resume keeps completed reviews (chalko-provider-switch.test.mjs); only pre-fix routes are stale.
  assert.equal(
    routeIsCurrent(
      { adapter: 'codex', models: { standard: { model: 'm', effort: 'medium' } } },
      { model: 'other', effort: 'low', tier: 'deep' },
    ),
    true,
  );
  assert.equal(
    routeIsCurrent(
      { adapter: 'codex', models: { standard: { model: 'm', effort: 'medium' } } },
      { model: null, effort: 'medium', tier: 'standard' },
    ),
    true,
  );
  assert.equal(
    routeIsCurrent(
      { adapter: 'codex', models: { standard: { model: 'm', effort: 'medium' } } },
      { model: null, effort: 'low', tier: 'fast' },
    ),
    false,
    'the pre-fix fast route is stale too',
  );
  const { routeMatchesCurrent } = await import('../scripts/chalko/execution-options.mjs');
  assert.equal(
    routeMatchesCurrent(
      { adapter: 'codex', models: { standard: { model: 'm', effort: 'medium' } } },
      { model: 'other', effort: 'low', tier: 'deep' },
    ),
    false,
    'status still flags it as another route',
  );
});
test('a delta base from before route binding is not reused under a standard-only explicit selection', async t => {
  for (const [models, expected] of [
    [{ standard: { model: 'gpt-6-astra', effort: 'medium' } }, 'route-mismatch-rereview'],
    [{}, undefined],
  ]) {
    const root = await project(t);
    await writeFile(join(root, 'lib', 'auth.mjs'), 'export const answer=43;\n');
    for (let i = 0; i < 4; i++)
      await writeFile(join(root, 'lib', 'm' + i + '.mjs'), 'export const m' + i + '=' + i + ';\n');
    const state = await createTask(root, 'audit', {
      adapter: 'codex',
      concurrency: 1,
      maxAgentCalls: 20,
      reviewStrategy: 'combined-inline',
      reviewContext: 'inline-small',
      trustChecks: true,
      models,
    });
    await runTask(state, { invokeAgent: review });
    assert.equal(state.status, 'verified', state.stopReason);
    assert.ok(state.reviewDeltaBase);
    // A base sealed before this change carries no route.
    state.reviewDeltaBase = await reseal(root, state, state.reviewDeltaBase, ({ route, ...x }) => x);
    await writeFile(join(root, 'lib', 'm1.mjs'), 'export const m1=11;\n');
    state.status = 'pending';
    await runTask(state, { invokeAgent: review });
    const record = state.reviews.at(-1);
    if (expected) {
      assert.equal(record.transport.deltaFallback, expected);
      assert.notEqual(record.transport.mode, 'delta');
    }
    // prepareDelta built a delta (no fallback reason); the transport may still pick the full body when it is no larger.
    else assert.equal(record.transport.deltaFallback, undefined, 'an unaffected legacy base is still usable');
    assert.equal(state.status, 'verified', state.stopReason);
  }
});
test('preflight warns when the explicit effort also lowers the deep and retry tier', async t => {
  const root = await project(t);
  const { projectReadiness } = await import('../scripts/chalko/hooks.mjs');
  const low = await projectReadiness(root, {
    options: { adapter: 'codex', models: { standard: { model: 'gpt-6-astra', effort: 'medium' } } },
    harness: 'codex',
  });
  assert.ok(
    low.warnings.some(w => w.includes('deep/retry tier runs at medium; add --deep-effort high to escalate')),
    low.warnings.join('\n'),
  );
  for (const models of [
    { standard: { effort: 'medium' }, deep: { effort: 'high' } },
    { standard: { effort: 'high' } },
    { standard: { model: 'gpt-6-astra' } },
    {},
  ]) {
    const r = await projectReadiness(root, { options: { adapter: 'codex', models }, harness: 'codex' });
    assert.ok(!r.warnings.some(w => w.includes('deep/retry tier runs at')), JSON.stringify(models));
  }
  const gate = await projectReadiness(root, {
    options: { adapter: 'codex', effort: 'low' },
    harness: 'codex',
    entry: 'gate',
  });
  assert.ok(
    gate.warnings.some(w => w.includes('deep/retry tier runs at low')),
    gate.warnings.join('\n'),
  );
});

test('tier routing precedence: a tier setting, then the explicit --model/--effort, then the tier default', async () => {
  const { tierProfile, routingPreview } = await import('../scripts/chalko/execution-options.mjs');
  const codex = models => ({ adapter: 'codex', models });
  for (const tier of ['fast', 'standard', 'deep'])
    assert.deepEqual(tierProfile(codex({ standard: { model: 'gpt-6-astra', effort: 'medium' } }), tier), {
      model: 'gpt-6-astra',
      effort: 'medium',
      tier,
    });
  assert.deepEqual(
    ['fast', 'standard', 'deep'].map(t => tierProfile(codex({}), t).effort),
    ['low', 'medium', 'high'],
    'no selection keeps the defaults',
  );
  assert.equal(tierProfile(codex({}), 'deep').model, undefined, 'no selection passes no model');
  assert.deepEqual(
    ['fast', 'standard', 'deep'].map(t => tierProfile(codex({ standard: { model: 'm' } }), t).effort),
    ['low', 'medium', 'high'],
    'a model alone leaves the default efforts',
  );
  assert.deepEqual(
    ['fast', 'standard', 'deep'].map(t => tierProfile(codex({ standard: { effort: 'xhigh' } }), t)),
    ['fast', 'standard', 'deep'].map(tier => ({ model: undefined, effort: 'xhigh', tier })),
    'an effort alone reaches every tier',
  );
  const mixed = codex({ standard: { model: 'a', effort: 'medium' }, deep: { model: 'b' }, fast: { effort: 'low' } });
  assert.deepEqual(tierProfile(mixed, 'deep'), { model: 'b', effort: 'medium', tier: 'deep' });
  assert.deepEqual(tierProfile(mixed, 'fast'), { model: 'a', effort: 'low', tier: 'fast' });
  assert.deepEqual(routingPreview(mixed).deep, {
    model: 'b',
    effort: 'medium',
    modelSource: 'tier',
    effortSource: 'explicit',
  });
  assert.deepEqual(routingPreview(codex({})).deep, {
    model: null,
    effort: 'high',
    modelSource: 'provider-default',
    effortSource: 'default',
  });
  // The gate copies --model/--effort into every tier; equal copies are still the explicit selection.
  const gate = codex({
    standard: { model: 'a', effort: 'low' },
    deep: { model: 'a', effort: 'low' },
    fast: { model: 'a', effort: 'low' },
  });
  assert.deepEqual(routingPreview(gate).deep, {
    model: 'a',
    effort: 'low',
    modelSource: 'explicit',
    effortSource: 'explicit',
  });
  assert.deepEqual(
    tierProfile({ adapter: 'api', models: { standard: { model: 'm' } } }, 'deep'),
    { model: 'm', effort: undefined, tier: 'deep' },
    'API keeps no effort default',
  );
  assert.deepEqual(
    tierProfile({ adapter: 'opencode', models: { standard: { model: 'opencode/x' } } }, 'deep'),
    { model: 'opencode/x', tier: 'deep' },
    'OpenCode takes no effort',
  );
});

test('an explicit --deep-effort still changes a retry and is recorded as an escalation', async t => {
  const root = await project(t);
  // No auth file here, so the first review of app/main.mjs is on the standard tier.
  await rm(join(root, 'lib'), { recursive: true, force: true });
  await mkdir(join(root, 'app'));
  await writeFile(join(root, 'app', 'main.mjs'), 'export const main=1;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    concurrency: 1,
    maxAgentCalls: 20,
    reviewStrategy: 'independent',
    models: { standard: { model: 'gpt-6-astra', effort: 'medium' }, deep: { effort: 'high' } },
  });
  let failed = false;
  const agent = async o => {
    if (!failed && assigned(o).includes('app/main.mjs')) {
      failed = true;
      return timeout;
    }
    return review(o);
  };
  await runTask(state, { invokeAgent: agent });
  await runTask(state, { invokeAgent: agent });
  const runs = state.callLedger.filter(e => e.files.includes('app/main.mjs'));
  assert.ok(runs.length >= 2, 'the standard-tier job was retried');
  assert.deepEqual(
    { tier: runs[0].route.tier, model: runs[0].route.model, effort: runs[0].route.effort },
    { tier: 'standard', model: 'gpt-6-astra', effort: 'medium' },
  );
  const retry = runs.at(-1);
  assert.deepEqual(
    { tier: retry.route.tier, model: retry.route.model, effort: retry.route.effort, from: retry.route.escalatedFrom },
    { tier: 'deep', model: 'gpt-6-astra', effort: 'high', from: 'standard' },
  );
});

test('preflight and status show the effective model and effort per tier', async t => {
  const root = await project(t);
  const { projectReadiness } = await import('../scripts/chalko/hooks.mjs');
  const { statusReport } = await import('../scripts/chalko/harness.mjs');
  const parsed = parseArguments([
    'preflight',
    root,
    '--agent',
    'codex',
    '--client-mode',
    'codex-exec',
    '--model',
    'gpt-6-astra',
    '--effort',
    'medium',
  ]);
  assert.deepEqual(parsed.options.models, { standard: { model: 'gpt-6-astra', effort: 'medium' } });
  assert.throws(() => parseArguments(['preflight', root, '--effort', 'ultra']), /Effort/);
  const expected = { model: 'gpt-6-astra', effort: 'medium', modelSource: 'explicit', effortSource: 'explicit' };
  const cli = await projectReadiness(root, { options: parsed.options, harness: 'codex', clientMode: 'codex-exec' });
  for (const tier of ['fast', 'standard', 'deep']) assert.deepEqual(cli.routing[tier], expected, 'cli ' + tier);
  const gate = await projectReadiness(root, {
    options: { adapter: 'codex', model: 'gpt-6-astra', effort: 'medium' },
    harness: 'codex',
    entry: 'gate',
  });
  for (const tier of ['fast', 'standard', 'deep']) assert.deepEqual(gate.routing[tier], expected, 'gate ' + tier);
  const none = await projectReadiness(root, { options: { adapter: 'codex' }, harness: 'codex' });
  assert.deepEqual(none.routing.deep, {
    model: null,
    effort: 'high',
    modelSource: 'provider-default',
    effortSource: 'default',
  });
  const state = await createTask(root, 'audit', cliOptions(root));
  const report = await statusReport(state);
  for (const tier of ['fast', 'standard', 'deep']) assert.deepEqual(report.routing[tier], expected, 'status ' + tier);
});
