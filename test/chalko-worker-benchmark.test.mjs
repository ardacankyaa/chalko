import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createMatchedPair, applyReferenceRepair } from '../qa/bench/fixture.mjs';
import { evaluateArm } from '../qa/bench/score.mjs';
import { runMatchedArm, compareMatchedPair, MODEL_PROFILES } from '../qa/bench/experiment.mjs';
const fixtureId = 'async-worker-v1';
async function pair(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-worker-bench-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  return createMatchedPair(base, { fixtureId });
}
test('unknown fixture selection is rejected before generating a misleading default experiment', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-unknown-bench-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  await assert.rejects(() => createMatchedPair(base, { fixtureId: 'unknown-variant' }), /fixture/i);
  assert.deepEqual(await readdir(base), []);
});
test('worker seed independently reproduces four async defect families while public smoke and controls pass', async t => {
  const p = await pair(t);
  assert.equal(p.fixtureId, fixtureId);
  assert.equal(p.arms.baseline.initialRevision, p.arms.harness.initialRevision);
  for (const r of Object.values(p.initialEvidence)) {
    assert.equal(r.publicChecks.passed, true);
    assert.equal(r.totalDefects, 4);
    assert.equal(r.resolvedDefects, 0);
    assert.equal(r.oracle.cases.length, 18);
    assert.deepEqual(r.regressionFailures, []);
  }
  await applyReferenceRepair(p.arms.baseline.root, { fixtureId });
  const r = await evaluateArm(p.arms.baseline);
  assert.equal(r.qualityPassed, true);
  assert.equal(r.resolvedDefects, 4);
  assert.ok(r.oracle.cases.every(c => c.passed));
  assert.equal((await evaluateArm(p.arms.harness)).resolvedDefects, 0);
});
test('moving commit after send without in-flight coordination cannot pass concurrent delivery acceptance', async t => {
  const p = await pair(t);
  assert.equal(p.fixtureId, fixtureId);
  const a = p.arms.baseline;
  await applyReferenceRepair(a.root, { fixtureId });
  await writeFile(
    join(a.root, 'src/delivery.mjs'),
    "import{eventKey}from'./keys.mjs';export async function deliver(event,state,send){const key=eventKey(event);if(state.processed.has(key))return{status:'duplicate'};await send(event);state.processed.add(key);return{status:'sent'};}",
  );
  const r = await evaluateArm(a);
  assert.equal(r.qualityPassed, false);
  assert.equal(r.defectGroups.find(g => g.id === 'inflight-ownership').passed, false);
  assert.equal(r.resolvedDefects, 3);
});
test('a cheaper worker repair cannot win when async acceptance quality fails', async t => {
  const p = await pair(t);
  assert.equal(p.fixtureId, fixtureId);
  const execute = async (c, fixed, tokens) => {
    if (fixed) await applyReferenceRepair(c.root, { fixtureId });
    return {
      status: 'completed',
      providerResults: [{ status: 'completed', usage: { input_tokens: tokens, output_tokens: 10 }, exitCode: 0 }],
    };
  };
  const b = await runMatchedArm(p, 'baseline', { profile: MODEL_PROFILES.astra, execute: c => execute(c, true, 200) }),
    h = await runMatchedArm(p, 'harness', { profile: MODEL_PROFILES.astra, execute: c => execute(c, false, 20) });
  const r = compareMatchedPair(p, b, h);
  assert.equal(r.qualityOutcome, 'baseline_only');
  assert.equal(r.tokenWinner, null);
  assert.equal(r.processedTokenReduction, null);
});
