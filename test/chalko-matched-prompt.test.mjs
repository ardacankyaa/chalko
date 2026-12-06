import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createMatchedPair, applyReferenceRepair, digest } from '../qa/bench/fixture.mjs';
import { runMatchedArm, compareMatchedPair, MODEL_PROFILES } from '../qa/bench/experiment.mjs';
import { bindUserTask, inspectTaskPrompts } from '../qa/bench/prompt-parity.mjs';
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-prompt-parity-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(base));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  return createMatchedPair(base);
}
const executor = (makePrompts, tokens) => async c => {
  await applyReferenceRepair(c.root);
  return {
    status: 'completed',
    gate: { status: 'Verified' },
    providerResults: [
      {
        status: 'completed',
        usage: {
          input_tokens: tokens,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          scope: 'call',
        },
        exitCode: 0,
      },
    ],
    submittedPrompts: makePrompts?.(c),
  };
};
test('different submitted task text cannot win a strict same-prompt comparison even with equal quality', async t => {
  const pair = await fixture(t),
    profile = MODEL_PROFILES.sonnet;
  const b = await runMatchedArm(pair, 'baseline', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(() => ['A different instruction'], 100),
  });
  const h = await runMatchedArm(pair, 'harness', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(c => [c.task + '\n\nInternal review instructions'], 10),
  });
  const result = compareMatchedPair(pair, b, h);
  assert.equal(result.qualityOutcome, 'both_pass');
  assert.equal(result.tokenWinner, null);
  assert.equal(result.processedTokenReduction, null);
  assert.equal(result.samePromptEvidence.verified, false);
  assert.equal(b.taskPromptEvidence.verified, false);
  assert.equal(h.taskPromptEvidence.verified, true);
});
test('identical user task bytes permit different recorded harness-internal instructions', async t => {
  const pair = await fixture(t),
    profile = MODEL_PROFILES.sonnet;
  const b = await runMatchedArm(pair, 'baseline', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(c => [c.task], 100),
  });
  const h = await runMatchedArm(pair, 'harness', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(c => [c.task + '\n\nInternal source review', c.task + '\n\nInternal repair review'], 10),
  });
  const result = compareMatchedPair(pair, b, h);
  assert.equal(result.samePromptEvidence.verified, true);
  assert.equal(result.samePromptEvidence.taskHash, pair.taskHash);
  assert.equal(result.tokenWinner, 'harness');
  assert.notEqual(
    b.taskPromptEvidence.submissions[0].adapterInputHash,
    h.taskPromptEvidence.submissions[0].adapterInputHash,
  );
  assert.equal(b.taskPromptEvidence.userTaskBytes, Buffer.byteLength(pair.task));
  assert.equal(h.taskPromptEvidence.submissions.length, 2);
  const saved = JSON.parse(await readFile(join(pair.directory, h.taskPromptEvidence.log), 'utf8'));
  assert.equal(digest(saved.prompts[0]), h.taskPromptEvidence.submissions[0].adapterInputHash);
});
test('a missing prompt transcript is unknown evidence rather than an assumed same-prompt pass', async t => {
  const pair = await fixture(t),
    profile = MODEL_PROFILES.sonnet;
  const b = await runMatchedArm(pair, 'baseline', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(null, 100),
  });
  const h = await runMatchedArm(pair, 'harness', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(c => [c.task], 10),
  });
  const result = compareMatchedPair(pair, b, h);
  assert.equal(result.tokenWinner, null);
  assert.equal(result.samePromptEvidence.verified, false);
  assert.equal(b.usage.complete, true);
});
test('every submitted call must retain the original task; one later divergent instruction invalidates parity', async t => {
  const pair = await fixture(t),
    profile = MODEL_PROFILES.sonnet;
  const b = await runMatchedArm(pair, 'baseline', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(c => [c.task], 100),
  });
  const h = await runMatchedArm(pair, 'harness', {
    profile,
    requireTaskPromptEvidence: true,
    execute: executor(c => [c.task + '\n\nFirst role', 'Second call silently changed the assignment'], 10),
  });
  const result = compareMatchedPair(pair, b, h);
  assert.equal(result.tokenWinner, null);
  assert.equal(h.taskPromptEvidence.verified, false);
});
test('multibyte user task bytes are verified exactly at the adapter-input boundary', () => {
  const task = 'Aynı görev.\nDüğmeler üst üste geliyor; boşluğu koru.',
    internal = bindUserTask(task, 'Harness-internal instruction.');
  const proof = inspectTaskPrompts(task, [task, internal]);
  assert.equal(proof.evidence.verified, true);
  assert.equal(proof.evidence.userTaskBytes, Buffer.byteLength(task));
  assert.ok(proof.evidence.userTaskBytes > task.length);
  assert.equal(inspectTaskPrompts(task, [task + 'x']).evidence.verified, false);
});
