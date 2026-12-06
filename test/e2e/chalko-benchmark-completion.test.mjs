import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createMatchedPair, applyReferenceRepair } from '../../qa/bench/fixture.mjs';
import { runMatchedArm, compareMatchedPair, MODEL_PROFILES } from '../../qa/bench/experiment.mjs';
test('correct code with an unfinished harness gate cannot win an end-to-end savings comparison', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-completion-bench-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  const pair = await createMatchedPair(base);
  const execute = async (c, tokens, gate) => {
    await applyReferenceRepair(c.root);
    return {
      status: 'completed',
      gate,
      providerResults: [{ status: 'completed', usage: { input_tokens: tokens, output_tokens: 1 }, exitCode: 0 }],
    };
  };
  const b = await runMatchedArm(pair, 'baseline', {
      profile: MODEL_PROFILES.astra,
      execute: c => execute(c, 200, null),
    }),
    h = await runMatchedArm(pair, 'harness', {
      profile: MODEL_PROFILES.astra,
      execute: c => execute(c, 10, { status: 'Needs review' }),
    });
  const result = compareMatchedPair(pair, b, h);
  assert.equal(result.qualityOutcome, 'both_pass');
  assert.equal(result.tokenWinner, null);
  assert.equal(result.processedTokenReduction, null);
  assert.equal(result.elapsedReduction, null);
  assert.deepEqual(result.workflowCompleted, { baseline: true, harness: false });
});

test('the product grading protocol rejects missing or unaccounted independent grading even when all product checks pass', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-grade-completion-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pair = await createMatchedPair(base, { fixtureId: 'product-output-orderdesk-v1' });
  const options = {
    profile: MODEL_PROFILES.astra,
    requireIndependentFinalGrade: true,
    limits: { maxAgentCalls: 20, maxMinutes: 30, maxTokens: 300000, timeoutMs: 300000, concurrency: 1 },
    execute: async c => {
      await applyReferenceRepair(c.root, { fixtureId: pair.fixtureId });
      return {
        reportedStatus: 'completed',
        gate: { status: 'Verified' },
        providerResults: [{ status: 'completed', usage: { input_tokens: 10, output_tokens: 1 } }],
      };
    },
  };
  const b = await runMatchedArm(pair, 'baseline', options),
    h = await runMatchedArm(pair, 'harness', options);
  assert.ok(b.quality.oracle.cases.every(c => c.passed));
  assert.equal(b.quality.product.passed, true);
  assert.equal(b.quality.qualityPassed, false);
  assert.equal(h.quality.qualityPassed, false);
  let compared = compareMatchedPair(pair, b, h);
  assert.equal(compared.eligibleCompletedPair, false);
  assert.ok(compared.eligibilityReasons.includes('Independent final grading incomplete'));
  for (const r of [b, h]) {
    r.quality.qualityPassed = true;
    r.independentFinalGrade = {
      policy: r.protocol.finalGradePolicy,
      criteriaHash: r.protocol.finalGradeCriteriaHash,
      sourceRevision: r.finalRevision,
      passed: true,
      usageComplete: false,
      usage: null,
    };
  }
  compared = compareMatchedPair(pair, b, h);
  assert.equal(compared.accountingComplete, false);
  assert.equal(compared.eligibleCompletedPair, false);
  assert.equal(compared.tokenWinner, null);
});
