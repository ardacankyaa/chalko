import { withVerdicts } from '../support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMatchedPair, applyReferenceRepair } from '../../qa/bench/fixture.mjs';
import { createTask, runTask, statusReport } from '../../scripts/chalko/harness.mjs';
import { visionInputReceipts } from '../../scripts/chalko/vision-input.mjs';
test('failing product assertions do not prevent valid captures, repair dispatch or fresh final verification', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-product-repair-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pair = await createMatchedPair(dir, { fixtureId: 'product-output-orderdesk-v1' }),
    root = pair.arms.harness.root;
  const s = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 12,
    maxMinutes: 2,
  });
  let writes = 0,
    visuals = 0;
  const provider = text => ({
    status: 'completed',
    providerInvoked: true,
    text,
    usage: { inputTokens: 10, outputTokens: 5 },
  });
  await runTask(s, {
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        visuals++;
        const receipts = visionInputReceipts(o.imageInputs);
        return {
          ...provider(
            JSON.stringify({
              reviewedImages: receipts.map(i => i.id),
              assessments: receipts.flatMap(i =>
                ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
                  imageId: i.id,
                  dimension,
                  status: 'pass',
                  observation: 'Synthetic model boundary used only to test execution ordering.',
                })),
              ),
              findings: [],
              improvementReviews: receipts.map(i => ({
                imageId: i.id,
                status: 'reviewed',
                observation: 'Synthetic coverage; no real model/visual quality claim.',
              })),
              opportunities: [],
              summary: 'Synthetic visual protocol response',
              limits: ['Not native model evidence.'],
            }),
          ),
          imageReceipts: receipts,
          imageCleanup: { complete: true },
        };
      }
      if (o.purpose === 'edit-proposal')
        return provider(JSON.stringify({ needsNative: true, reason: 'Exercise the authorized repair path.' }));
      if (o.readOnly === false) {
        writes++;
        await applyReferenceRepair(root, { fixtureId: pair.fixtureId });
        return provider('Applied synthetic reference repairs.');
      }
      const job = s.reviewJobs.find(j => j.id === s.active.ids[0]),
        broken = (await readFile(join(root, 'src/inventory.mjs'), 'utf8')).includes('>=now');
      return withVerdicts(
        o.prompt,
        provider(
          JSON.stringify({
            findings:
              broken && job.files.includes('src/inventory.mjs')
                ? [
                    {
                      path: 'src/inventory.mjs',
                      line: 1,
                      severity: 'high',
                      title: 'Exact expiry is active',
                      expected: 'Strictly later expiry only',
                      actual: 'Equality is included',
                      reproduction: ['An exactly expired reservation reduces stock.'],
                      evidence: ['src/inventory.mjs:1 uses >=now.'],
                    },
                  ]
                : [],
            reviewedFiles: job.files,
            reviewedCriteria: job.criteriaFiles ?? [],
            reviewedObjectives: ['source', 'architecture', 'security'],
          }),
        ),
        () => broken,
      );
    },
  });
  assert.ok(writes > 0, 'A valid product capture must not stop the known source repair: ' + s.stopReason);
  assert.ok(
    s.evidence.some(
      e => e.checkId === 'product-contracts' && e.status === 'failed' && e.revision === pair.initialRevision,
    ),
    'Seeded product assertions must remain failed, not be silenced as capture success',
  );
  assert.ok(visuals > 0);
  assert.equal((await statusReport(s)).gate.status, 'Verified', s.stopReason);
  assert.ok(
    s.manifest.checks
      .filter(c => c.required !== false)
      .every(c =>
        s.evidence.some(
          e => e.checkId === c.id && e.revision === s.revision && e.endRevision === s.revision && e.status === 'passed',
        ),
      ),
    'All final checks must be current and passed',
  );
});
