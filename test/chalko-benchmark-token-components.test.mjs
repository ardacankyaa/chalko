import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createMatchedPair } from '../qa/bench/fixture.mjs';
import { runMatchedArm, MODEL_PROFILES } from '../qa/bench/experiment.mjs';
async function pair(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-components-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  return createMatchedPair(root);
}
const execute = usage => async () => ({ status: 'completed', providerResults: [{ status: 'completed', usage }] });
test('benchmark reports uncached input separately even when the smaller processed total has more fresh input', async t => {
  const p = await pair(t);
  const baseline = await runMatchedArm(p, 'baseline', {
    profile: MODEL_PROFILES.astra,
    execute: execute({
      input_tokens: 83224,
      output_tokens: 1730,
      cached_input_tokens: 76672,
      cache_write_input_tokens: 0,
    }),
  });
  const harness = await runMatchedArm(p, 'harness', {
    profile: MODEL_PROFILES.astra,
    execute: execute({
      input_tokens: 53454,
      output_tokens: 1891,
      cached_input_tokens: 35712,
      cache_write_input_tokens: 0,
    }),
  });
  assert.equal(baseline.usage.processedTokens, 84954);
  assert.equal(harness.usage.processedTokens, 55345);
  assert.equal(baseline.usage.tokenComponents?.uncachedInputTokens, 6552);
  assert.equal(harness.usage.tokenComponents?.uncachedInputTokens, 17742);
  assert.equal(harness.usage.tokenComponents?.cacheAccountingStatus, 'complete');
});
test('Claude split cache read/write counters reconstruct total and uncached input without double counting', async t => {
  const p = await pair(t),
    report = await runMatchedArm(p, 'baseline', {
      profile: MODEL_PROFILES.opus,
      execute: execute({
        scope: 'turn',
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 70,
        cache_creation_input_tokens: 20,
      }),
    });
  assert.equal(report.usage.processedTokens, 105);
  assert.equal(report.usage.tokenComponents?.totalInputTokens, 100);
  assert.equal(report.usage.tokenComponents?.uncachedInputTokens, 10);
  assert.equal(report.usage.tokenComponents?.cacheReadInputTokens, 70);
  assert.equal(report.usage.tokenComponents?.cacheWriteInputTokens, 20);
});
test('missing cache telemetry does not turn a known processed total into zero cache and fully uncached input', async t => {
  const p = await pair(t),
    report = await runMatchedArm(p, 'baseline', {
      profile: MODEL_PROFILES.astra,
      execute: execute({ input_tokens: 100, output_tokens: 5, cache_write_input_tokens: 0 }),
    });
  assert.equal(report.usage.complete, true);
  assert.equal(report.usage.processedTokens, 105);
  assert.equal(report.usage.tokenComponents?.totalInputTokens, 100);
  assert.equal(report.usage.tokenComponents?.uncachedInputTokens, null);
  assert.equal(report.usage.tokenComponents?.cacheReadInputTokens, null);
  assert.equal(report.usage.tokenComponents?.cacheAccountingStatus, 'unknown');
});
test('legacy aggregate telemetry cannot acquire complete cache evidence during normalization', async t => {
  const p = await pair(t),
    report = await runMatchedArm(p, 'baseline', {
      profile: MODEL_PROFILES.astra,
      execute: async () => ({ status: 'completed', usage: { inputTokens: 100, outputTokens: 5, unknownCalls: 0 } }),
    });
  assert.equal(report.usage.complete, true);
  assert.equal(report.usage.processedTokens, 105);
  assert.equal(report.usage.tokenComponents.totalInputTokens, 100);
  assert.equal(report.usage.tokenComponents.uncachedInputTokens, null);
  assert.equal(report.usage.tokenComponents.cacheAccountingStatus, 'unknown');
});
test('empty aggregate usage is unavailable rather than a free zero-token execution', async t => {
  const p = await pair(t),
    report = await runMatchedArm(p, 'baseline', {
      profile: MODEL_PROFILES.astra,
      execute: async () => ({ status: 'completed', usage: {} }),
    });
  assert.equal(report.usage.complete, false);
  assert.equal(report.usage.processedTokens, null);
  assert.equal(report.usage.tokenComponents.totalInputTokens, null);
});
test('a missing provider result leaves full component totals unknown rather than reporting partial totals as complete', async t => {
  const p = await pair(t),
    report = await runMatchedArm(p, 'baseline', {
      profile: MODEL_PROFILES.astra,
      execute: async () => ({
        status: 'completed',
        agentCalls: 2,
        providerResults: [
          {
            status: 'completed',
            usage: { input_tokens: 100, output_tokens: 5, cached_input_tokens: 80, cache_write_input_tokens: 0 },
          },
        ],
      }),
    });
  assert.equal(report.usage.complete, false);
  assert.equal(report.usage.knownProcessedTokens, 105);
  assert.equal(report.usage.tokenComponents?.totalInputTokens, null);
  assert.equal(report.usage.tokenComponents?.uncachedInputTokens, null);
  assert.equal(report.usage.tokenComponents?.cacheAccountingStatus, 'unknown');
});
