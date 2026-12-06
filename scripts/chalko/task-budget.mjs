import { event } from './task-events.mjs';
// Budget use includes the allowance charged for requests that may have been running, unlogged, when a call with recovered usage was
// stopped (recoverTimedOutUsage); usage totals themselves hold only provider-reported counters.
export const usedTokens = state =>
  (state.usage.totalBudgetTokens ?? state.usage.inputTokens + state.usage.outputTokens) +
  (state.usage.recoveredAllowanceTokens ?? 0);
/** The key a call's observed cost is kept under: the review kind, or 'native-repair' for an editing session. */
const costKey = (job, readOnly) =>
  readOnly
    ? String(job.kind ?? job.purpose ?? 'review') + (job.secondOpinion === true ? '~second' : '')
    : 'native-repair';
/** Expected tokens for the next call of this kind: the most this task has seen for it. A kind not seen yet borrows the largest call
 * seen so far, and an editing session three times that, since a native repair can cost far more than the read-only
 * calls before it. Zero before any call, so the first call of a task is never refused on a guess. */
export function expectedCallTokens(state, job, readOnly) {
  const seen = state.callCostMax ?? {},
    known = seen[costKey(job, readOnly)];
  if (Number.isSafeInteger(known)) return known;
  const largest = Math.max(0, ...Object.values(seen).filter(Number.isSafeInteger));
  return readOnly ? largest : 3 * largest;
}
/** Usage per stage, with the auxiliary calls (second visual reviewer, orchestrator) apart from the main ones.
 * Each call adds what it added to the task totals, so the stages always sum to the totals; unknown usage stays counted as unknown. */
const STAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'totalBudgetTokens',
  'unknownCalls',
];
const AUXILIARY_STAGES = new Set(['visual-second-reviewer', 'visual-orchestrator', 'finding-verification']);
export function stageKey(job, readOnly) {
  const id = String(job?.id ?? '');
  if (!readOnly) return 'repair';
  if (id === 'finding-verification' || job?.kind === 'finding-verification') return 'finding-verification';
  if (id.startsWith('visual-review-second')) return 'visual-second-reviewer';
  if (id.startsWith('visual-orchestrator')) return 'visual-orchestrator';
  if (id.startsWith('visual-review')) return 'visual-reviewer';
  if (id === 'visual-diagnosis' || job?.kind === 'visual-diagnosis') return 'visual-diagnosis';
  if (job?.kind === 'repair-plan') return 'repair-plan';
  // An opt-in second-opinion review (review-planner.mjs withSecondOpinions) runs on the second reviewer; its usage is reported apart.
  if (job?.secondOpinion === true) return 'second-review';
  return 'source-review';
}
export const stageCounters = state =>
  Object.fromEntries(STAGE_FIELDS.map(k => [k, Number(state.usage?.[k] ?? 0) || 0]));
export function recordStageUsage(
  state,
  job,
  readOnly,
  before,
  { promptBytes = 0, inlineContextBytes = 0, fileCount = 0 } = {},
) {
  const key = stageKey(job, readOnly),
    after = stageCounters(state),
    stages = (state.usageByStage ??= {});
  const entry = (stages[key] ??= {
    auxiliary: AUXILIARY_STAGES.has(key),
    calls: 0,
    ...Object.fromEntries(STAGE_FIELDS.map(k => [k, 0])),
    promptBytes: 0,
    inlineContextBytes: 0,
    files: 0,
    scopes: [],
  });
  entry.calls++;
  for (const k of STAGE_FIELDS) entry[k] += Math.max(0, after[k] - before[k]);
  entry.promptBytes = (entry.promptBytes ?? 0) + promptBytes;
  entry.inlineContextBytes = (entry.inlineContextBytes ?? 0) + inlineContextBytes;
  entry.files = (entry.files ?? 0) + fileCount;
  if (job?.id) {
    entry.scopes ??= [];
    if (!entry.scopes.includes(job.id) && entry.scopes.length < 100) entry.scopes.push(job.id);
  }
}
export function recordCallCost(state, job, readOnly, tokens) {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return;
  const key = costKey(job, readOnly);
  state.callCostMax ??= {};
  state.callCostMax[key] = Math.max(state.callCostMax[key] ?? 0, tokens);
}
/** Provider usage that is unknown, per stage. A call counted in usage.unknownCalls is attributed here when it was
 * dispatched by this harness (invoke, or a crashed in-flight call on load); older checkpoints' unknown calls stay 'unattributed'. */
export function noteUnknownUsage(state, stage, count = 1) {
  const stages = (state.unknownUsageStages ??= {});
  stages[stage] = (stages[stage] ?? 0) + count;
}
export function unknownUsageSummary(state) {
  const stages = {},
    recorded = state.unknownUsageStages ?? {};
  for (const [stage, n] of Object.entries(recorded)) if (Number.isSafeInteger(n) && n > 0) stages[stage] = n;
  const total = state.usage?.unknownCalls ?? 0,
    rest = total - Object.values(stages).reduce((a, b) => a + b, 0);
  if (rest > 0) stages.unattributed = (stages.unattributed ?? 0) + rest;
  return { unknownCalls: total, stages, lastUnknownReason: state.usage?.lastUnknownReason ?? null };
}
/** A budget stop as a kind, a reason and its numbers. An exhausted token budget and provider usage that is unknown under a token cap
 * are different states: the first is spent, the second cannot be enforced. A rate-limited call can leave usage unknown ("Token budget
 * reached or provider usage unavailable"). Unknown usage is never counted as zero or estimated, so no further capped call is
 * dispatched; a person decides. */
export function budgetVerdict(state, deadline, next = 0, now = Date.now) {
  if (now() >= deadline) return { kind: 'wall_time_budget', reason: 'Wall time budget reached' };
  if (state.calls >= Math.max(0, state.options.maxAgentCalls - (state.options.smokeCalls ?? 0)))
    return { kind: 'call_budget', reason: 'Agent call budget reached' };
  const max = state.options.maxTokens;
  if (!max) return null;
  const used = usedTokens(state);
  if (used >= max)
    return {
      kind: 'token_budget_exhausted',
      reason: 'Token budget reached: ' + used + ' of ' + max + ' tokens used',
      detail: { usedTokens: used, maxTokens: max },
    };
  if (state.usage.unknownCalls) {
    const unknown = unknownUsageSummary(state),
      stages = Object.entries(unknown.stages)
        .map(([stage, n]) => stage + ': ' + n)
        .join(', ');
    return {
      kind: 'usage_unknown_under_cap',
      reason:
        'Token budget cannot be enforced: provider usage unavailable for ' +
        unknown.unknownCalls +
        ' call(s) (stage ' +
        stages +
        ') under the ' +
        max +
        '-token cap; unknown usage is not counted as zero or estimated. An operator decision is needed: check the provider usage of these calls before allowing more calls under this cap.',
      detail: { ...unknown, usedTokens: used, maxTokens: max },
    };
  }
  // Usage recovered without a cap and without a request bound (recoverTimedOutUsage) is a floor; a cap added later cannot rely on it.
  const unbounded = state.usage.unboundedRecoveredCalls ?? 0;
  if (unbounded)
    return {
      kind: 'usage_unknown_under_cap',
      reason:
        'Token budget cannot be enforced: ' +
        unbounded +
        ' call(s) have usage recovered from a Codex session log without a per-request bound (recorded before the ' +
        max +
        '-token cap applied); it is not counted as complete. An operator decision is needed: check the provider usage of these calls before allowing more calls under this cap.',
      detail: { unknownCalls: 0, unboundedRecoveredCalls: unbounded, stages: {}, usedTokens: used, maxTokens: max },
    };
  // The token limit is checked before a call, and one call can cost a large share of it. Refuse a call the budget is not expected to
  // cover, so a run stops inside its limit instead of overrunning it by the size of its last call.
  if (next > 0 && used + next > max)
    return {
      kind: 'token_budget_reserved',
      reason:
        'Token budget reserved: the next call is expected to need about ' +
        next +
        ' tokens and ' +
        Math.max(0, max - used) +
        ' remain',
      detail: { expectedTokens: next, remainingTokens: Math.max(0, max - used), maxTokens: max },
    };
  return null;
}
const STOP_EVENTS = {
  token_budget_exhausted: 'token-budget-exhausted',
  usage_unknown_under_cap: 'usage-unknown-under-cap',
};
/** The typed stop of this run (state.stopDetail), cleared when a run starts. stopSummary reports it while the stop reason still names it. */
export function noteStop(state, { kind, reason, detail = {} }) {
  if (state.stopDetail?.kind === kind && state.stopDetail.reason === reason) return;
  state.stopDetail = { kind, reason, ...detail, at: new Date().toISOString() };
  if (STOP_EVENTS[kind]) event(state, STOP_EVENTS[kind], detail);
}
export function budget(state, deadline, next = 0, record = state, now = Date.now) {
  const verdict = budgetVerdict(state, deadline, next, now);
  if (verdict) noteStop(record, verdict);
  return verdict?.reason ?? null;
}
