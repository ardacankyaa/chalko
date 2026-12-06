import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as finalGrade from '../qa/bench/final-grade.mjs';
import { prepareMatchedContext, MODEL_PROFILES } from '../qa/bench/experiment.mjs';
import { fingerprint } from '../scripts/chalko/repository.mjs';
import { PRODUCT_ID } from '../qa/bench/product-fixture.mjs';
import { evaluationProtocol } from '../qa/bench/score.mjs';
import { digest, fixtureFor } from '../qa/bench/fixture.mjs';

const v2 = 'independent-static-visual-v2',
  views = ['desktop', 'mobile', 'desktop-populated', 'mobile-populated'],
  task = 'Synthetic registration test only.',
  profile = MODEL_PROFILES.sonnet,
  limits = { maxTokens: 100000, maxAgentCalls: 8, maxMinutes: 10, timeoutMs: 1000, concurrency: 1 };

test('v1 stays default; explicit prospective v2 binds all four views and authoritative criteria', async () => {
  assert.equal(finalGrade.FINAL_GRADE_POLICY, 'independent-static-visual-v1');
  const visualReview = { views, criteria: 'Readable labels, hierarchy, distinct action targets and mobile fit.' };
  assert.equal(await finalGrade.finalGradeRegistration({ task, visualReview, profile }), null);
  const binding = await finalGrade.finalGradeRegistration({ policy: v2, task, visualReview, profile });
  assert.equal(binding.policy, v2);
  assert.equal(binding.criteriaHash, digest(visualReview));
  assert.equal(binding.taskHash, digest(task));
  assert.deepEqual(binding.requiredImages, views);
  assert.equal(binding.promptVariant, 'original-criteria-authoritative-nonexhaustive-examples-v1');
  assert.equal(
    binding.calibrationQualification,
    'component-evidence-only; prospective clarified variant has not been calibrated',
  );
  await assert.rejects(
    () =>
      finalGrade.finalGradeRegistration({
        policy: v2,
        task,
        visualReview: { ...visualReview, views: ['desktop'] },
        profile,
      }),
    /criteria\/views/i,
  );
  await assert.rejects(
    () => finalGrade.finalGradeRegistration({ policy: 'unregistered', task, visualReview, profile }),
    /policy/i,
  );
});
test('matched registration requires explicit v2 and preserves the historical v1 protocol', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-final-grade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  await mkdir(root);
  await writeFile(join(root, 'app.mjs'), 'export const value=1;\n');
  const pair = {
    id: 'pair',
    fixtureId: PRODUCT_ID,
    task,
    taskHash: digest(task),
    initialRevision: await fingerprint(root),
    evaluationProtocolHash: await evaluationProtocol(PRODUCT_ID),
    arms: { harness: { root, fixtureId: PRODUCT_ID } },
  };
  const opts = { profile, limits, requireIndependentFinalGrade: true };
  const old = await prepareMatchedContext(pair, 'harness', opts);
  assert.equal(old.protocol.finalGradePolicy, 'independent-static-visual-v1');
  assert.equal(old.protocol.finalGradeBinding, undefined);
  const visualReview = { ...JSON.parse(fixtureFor(PRODUCT_ID).sources['chalko.config.json']).visualReview, views };
  const next = await prepareMatchedContext(pair, 'harness', {
    ...opts,
    finalGradePolicy: v2,
    finalGradeVisualReview: visualReview,
  });
  assert.equal(next.protocol.finalGradePolicy, v2);
  assert.equal(next.context.finalGradePolicy, v2);
  assert.equal(next.protocol.finalGradeBinding.criteriaHash, digest(visualReview));
  assert.ok(next.protocol.finalGradeBinding.sourceHashes.length > 3);
  assert.equal(next.protocol.finalGradeBinding.node, process.versions.node);
  await assert.rejects(
    () => prepareMatchedContext(pair, 'harness', { ...opts, finalGradePolicy: 'unregistered' }),
    /policy/i,
  );
});
