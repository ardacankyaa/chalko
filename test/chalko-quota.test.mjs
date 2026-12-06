import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCodexRateLimits, classifyQuotaEvent } from '../scripts/chalko/quota.mjs';
const reset = 2000000000,
  later = 2000000300,
  iso = value => new Date(value * 1000).toISOString();
const snapshot = (changes = {}) => ({
  ordinaryUsageAllowed: false,
  rateLimits: {
    limitId: 'codex',
    normalModelSlug: 'model-a',
    primary: { usedPercent: 100, resetsAt: reset },
    secondary: { usedPercent: 101, resetsAt: later },
    rateLimitReachedType: 'rate_limit_reached',
    ...changes,
  },
});
test('typed Codex bucket preserves the latest exhausted-window deadline', () => {
  const q = classifyCodexRateLimits(snapshot(), { limitId: 'codex' });
  assert.equal(q.kind, 'quota');
  assert.equal(q.retryAt, iso(later));
  assert.equal(q.limitId, 'codex');
});
test('model attribution must be exact and unrelated buckets never block a requested model', () => {
  const payload = {
    ordinaryUsageAllowed: false,
    rateLimits: snapshot().rateLimits,
    rateLimitsByLimitId: {
      codex: snapshot().rateLimits,
      other: { normalModelSlug: 'model-b', primary: { usedPercent: 12, resetsAt: reset }, rateLimitReachedType: null },
    },
  };
  assert.equal(classifyCodexRateLimits(payload, { model: 'unknown' }).kind, 'unknown');
  assert.notEqual(classifyCodexRateLimits(payload, { model: 'model-b' }).kind, 'quota');
  assert.equal(classifyCodexRateLimits(payload, { model: 'model-a' }).kind, 'quota');
  assert.equal(classifyCodexRateLimits(payload, {}).kind, 'unknown');
});
test('credits and workspace spend controls stay billing blockers, never periodic retry', () => {
  for (const reason of [
    'workspace_owner_credits_depleted',
    'workspace_member_credits_depleted',
    'workspace_owner_usage_limit_reached',
    'workspace_member_usage_limit_reached',
  ]) {
    const q = classifyCodexRateLimits(snapshot({ rateLimitReachedType: reason }), { limitId: 'codex' });
    assert.equal(q.kind, 'billing');
    assert.equal(q.retryAt, null);
  }
  assert.equal(classifyCodexRateLimits(snapshot({ spendControlReached: true }), { limitId: 'codex' }).kind, 'billing');
});
test('ordinaryUsageAllowed is required for recovery; percentages and elapsed dates do not prove it', () => {
  const payload = snapshot({ primary: { usedPercent: 0, resetsAt: 1 }, secondary: null, rateLimitReachedType: null });
  delete payload.ordinaryUsageAllowed;
  assert.equal(classifyCodexRateLimits(payload, { limitId: 'codex' }).kind, 'unknown');
  payload.ordinaryUsageAllowed = true;
  assert.equal(classifyCodexRateLimits(payload, { limitId: 'codex' }).kind, 'ready');
  payload.ordinaryUsageAllowed = false;
  assert.equal(classifyCodexRateLimits(payload, { limitId: 'codex' }).kind, 'unknown');
});
test('invalid reset fields remain unknown rather than guessed or converted from milliseconds', () => {
  for (const value of ['2000000000', NaN, -1, 2000000000000]) {
    const q = classifyCodexRateLimits(snapshot({ primary: { usedPercent: 100, resetsAt: value }, secondary: null }), {
      limitId: 'codex',
    });
    assert.equal(q.kind, 'quota');
    assert.equal(q.retryAt, null);
  }
});
test('exec error text and fabricated typed exec extensions cannot invent a native quota contract', () => {
  for (const error of [
    { message: 'usage_limit_reached reset tomorrow' },
    { type: 'usage_limit_reached', resets_at: reset },
    { codexErrorInfo: 'usageLimitExceeded' },
  ])
    assert.equal(
      classifyQuotaEvent({ type: 'turn.failed', error }, { adapter: 'codex', transport: 'exec' }).kind,
      'unknown',
    );
});
test('app-server typed usage limit, transient rate limit and HTTP429 are distinct', () => {
  const event = code => ({ method: 'error', params: { error: { codexErrorInfo: code }, willRetry: false } });
  assert.equal(
    classifyQuotaEvent(event('usageLimitExceeded'), { adapter: 'codex', transport: 'app-server' }).kind,
    'quota',
  );
  assert.equal(
    classifyQuotaEvent(event('rateLimitExceeded'), { adapter: 'codex', transport: 'app-server' }).kind,
    'transient',
  );
  assert.equal(
    classifyQuotaEvent(event({ httpConnectionFailed: { httpStatusCode: 429 } }), {
      adapter: 'codex',
      transport: 'app-server',
    }).kind,
    'transient',
  );
});
test('raw backend usage_limit_reached is accepted only under its explicit transport contract', () => {
  const event = { type: 'error', status: 429, error: { type: 'usage_limit_reached', resets_at: reset } };
  const q = classifyQuotaEvent(event, { adapter: 'codex', transport: 'backend-v1' });
  assert.equal(q.kind, 'quota');
  assert.equal(q.retryAt, iso(reset));
  assert.equal(
    classifyQuotaEvent({ ...event, status: 500 }, { adapter: 'codex', transport: 'backend-v1' }).kind,
    'unknown',
  );
});
test('Claude rejected rate_limit_event preserves reset; warnings and overage do not enable spending', () => {
  const event = info => ({ type: 'rate_limit_event', rate_limit_info: info });
  const q = classifyQuotaEvent(
    event({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset, overageStatus: 'allowed' }),
    { adapter: 'claude', transport: 'stream-json' },
  );
  assert.equal(q.kind, 'quota');
  assert.equal(q.retryAt, iso(reset));
  for (const status of ['allowed', 'allowed_warning'])
    assert.equal(
      classifyQuotaEvent(event({ status, resetsAt: reset, overageStatus: 'rejected' }), {
        adapter: 'claude',
        transport: 'stream-json',
      }).kind,
      'ready',
    );
  assert.equal(
    classifyQuotaEvent({ type: 'assistant', error: 'billing_error' }, { adapter: 'claude', transport: 'stream-json' })
      .kind,
    'billing',
  );
  assert.equal(
    classifyQuotaEvent({ type: 'assistant', error: 'rate_limit' }, { adapter: 'claude', transport: 'stream-json' })
      .kind,
    'quota',
  );
});
test('malformed window counters cannot certify native recovery', () => {
  for (const usedPercent of [undefined, null, '0', -1, NaN]) {
    const payload = snapshot({
      primary: { usedPercent, resetsAt: reset },
      secondary: null,
      rateLimitReachedType: null,
    });
    payload.ordinaryUsageAllowed = true;
    assert.equal(classifyCodexRateLimits(payload, { limitId: 'codex' }).kind, 'unknown');
  }
});
test('provider-specific structured API billing codes stay distinct from transient throttling', () => {
  for (const code of [
    'credit_balance_exhausted',
    'organization_spend_limit_exceeded',
    'project_spend_limit_exceeded',
    'organization_usage_limit_exceeded',
  ]) {
    assert.equal(
      classifyQuotaEvent(
        { type: 'error', status: 429, error: { type: 'insufficient_quota', code } },
        { adapter: 'codex', transport: 'backend-v1' },
      ).kind,
      'billing',
    );
  }
  assert.equal(
    classifyQuotaEvent(
      { type: 'error', status: 429, error: { type: 'rate_limit_error', code: 'slow_down' } },
      { adapter: 'codex', transport: 'backend-v1' },
    ).kind,
    'transient',
  );
});

test('an allowed overage window requires billing review rather than certifying ordinary usage', () => {
  for (const status of ['allowed', 'allowed_warning']) {
    const q = classifyQuotaEvent(
      { type: 'rate_limit_event', rate_limit_info: { status, rateLimitType: 'overage', resetsAt: reset } },
      { adapter: 'claude', transport: 'stream-json' },
    );
    assert.equal(q.kind, 'billing');
    assert.equal(q.reason, 'overage_not_authorized');
    assert.equal(q.retryAt, null);
  }
  const ordinary = classifyQuotaEvent(
    {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', overageStatus: 'allowed' },
    },
    { adapter: 'claude', transport: 'stream-json' },
  );
  assert.equal(ordinary.kind, 'ready', 'Available overage alone is not an active overage window');
});
