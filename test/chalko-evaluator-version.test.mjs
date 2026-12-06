import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createMatchedPair, applyReferenceRepair } from '../qa/bench/fixture.mjs';
import { runMatchedArm, compareMatchedPair, MODEL_PROFILES } from '../qa/bench/experiment.mjs';
async function pair(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-evaluator-version-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  return createMatchedPair(base);
}
const repaired = async c => {
  await applyReferenceRepair(c.root);
  return {
    status: 'completed',
    providerResults: [{ status: 'completed', usage: { input_tokens: 10, output_tokens: 1 }, exitCode: 0 }],
  };
};
test('a changed pre-registered evaluator is rejected before model or workspace execution', async t => {
  const p = await pair(t);
  p.evaluationProtocolHash = '0'.repeat(64);
  let calls = 0;
  await assert.rejects(
    () =>
      runMatchedArm(p, 'baseline', {
        profile: MODEL_PROFILES.astra,
        execute: async c => {
          calls++;
          return repaired(c);
        },
      }),
    /evaluator/i,
  );
  assert.equal(calls, 0);
});
test('a passing quality label from another evaluator cannot establish a matched comparison', async t => {
  const p = await pair(t),
    b = await runMatchedArm(p, 'baseline', { profile: MODEL_PROFILES.astra, execute: repaired }),
    h = await runMatchedArm(p, 'harness', { profile: MODEL_PROFILES.astra, execute: repaired });
  const original = h.quality.oracle.protocolHash;
  h.quality.oracle.protocolHash = '0'.repeat(64);
  assert.throws(() => compareMatchedPair(p, b, h), /evaluator|unmatched/i);
  h.quality.oracle.protocolHash = original;
  p.fixtureId = 'async-worker-v1';
  assert.throws(() => compareMatchedPair(p, b, h), /unmatched/i);
});
