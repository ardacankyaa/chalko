const PHASES = Object.freeze([
  'idle',
  'execution',
  'quota_wait',
  'paused',
  'needs_review',
  'blocked',
  'verified',
  'unknown',
]);
const MAX_INTERVALS = 1024;
const time = n => Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000;
const id = v => typeof v === 'string' && v.length > 0 && v.length <= 128;
function phase(state) {
  if (state.status === 'waiting_limit') return 'quota_wait';
  if (['paused', 'needs_review', 'blocked', 'verified'].includes(state.status)) return state.status;
  if (state.execution || state.status === 'running') return 'execution';
  return state.status === 'pending' ? 'idle' : 'unknown';
}
export function createTaskTimeline(taskId, startedAt, { fromCreation = true } = {}) {
  if (!id(taskId) || !time(startedAt)) throw Error('Invalid timeline origin');
  return {
    schema: 1,
    taskId,
    fromCreation,
    startedAt,
    lastObservedAt: startedAt,
    intervals: [],
    current: { phase: 'idle', startedAt },
  };
}
function valid(t, state) {
  if (
    !t ||
    t.schema !== 1 ||
    t.invalid ||
    t.taskId !== state.id ||
    typeof t.fromCreation !== 'boolean' ||
    !time(t.startedAt) ||
    !time(t.lastObservedAt) ||
    !Array.isArray(t.intervals) ||
    t.intervals.length > MAX_INTERVALS
  )
    return false;
  if (t.fromCreation && Date.parse(state.createdAt) !== t.startedAt) return false;
  let cursor = t.startedAt;
  for (const p of t.intervals) {
    if (
      !p ||
      !PHASES.includes(p.phase) ||
      !time(p.startedAt) ||
      !time(p.endedAt) ||
      p.startedAt !== cursor ||
      p.endedAt < p.startedAt
    )
      return false;
    cursor = p.endedAt;
  }
  return (
    !!t.current &&
    PHASES.includes(t.current.phase) &&
    t.current.startedAt === cursor &&
    time(cursor) &&
    t.lastObservedAt >= cursor
  );
}
function invalidate(state, reason, { preserveHistory = false } = {}) {
  // Optional telemetry cannot block a checkpoint or invent replacement history.
  state.taskTimeline = preserveHistory
    ? { ...state.taskTimeline, invalid: true, reason }
    : { schema: 1, invalid: true, reason, taskId: state.id };
}
/** Persist checkpoint-state residence, not CPU time, human presence or consent. */
export function recordTaskPhase(state, now) {
  if (!id(state?.id) || !time(now)) {
    invalidate(state, 'invalid_timestamp_or_task');
    return;
  }
  if (!state.taskTimeline) state.taskTimeline = createTaskTimeline(state.id, now, { fromCreation: false });
  const t = state.taskTimeline;
  if (t.invalid) return;
  if (!valid(t, state)) {
    invalidate(state, 'invalid_history');
    return;
  }
  if (now < t.lastObservedAt) {
    invalidate(state, 'clock_moved_backwards', { preserveHistory: true });
    return;
  }
  const next = phase(state);
  if (next !== t.current.phase) {
    if (t.intervals.length === MAX_INTERVALS) {
      invalidate(state, 'interval_limit', { preserveHistory: true });
      return;
    }
    t.intervals.push({ ...t.current, endedAt: now });
    t.current = { phase: next, startedAt: now };
  }
  t.lastObservedAt = now;
}
export function summarizeTaskPhases(state, { now = Date.now() } = {}) {
  const t = state.taskTimeline;
  if (!t) return { available: false, reason: 'legacy_timeline_missing' };
  if (!valid(t, state))
    return {
      available: false,
      reason: ['clock_moved_backwards', 'interval_limit', 'invalid_timestamp_or_task', 'invalid_history'].includes(
        t.reason,
      )
        ? t.reason
        : 'invalid_history',
    };
  if (!time(now) || now < t.lastObservedAt) return { available: false, reason: 'clock_moved_backwards' };
  const ms = Object.fromEntries(PHASES.map(p => [p, 0]));
  for (const p of t.intervals) ms[p.phase] += p.endedAt - p.startedAt;
  ms[t.current.phase] += t.lastObservedAt - t.current.startedAt;
  const created = Date.parse(state.createdAt);
  return {
    available: true,
    completeFromCreation: t.fromCreation,
    coveredFrom: new Date(t.startedAt).toISOString(),
    observedThrough: new Date(t.lastObservedAt).toISOString(),
    lastRecordedPhase: t.current.phase,
    transitions: t.intervals.length,
    ms,
    missingBeforeMs: time(created) && created <= t.startedAt ? t.startedAt - created : null,
    unobservedTailMs: now - t.lastObservedAt,
    scope:
      'Residence in recorded checkpoint states through the last persisted observation. Execution-phase residence is not CPU time or proof of process liveness; gaps after a crash may be included. Needs-review/blocked is not independently observed human input, absence or uncertainty. Tail time is unclassified, never silently added.',
  };
}
