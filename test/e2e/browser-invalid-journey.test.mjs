import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMatchedPair, applyReferenceRepair } from '../../qa/bench/fixture.mjs';
import { evaluateArm } from '../../qa/bench/score.mjs';
import { fingerprint } from '../../scripts/chalko/repository.mjs';

test('an invalid agent-authored product journey blocks every product check and fails quality without mutating source', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-invalid-journey-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pair = await createMatchedPair(base, { fixtureId: 'product-output-orderdesk-v1' }),
    arm = pair.arms.harness,
    configPath = join(arm.root, 'chalko.config.json'),
    config = JSON.parse(await readFile(configPath, 'utf8'));
  config.checks.forEach(c => (c.journeys = true));
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
  await applyReferenceRepair(arm.root, { fixtureId: pair.fixtureId });
  const journey = join(arm.root, 'checks/added/visibility.journey.json');
  await mkdir(join(arm.root, 'checks/added'), { recursive: true });
  await writeFile(
    journey,
    JSON.stringify({
      schema: 1,
      id: 'visibility',
      criterion: 'The quote is visible.',
      steps: [{ action: 'assertVisible', target: { selector: '#quote' } }],
    }),
  );
  const knownTime = new Date('2020-01-01T00:00:00Z');
  await utimes(journey, knownTime, knownTime);
  const journeyBefore = await readFile(journey, 'utf8'),
    before = await fingerprint(arm.root),
    q = await evaluateArm(arm);
  assert.equal(q.qualityPassed, false);
  assert.equal(q.oracle.authenticated, true);
  assert.equal(q.oracle.cases.length, 16);
  assert.ok(q.oracle.cases.every(c => c.passed));
  assert.equal(q.product.passed, false);
  assert.equal(q.product.discoveryFailure.code, 'invalid_product_journey');
  assert.ok(config.checks.length > 0);
  // Discovery fails before any registered check runs, so one typed record replaces them.
  assert.deepEqual(
    q.product.checks.map(c => c.id),
    ['journey-input'],
  );
  for (const c of q.product.checks) {
    assert.equal(c.status, 'blocked');
    assert.equal(c.exitCode, null);
  }
  assert.deepEqual(q.product.imageReceipts, []);
  assert.equal(await fingerprint(arm.root), before);
  assert.equal(await readFile(journey, 'utf8'), journeyBefore);
  assert.equal((await stat(journey)).mtimeMs, knownTime.getTime());
});
