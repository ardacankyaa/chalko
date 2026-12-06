import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createMatchedPair, applyReferenceRepair } from '../qa/bench/fixture.mjs';
import { runMatchedArm, MODEL_PROFILES } from '../qa/bench/experiment.mjs';
import { revalidatePair } from '../qa/bench/revalidate.mjs';
test('offline reanalysis preserves historical bytes and rejects changed saved source', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-reanalysis-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  const p = await createMatchedPair(base),
    before = {};
  for (const name of ['baseline', 'harness']) {
    await runMatchedArm(p, name, {
      profile: MODEL_PROFILES.astra,
      execute: async c => {
        await applyReferenceRepair(c.root);
        return {
          status: 'completed',
          providerResults: [{ status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } }],
        };
      },
    });
    before[name] = await readFile(join(p.directory, name + '-result.json'), 'utf8');
  }
  const r = await revalidatePair(p.directory);
  assert.equal(r.kind, 'offline-saved-source-reanalysis');
  for (const name of ['baseline', 'harness']) {
    assert.equal(r.arms[name].quality.qualityPassed, true);
    assert.equal(r.arms[name].quality.oracle.authenticated, true);
    assert.equal(await readFile(join(p.directory, name + '-result.json'), 'utf8'), before[name]);
  }
  await writeFile(join(p.arms.baseline.root, 'src/pricing.mjs'), '// changed historical source\n');
  await assert.rejects(() => revalidatePair(p.directory), /source\/identity mismatch/);
});
