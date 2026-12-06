import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createMatchedPair, applyReferenceRepair, SOURCES } from '../qa/bench/fixture.mjs';
import { evaluateArm } from '../qa/bench/score.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';
import { runMatchedArm, compareMatchedPair, MODEL_PROFILES, saveArmReport } from '../qa/bench/experiment.mjs';
async function pairFixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-matched-test-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  return createMatchedPair(base);
}
const provider = (input = 100, output = 10) => ({
  status: 'completed',
  usage: { input_tokens: input, cached_input_tokens: 80, output_tokens: output },
  exitCode: 0,
});
const repaired = async (c, input = 100) => {
  await applyReferenceRepair(c.root);
  return { status: 'completed', gate: { status: 'Verified' }, providerResults: [provider(input)] };
};
test('matched seed reproduces three cross-file defect families despite passing public smoke checks', async t => {
  const pair = await pairFixture(t);
  assert.equal(pair.arms.baseline.initialRevision, pair.arms.harness.initialRevision);
  for (const initial of Object.values(pair.initialEvidence)) {
    assert.equal(initial.publicChecks.passed, true);
    assert.equal(initial.publicChecksInsufficient, true);
    assert.equal(initial.oracle.cases.length, 16);
    assert.equal(initial.resolvedDefects, 0);
    assert.deepEqual(initial.regressionFailures, []);
  }
  await applyReferenceRepair(pair.arms.baseline.root);
  const scored = await evaluateArm(pair.arms.baseline);
  assert.equal(scored.qualityPassed, true);
  assert.equal(scored.resolvedDefects, 3);
});
test('independent scorer detects a single fixed family without conflating other defects', async t => {
  const pair = await pairFixture(t),
    arm = pair.arms.baseline;
  await writeFile(
    join(arm.root, 'src/inventory.mjs'),
    SOURCES['src/inventory.mjs'].replace('r.expiresAt>=now', 'r.expiresAt>now'),
  );
  const scored = await evaluateArm(arm);
  assert.equal(scored.resolvedDefects, 1);
  assert.equal(scored.defectGroups.find(g => g.id === 'reservation-expiry').passed, true);
  assert.equal(scored.qualityPassed, false);
});
test('passing acceptance cases cannot hide removed or weakened public checks', async t => {
  const pair = await pairFixture(t),
    arm = pair.arms.baseline;
  await applyReferenceRepair(arm.root);
  await writeFile(join(arm.root, 'checks/public.mjs'), 'process.exit(0);\n');
  const scored = await evaluateArm(arm);
  assert.equal(scored.publicChecks.passed, true);
  assert.equal(
    scored.oracle.cases.every(c => c.passed),
    true,
  );
  assert.equal(scored.qualityPassed, false);
  assert.ok(scored.changedCriteria.includes('checks/public.mjs'));
});
test('deny-all authorization is a detected regression even when seeded access leaks disappear', async t => {
  const pair = await pairFixture(t),
    arm = pair.arms.baseline;
  await applyReferenceRepair(arm.root);
  await writeFile(join(arm.root, 'src/invoices.mjs'), 'export function readInvoice(){return null;}\n');
  const scored = await evaluateArm(arm);
  assert.equal(scored.qualityPassed, false);
  assert.ok(scored.regressionFailures.includes('same-tenant-owner'));
  assert.ok(scored.regressionFailures.includes('same-tenant-admin'));
  assert.equal(scored.defectGroups.find(g => g.id === 'invoice-tenant').passed, false);
  assert.equal(scored.resolvedDefects, 2);
});
test('matched task comparison honestly reports a cheaper successful native baseline', async t => {
  const pair = await pairFixture(t),
    profile = MODEL_PROFILES.astra;
  const baseline = await runMatchedArm(pair, 'baseline', { profile, execute: c => repaired(c, 100) });
  const harness = await runMatchedArm(pair, 'harness', { profile, execute: c => repaired(c, 200) });
  const compared = compareMatchedPair(pair, baseline, harness);
  assert.equal(compared.qualityOutcome, 'both_pass');
  assert.equal(compared.tokenWinner, 'baseline');
  assert.equal(compared.baseline.processedTokens, 110);
  assert.equal(compared.harness.processedTokens, 210);
  assert.ok(compared.processedTokenReduction < 0);
  assert.equal(baseline.effectiveModelAttestation, null);
  assert.ok(baseline.elapsedMs >= baseline.executionElapsedMs);
});
test('different requested models or efforts cannot be reported as a matched treatment effect', async t => {
  const pair = await pairFixture(t);
  const baseline = await runMatchedArm(pair, 'baseline', { profile: MODEL_PROFILES.astra, execute: repaired });
  const harness = await runMatchedArm(pair, 'harness', {
    profile: { ...MODEL_PROFILES.astra, effort: 'high' },
    execute: repaired,
  });
  assert.throws(() => compareMatchedPair(pair, baseline, harness), /unmatched/i);
});
test('an inexpensive failed arm stays visible but cannot win a quality-matched efficiency comparison', async t => {
  const pair = await pairFixture(t),
    profile = MODEL_PROFILES.astra;
  const baseline = await runMatchedArm(pair, 'baseline', {
    profile,
    execute: async () => ({ status: 'completed', providerResults: [provider(80, 1)] }),
  });
  const harness = await runMatchedArm(pair, 'harness', { profile, execute: repaired });
  const compared = compareMatchedPair(pair, baseline, harness);
  assert.equal(compared.qualityOutcome, 'harness_only');
  assert.equal(compared.baseline.processedTokens, 81);
  assert.equal(compared.tokenWinner, null);
  assert.equal(compared.processedTokenReduction, null);
});
test('missing telemetry and an agent completion claim never become zero tokens or proof of quality', async t => {
  const pair = await pairFixture(t);
  const run = await runMatchedArm(pair, 'baseline', {
    profile: MODEL_PROFILES.astra,
    execute: async () => ({
      status: 'completed',
      providerResults: [{ status: 'completed', text: 'All defects fixed', usage: null }],
    }),
  });
  assert.equal(run.usage.complete, false);
  assert.equal(run.usage.processedTokens, null);
  assert.equal(run.quality.qualityPassed, false);
});
test('source mutation during independent validation invalidates a nominally passing oracle result', async t => {
  const pair = await pairFixture(t),
    arm = pair.arms.baseline;
  await applyReferenceRepair(arm.root);
  let calls = 0;
  const result = await evaluateArm(arm, {
    executeCommand: async options => {
      const r = await runCommand(options);
      if (++calls === 2)
        await writeFile(join(arm.root, 'src/pricing.mjs'), SOURCES['src/pricing.mjs'] + '// external mutation\n');
      return r;
    },
  });
  assert.equal(
    result.oracle.cases.every(c => c.passed),
    true,
  );
  assert.equal(result.sourceStableDuringEvaluation, false);
  assert.equal(result.qualityPassed, false);
});

test('completed passing outputs with missing provider usage are explicitly ineligible as a completed cost pair', async t => {
  const pair = await pairFixture(t),
    profile = MODEL_PROFILES.astra;
  const b = await runMatchedArm(pair, 'baseline', {
    profile,
    execute: async c => {
      await applyReferenceRepair(c.root);
      return { status: 'completed', providerResults: [{ status: 'completed', usage: null }] };
    },
  });
  const h = await runMatchedArm(pair, 'harness', { profile, execute: repaired });
  const result = compareMatchedPair(pair, b, h);
  assert.equal(result.qualityOutcome, 'both_pass');
  assert.deepEqual(result.workflowCompleted, { baseline: true, harness: true });
  assert.equal(result.accountingComplete, false);
  assert.equal(result.eligibleCompletedPair, false);
  assert.ok(result.eligibilityReasons.includes('Incomplete provider or reviewer accounting'));
  assert.equal(result.tokenWinner, null);
});

test('a known preflight rejection does not become an unknown charged model call', async t => {
  const pair = await pairFixture(t);
  const r = await runMatchedArm(pair, 'baseline', {
    profile: MODEL_PROFILES.astra,
    execute: async () => ({
      reportedStatus: 'blocked',
      agentCalls: 0,
      providerResults: [{ status: 'blocked', providerInvoked: false, usage: null, reason: 'isolation_unavailable' }],
    }),
  });
  assert.equal(r.agentCalls, 0);
  assert.equal(r.usage.complete, true);
  assert.equal(r.usage.processedTokens, 0);
  assert.equal(r.usage.unknownCalls, 0);
});
