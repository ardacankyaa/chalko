import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage, accumulateUsage, initializeUsage } from '../scripts/chalko/usage.mjs';
const sid = '12345678-1234-4234-8234-123456789abc';
const claude = (input = 10, output = 5, read = 1000, write = 100) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
});
test('Claude cache reads and writes are distinct input, counted once toward the token threshold', () => {
  const u = normalizeUsage(claude(), { adapter: 'claude', scope: 'call' });
  assert.equal(u.inputTokens, 10);
  assert.equal(u.cachedInputTokens, 1000);
  assert.equal(u.cacheWriteInputTokens, 100);
  assert.equal(u.totalInputTokens, 1110);
  assert.equal(u.totalBudgetTokens, 1115);
  const state = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  accumulateUsage(state, { usage: u }, { adapter: 'claude' });
  assert.equal(state.totalBudgetTokens, 1115);
  assert.ok(state.totalBudgetTokens >= 100);
});
test('Codex cached input and reasoning output are already included and never counted twice', () => {
  const u = normalizeUsage(
    { input_tokens: 100, cached_input_tokens: 80, output_tokens: 12, reasoning_output_tokens: 8 },
    { adapter: 'codex' },
  );
  assert.equal(u.totalBudgetTokens, 112);
  assert.equal(u.totalInputTokens, 100);
  assert.equal(u.reasoningOutputTokens, 8);
});
test('missing, fractional, negative, conflicting or nonfinite required counters stay unknown', () => {
  assert.equal(normalizeUsage(null, { adapter: 'codex' }), null);
  for (const raw of [
    { input_tokens: 1 },
    { input_tokens: -1, output_tokens: 2 },
    { input_tokens: 1.5, output_tokens: 2 },
    { input_tokens: Infinity, output_tokens: 2 },
    { input_tokens: '1', output_tokens: 2 },
    { input_tokens: 1, inputTokens: 2, output_tokens: 3 },
  ]) {
    const u = normalizeUsage(raw, { adapter: 'codex' });
    assert.equal(u.totalBudgetTokens, null);
  }
  const u = normalizeUsage({ input_tokens: 1, output_tokens: 2 }, { adapter: 'claude', scope: 'call' });
  assert.equal(u.totalBudgetTokens, null);
  assert.equal(u.cachedInputTokens, null);
  const state = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  accumulateUsage(state, { usage: null }, { adapter: 'codex' });
  assert.equal(state.unknownCalls, 1);
});
test('resumed cumulative Claude sessions add deltas, while independent sessions add their own totals', () => {
  const state = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  const add = (raw, sessionId = sid) =>
    accumulateUsage(
      state,
      { usage: normalizeUsage(raw, { adapter: 'claude', scope: 'session_cumulative' }), sessionId },
      { adapter: 'claude' },
    );
  add(claude());
  assert.equal(state.totalBudgetTokens, 1115);
  add(claude(20, 8, 1400, 120));
  assert.equal(state.totalBudgetTokens, 1548);
  add(claude(20, 8, 1400, 120));
  assert.equal(state.totalBudgetTokens, 1548);
  add(claude(), '22345678-1234-4234-8234-123456789abc');
  assert.equal(state.totalBudgetTokens, 2663);
  assert.equal(state.unknownCalls, 0);
});
test('a cumulative counter reset cannot silently become a negative usage credit', () => {
  const state = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  for (const raw of [claude(), claude(1, 1, 1, 1)])
    accumulateUsage(
      state,
      { usage: normalizeUsage(raw, { adapter: 'claude', scope: 'session_cumulative' }), sessionId: sid },
      { adapter: 'claude' },
    );
  assert.equal(state.totalBudgetTokens, 1115);
  assert.equal(state.unknownCalls, 1);
});
test('ambiguous Claude scopes and cumulative results without a session cannot support a token cap', () => {
  const state = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  const u = normalizeUsage(claude(), { adapter: 'claude' });
  assert.equal(u.scope, 'unknown');
  accumulateUsage(state, { usage: u }, { adapter: 'claude' });
  assert.equal(state.unknownCalls, 1);
  accumulateUsage(
    state,
    { usage: normalizeUsage(claude(), { adapter: 'claude', scope: 'session_cumulative' }) },
    { adapter: 'claude' },
  );
  assert.equal(state.unknownCalls, 2);
});
test('client cost estimates are cumulative metadata, never added as an invoice', () => {
  const u = normalizeUsage(
    { ...claude(), costEstimateUsd: 0.1, costScope: 'session_cumulative' },
    { adapter: 'claude', scope: 'call' },
  );
  assert.equal(u.costEstimateUsd, 0.1);
  assert.equal(u.costScope, 'session_cumulative');
  const state = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  accumulateUsage(state, { usage: u }, { adapter: 'claude' });
  assert.equal(state.costUsd, undefined);
});
test('legacy nonempty Claude aggregates remain explicitly uncertain after migration', () => {
  const state = { inputTokens: 20, outputTokens: 10, unknownCalls: 0 };
  accumulateUsage(
    state,
    { usage: normalizeUsage(claude(), { adapter: 'claude', scope: 'call' }) },
    { adapter: 'claude' },
  );
  assert.equal(state.totalBudgetTokens, 1145);
  assert.equal(state.unknownCalls, 1);
});

test('checkpoint usage migration happens before any new paid dispatch', () => {
  const oldClaude = { inputTokens: 20, outputTokens: 10, unknownCalls: 0 };
  initializeUsage(oldClaude, { adapter: 'claude' });
  assert.equal(oldClaude.unknownCalls, 1);
  assert.equal(oldClaude.totalBudgetTokens, 30);
  const oldCodex = { inputTokens: 20, outputTokens: 10, unknownCalls: 0 };
  initializeUsage(oldCodex, { adapter: 'codex' });
  assert.equal(oldCodex.unknownCalls, 0);
  assert.equal(oldCodex.totalBudgetTokens, 30);
  const fresh = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  initializeUsage(fresh, { adapter: 'claude' });
  assert.equal(fresh.unknownCalls, 0);
});
test('session accounting keeps counting past 200 sessions by dropping the oldest high-water mark', () => {
  const state = {};
  initializeUsage(state, { adapter: 'claude' });
  const call = (id, output) =>
    accumulateUsage(
      state,
      {
        sessionId: id,
        usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
      { adapter: 'claude', scope: 'session_cumulative' },
    );
  for (let i = 0; i < 205; i++) call('session-' + i, 10);
  assert.equal(state.unknownCalls, 0);
  assert.equal(Object.keys(state.sessions).length, 200);
  assert.equal(state.evictedSessions, 5);
  assert.equal(state.totalBudgetTokens, 205 * 11);
  call('session-204', 15);
  assert.equal(state.totalBudgetTokens, 205 * 11 + 5, 'a kept session still adds only its delta');
  call('session-0', 12);
  assert.equal(
    state.totalBudgetTokens,
    205 * 11 + 5 + 13,
    'a dropped session that resumes counts its whole spend again',
  );
});
