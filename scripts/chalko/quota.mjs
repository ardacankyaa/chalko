/** Structured quota contracts only. No message-text matching, fallback purchase,
 * reset-credit consumption, auth changes or model switching happens here.
 * Sources: https://learn.chatgpt.com/docs/app-server
 * https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs
 * https://code.claude.com/docs/en/agent-sdk/python#ratelimitinfo
 * https://developers.openai.com/api/docs/guides/error-codes
 * Checked against the Codex schema of 0.163.0-alpha.11.
 */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const result = (kind, reason, source, extra = {}) => ({ kind, reason, source, retryAt: null, ...extra });
// Unix seconds only; deliberately reject millisecond-looking values and dates
// outside years 1970..9999 rather than guessing units or inventing a deadline.
const reset = value =>
  Number.isSafeInteger(value) && value >= 0 && value <= 253402300799 ? new Date(value * 1000).toISOString() : null;
const billingTypes = new Set([
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
]);
const bounded = value => typeof value === 'string' && value.length > 0 && value.length <= 128;

/** Select a provider-attributed bucket. No hardcoded model alias mapping. */
export function classifyCodexRateLimits(payload, { limitId, model } = {}) {
  const source = 'codex_app_server';
  if (!object(payload)) return result('unknown', 'invalid_limits', source);
  const map = payload.rateLimitsByLimitId;
  let candidates;
  if (map !== null && map !== undefined) {
    if (!object(map) || Object.keys(map).length > 100) return result('unknown', 'invalid_limits', source);
    candidates = Object.entries(map)
      .filter(([id, bucket]) => bounded(id) && object(bucket))
      .map(([id, bucket]) => ({ ...bucket, limitId: bucket.limitId ?? id }));
  } else candidates = object(payload.rateLimits) ? [payload.rateLimits] : [];
  let matched;
  if (bounded(limitId)) matched = candidates.filter(bucket => bucket.limitId === limitId);
  else if (bounded(model)) matched = candidates.filter(bucket => bucket.normalModelSlug === model);
  else return result('unknown', 'bucket_attribution_unavailable', source);
  if (matched.length !== 1) return result('unknown', 'bucket_attribution_unavailable', source);
  const bucket = matched[0],
    details = {
      limitId: bounded(bucket.limitId) ? bucket.limitId : null,
      model: bounded(bucket.normalModelSlug) ? bucket.normalModelSlug : null,
    };
  if (bucket.spendControlReached === true) return result('billing', 'spend_control_reached', source, details);
  if (billingTypes.has(bucket.rateLimitReachedType))
    return result('billing', bucket.rateLimitReachedType, source, details);
  if (bucket.rateLimitReachedType != null && bucket.rateLimitReachedType !== 'rate_limit_reached')
    return result('unknown', 'unrecognized_limit_state', source, details);
  const windows = [bucket.primary, bucket.secondary].filter(object);
  if (
    windows.some(
      window => !Number.isSafeInteger(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 2147483647,
    )
  )
    return result('unknown', 'invalid_window', source, details);
  const exhausted = windows.filter(window => window.usedPercent >= 100);
  const reached =
    bucket.rateLimitReachedType === 'rate_limit_reached' ||
    (payload.ordinaryUsageAllowed === false && exhausted.length > 0);
  if (reached) {
    if (payload.ordinaryUsageAllowed === true) return result('unknown', 'provider_state_conflict', source, details);
    const deadlines = exhausted
      .map(window => reset(window.resetsAt))
      .filter(Boolean)
      .sort();
    // If any exhausted window has no deadline, the complete wait is unknown.
    const retryAt = exhausted.length && deadlines.length === exhausted.length ? deadlines.at(-1) : null;
    return result('quota', 'usage_limit_reached', source, { ...details, retryAt });
  }
  if (payload.ordinaryUsageAllowed === true && windows.length && exhausted.length === 0)
    return result('ready', 'ordinary_usage_allowed', source, details);
  return result(
    'unknown',
    payload.ordinaryUsageAllowed === false ? 'ordinary_usage_denied' : 'recovery_unconfirmed',
    source,
    details,
  );
}

/** Classify a documented transport event; never reinterpret exec prose as JSON. */
export function classifyQuotaEvent(event, { adapter, transport = 'exec', rateLimits, limitId, model } = {}) {
  if (!object(event)) return result('unknown', 'invalid_event', adapter || 'unknown');
  if (adapter === 'codex') {
    if (transport === 'exec') return result('unknown', 'exec_has_no_typed_quota', 'codex_exec');
    if (transport === 'backend-v1') {
      const error = event.error;
      const billing = new Set([
        'credit_balance_exhausted',
        'organization_spend_limit_exceeded',
        'project_spend_limit_exceeded',
        'organization_usage_limit_exceeded',
      ]);
      if (event.type === 'error' && event.status === 429 && object(error)) {
        if (error.type === 'insufficient_quota' || billing.has(error.code))
          return result('billing', billing.has(error.code) ? error.code : 'insufficient_quota', 'codex_backend');
        if (error.type === 'rate_limit_error' || ['slow_down', 'rate_limit_exceeded'].includes(error.code))
          return result('transient', 'rate_limit_exceeded', 'codex_backend');
      }
      if (event.type === 'error' && event.status === 429 && event.error?.type === 'usage_limit_reached')
        return result('quota', 'usage_limit_reached', 'codex_backend', { retryAt: reset(event.error.resets_at) });
      return result('unknown', 'unrecognized_backend_error', 'codex_backend');
    }
    if (transport === 'app-server') {
      const error =
        event.method === 'error'
          ? event.params?.error
          : event.method === 'turn/completed'
            ? event.params?.turn?.error
            : null;
      if (!object(error)) return result('unknown', 'unrecognized_app_server_event', 'codex_app_server');
      const info = error.codexErrorInfo;
      if (info === 'usageLimitExceeded') {
        const limits = classifyCodexRateLimits(rateLimits, { limitId, model });
        if (limits.kind === 'billing' || limits.kind === 'quota') return limits;
        return result('quota', 'usage_limit_reached', 'codex_app_server');
      }
      if (
        info === 'rateLimitExceeded' ||
        (object(info) &&
          [
            'httpConnectionFailed',
            'responseStreamConnectionFailed',
            'responseStreamDisconnected',
            'responseTooManyFailedAttempts',
          ].some(key => object(info[key]) && info[key].httpStatusCode === 429))
      )
        return result('transient', 'rate_limit_exceeded', 'codex_app_server');
      if (info === 'sessionBudgetExceeded') return result('billing', 'session_budget_exceeded', 'codex_app_server');
      return result('unknown', 'unrecognized_app_server_error', 'codex_app_server');
    }
  }
  if (adapter === 'claude' && transport === 'stream-json') {
    if (event.type === 'assistant' && event.error === 'billing_error')
      return result('billing', 'billing_error', 'claude_stream');
    if (event.type === 'assistant' && event.error === 'rate_limit')
      return result('quota', 'rate_limit', 'claude_stream');
    if (event.type === 'rate_limit_event' && object(event.rate_limit_info)) {
      const info = event.rate_limit_info;
      if (info.rateLimitType === 'overage')
        return result(
          'billing',
          info.status === 'rejected' ? 'overage_limit' : 'overage_not_authorized',
          'claude_stream',
        );
      if (info.status === 'rejected')
        return result('quota', 'rate_limit', 'claude_stream', { retryAt: reset(info.resetsAt) });
      if (['allowed', 'allowed_warning'].includes(info.status)) return result('ready', info.status, 'claude_stream');
    }
  }
  return result('unknown', 'unsupported_contract', adapter || 'unknown');
}
