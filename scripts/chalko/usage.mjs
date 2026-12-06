import { createHash } from 'node:crypto';

// Provider contracts: Claude prompt-caching usage splits cache reads/writes from
// input_tokens. Codex turn.completed input_tokens already includes cached input.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
// https://code.claude.com/docs/en/agent-sdk/cost-tracking
const FIELDS = {
  inputTokens: ['inputTokens', 'input_tokens'],
  outputTokens: ['outputTokens', 'output_tokens'],
  cachedInputTokens: ['cachedInputTokens', 'cached_input_tokens', 'cacheReadInputTokens', 'cache_read_input_tokens'],
  cacheWriteInputTokens: [
    'cacheWriteInputTokens',
    'cache_write_input_tokens',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens',
  ],
  reasoningOutputTokens: ['reasoningOutputTokens', 'reasoning_output_tokens'],
};
const COUNT = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e15;
const CACHE_INCLUSIVE = new Set(['codex', 'antigravity', 'antigravity-sdk', 'api']);
const SCOPES = new Set(['turn', 'call', 'session_cumulative']);
function counter(raw, aliases) {
  const present = aliases.filter(key => Object.hasOwn(raw, key) && raw[key] !== null && raw[key] !== undefined);
  if (!present.length) return { value: null, invalid: false };
  const values = present.map(key => raw[key]);
  return values.every(COUNT) && values.every(v => v === values[0])
    ? { value: values[0], invalid: false }
    : { value: null, invalid: true };
}
/** Normalize measured counters only. Unknown components remain null, never zero.
 * Claude scope must be supplied from a verified CLI/version/input-mode contract.
 * Output streaming alone does not imply streaming-input turn-scoped accounting.
 */
export function normalizeUsage(raw, { adapter, scope } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const normalized = {
    source: 'provider_reported',
    adapter,
    scope: scope ?? raw.scope ?? (['codex', 'antigravity-sdk'].includes(adapter) ? 'turn' : 'unknown'),
  };
  if (!SCOPES.has(normalized.scope)) normalized.scope = 'unknown';
  let invalid = false;
  for (const [name, aliases] of Object.entries(FIELDS)) {
    const value = counter(raw, aliases);
    normalized[name] = value.value;
    invalid ||= value.invalid;
  }
  const {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: read,
    cacheWriteInputTokens: write,
    reasoningOutputTokens: reasoning,
  } = normalized;
  if (CACHE_INCLUSIVE.has(adapter) && input !== null && read !== null && read > input) invalid = true;
  if (reasoning !== null && output !== null && reasoning > output) invalid = true;
  let totalInput = null;
  if (!invalid && input !== null) {
    if (CACHE_INCLUSIVE.has(adapter)) totalInput = input;
    else if (adapter === 'claude' && read !== null && write !== null) totalInput = input + read + write;
  }
  normalized.totalInputTokens = totalInput;
  normalized.totalBudgetTokens = totalInput !== null && output !== null ? totalInput + output : null;
  normalized.accountingStatus = normalized.totalBudgetTokens !== null ? 'complete' : 'unknown';
  if (normalized.accountingStatus === 'unknown')
    normalized.reason = invalid ? 'invalid_provider_counters' : 'missing_provider_counters';
  const cost = raw.costEstimateUsd ?? raw.total_cost_usd;
  if (Number.isFinite(cost) && cost >= 0) {
    normalized.costEstimateUsd = cost;
    normalized.costScope = raw.costScope ?? 'session_cumulative';
  }
  return normalized;
}
function initialize(state, adapter) {
  for (const name of ['inputTokens', 'outputTokens', 'unknownCalls']) {
    if (state[name] === undefined) state[name] = 0;
    if (!Number.isSafeInteger(state[name]) || state[name] < 0) throw Error('Invalid persisted usage counter: ' + name);
  }
  if (state.accountingVersion === undefined) {
    state.accountingVersion = 1;
    state.totalBudgetTokens = state.inputTokens + state.outputTokens;
    state.cachedInputTokens = 0;
    state.cacheWriteInputTokens = 0;
    state.cacheTelemetryMissingCalls = 0;
    state.sessions = {};
    if (adapter !== 'codex' && state.totalBudgetTokens > 0) {
      state.unknownCalls++;
      state.lastUnknownReason = 'Legacy cache accounting is unavailable';
    }
  }
  if (
    state.accountingVersion !== 1 ||
    !Number.isSafeInteger(state.totalBudgetTokens) ||
    state.totalBudgetTokens < 0 ||
    !state.sessions ||
    typeof state.sessions !== 'object' ||
    Array.isArray(state.sessions)
  )
    throw Error('Invalid persisted usage accounting');
}
/** Migrate an existing checkpoint before checking any budget, without charging a call. */
export function initializeUsage(stateUsage, { adapter } = {}) {
  if (!stateUsage || typeof stateUsage !== 'object' || Array.isArray(stateUsage))
    throw new TypeError('Usage state is required');
  initialize(stateUsage, adapter);
  return stateUsage;
}
const tracked = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'totalBudgetTokens'];
function addCounters(state, delta) {
  for (const name of tracked) {
    const value = delta[name];
    if (value === null || value === undefined) continue;
    const next = (state[name] ?? 0) + value;
    if (!Number.isSafeInteger(next) || next < 0) {
      state.unknownCalls++;
      state.lastUnknownReason = 'Usage aggregate exceeds safe integer range';
      return;
    }
  }
  for (const name of tracked)
    if (delta[name] !== null && delta[name] !== undefined) state[name] = (state[name] ?? 0) + delta[name];
}
/** Add per-call/turn counters or a cumulative session high-water delta in place.
 * Cumulative estimates are not billed dollars and are deliberately not summed.
 * A first seen cumulative result conservatively includes all reported session
 * spend; it cannot attribute an already-running external session to this task.
 */
export function accumulateUsage(stateUsage, result, { adapter, sessionId, scope } = {}) {
  if (!stateUsage || typeof stateUsage !== 'object' || Array.isArray(stateUsage))
    throw new TypeError('Usage state is required');
  initializeUsage(stateUsage, { adapter });
  const u = normalizeUsage(result?.usage, { adapter, scope });
  if (!u || u.accountingStatus !== 'complete' || u.scope === 'unknown') {
    stateUsage.unknownCalls++;
    stateUsage.lastUnknownReason = u?.reason ?? (u ? 'Provider usage scope is unknown' : 'Provider usage unavailable');
    return stateUsage;
  }
  if (u.cachedInputTokens === null || u.cacheWriteInputTokens === null) stateUsage.cacheTelemetryMissingCalls++;
  if (u.scope !== 'session_cumulative') {
    addCounters(stateUsage, u);
    return stateUsage;
  }
  const id = sessionId ?? result?.sessionId;
  if (typeof id !== 'string' || !id.trim() || id.length > 256) {
    stateUsage.unknownCalls++;
    stateUsage.lastUnknownReason = 'Cumulative usage lacks a session identity';
    return stateUsage;
  }
  const key = adapter + ':' + createHash('sha256').update(id).digest('hex');
  const previous = stateUsage.sessions[key];
  // At capacity the oldest high-water mark is dropped. Reviews start fresh sessions, so a long-lived gate task passes 200 sessions;
  // refusing then made every later call unknown. A dropped session that resumes counts its whole spend again: an overcount, never a gap.
  if (!previous) {
    const keys = Object.keys(stateUsage.sessions);
    for (const old of keys.slice(0, Math.max(0, keys.length - 199))) {
      delete stateUsage.sessions[old];
      stateUsage.evictedSessions = (stateUsage.evictedSessions ?? 0) + 1;
    }
  }
  const delta = {};
  for (const name of tracked) {
    const value = u[name],
      prior = previous?.[name] ?? 0;
    if (value === null) {
      delta[name] = null;
      continue;
    }
    if (!Number.isSafeInteger(prior) || prior < 0 || value < prior) {
      stateUsage.unknownCalls++;
      stateUsage.lastUnknownReason = 'Cumulative provider counters reset or decreased';
      return stateUsage;
    }
    delta[name] = value - prior;
  }
  addCounters(stateUsage, delta);
  stateUsage.sessions[key] = Object.fromEntries(tracked.map(name => [name, u[name]]));
  return stateUsage;
}
