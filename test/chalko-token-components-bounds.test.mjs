import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenComponents } from '../qa/bench/token-components.mjs';
const ledger = () => ({
  unknownCalls: 0,
  totalBudgetTokens: 105,
  outputTokens: 5,
  cachedInputTokens: 70,
  cacheWriteInputTokens: 20,
  cacheTelemetryMissingCalls: 0,
});
test('cache composition refuses contradictory, missing, negative and unsafe counters', () => {
  for (const change of [
    { cachedInputTokens: 101 },
    { cacheWriteInputTokens: 31 },
    { cachedInputTokens: -1 },
    { cacheWriteInputTokens: undefined },
    { cacheTelemetryMissingCalls: undefined },
    { totalBudgetTokens: Number.MAX_SAFE_INTEGER + 1 },
    { outputTokens: 106 },
  ]) {
    const result = tokenComponents({ ...ledger(), ...change });
    assert.equal(result.cacheAccountingStatus, 'unknown');
    assert.equal(result.uncachedInputTokens, null);
  }
  assert.equal(tokenComponents(null).totalInputTokens, null);
});
test('an observed zero ledger remains zero rather than becoming missing telemetry', () => {
  const result = tokenComponents({
    unknownCalls: 0,
    totalBudgetTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheTelemetryMissingCalls: 0,
  });
  assert.equal(result.cacheAccountingStatus, 'complete');
  assert.equal(result.totalInputTokens, 0);
  assert.equal(result.uncachedInputTokens, 0);
});
