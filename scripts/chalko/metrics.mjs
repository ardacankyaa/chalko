import { summarizeTaskPhases } from './task-timeline.mjs';

export function workflowTiming(state, { now = Date.now(), verified = false, contextHash = null } = {}) {
  const created = Date.parse(state.createdAt),
    validStart = Number.isFinite(created) && Number.isFinite(now) && now >= created;
  const at = Date.parse(state.completion?.at),
    current =
      verified &&
      contextHash &&
      state.completion?.contextHash === contextHash &&
      validStart &&
      Number.isFinite(at) &&
      at >= created &&
      at <= now;
  return {
    taskAgeWallMs: validStart ? now - created : null,
    recordedExecutionMs: Number.isFinite(state.activeMs) && state.activeMs >= 0 ? state.activeMs : null,
    timeToVerifiedMs: current ? at - created : null,
    verifiedAt: current ? state.completion.at : null,
    phaseResidence: summarizeTaskPhases(state, { now }),
    scope:
      'Time to first recorded verification of the current source/criteria context. Task age includes all wall-clock gaps and time after completion; recorded execution is not CPU time.',
  };
}

/** Operational counters, not estimates of developer productivity. */
export function recordFinding(state, finding) {
  const existing = state.findings.find(f => f.id === finding.id);
  const regression = !finding.improvementId && existing?.status === 'resolved' && finding.status !== 'resolved';
  if (existing) Object.assign(existing, finding);
  else state.findings.push(finding);
  if (regression) {
    state.counters ??= {};
    state.counters.recordedRegressions = (state.counters.recordedRegressions || 0) + 1;
    delete existing.resolution;
  }
}
export function recordOperatorAction(state, action) {
  if (!['pause', 'interrupt', 'reconcile', 'promote-audit'].includes(action)) throw Error('Unknown operator action');
  state.counters ??= {};
  state.counters.operatorActions = (state.counters.operatorActions || 0) + 1;
  state.counters.lastOperatorAction = action;
}
export function taskMetrics(state, { verifiedFindingIds = [] } = {}) {
  const improvements = (state.findings || []).filter(f => f.improvementId),
    findings = (state.findings || []).filter(f => !f.improvementId),
    verified = new Set(verifiedFindingIds);
  const count = findings.filter(f => f.status === 'resolved' && verified.has(f.id)).length;
  return {
    improvementAttempts: improvements.length,
    improvementsWithCurrentStaticReview: improvements.filter(f => f.status === 'resolved' && verified.has(f.id)).length,
    improvementBenefits: 'unmeasured; static closure is not demonstrated user benefit',
    recordedFindings: findings.length,
    resolvedLabels: findings.filter(f => f.status === 'resolved').length,
    verifiedResolvedFindings: count,
    verifiedResolutionRate: findings.length ? count / findings.length : null,
    recordedRegressions: state.counters?.recordedRegressions || 0,
    repairBatches: state.repairs?.length || 0,
    noChangeRepairBatches: (state.repairs || []).filter(r => r.revision === r.endRevision).length,
    operatorActions: state.counters?.operatorActions || 0,
    tokensPerVerifiedResolution:
      count &&
      state.usage?.unknownCalls === 0 &&
      !Object.keys(state.inFlight ?? {}).length &&
      Number.isSafeInteger(state.usage?.totalBudgetTokens)
        ? state.usage.totalBudgetTokens / count
        : null,
    unnecessaryIterations: null,
    scope:
      'Verified resolutions reflect internal model-re-reviewed closure of model-reported findings; independent defect validity requires separate verification. Recorded stable finding IDs only (with passing checks); recurrence is an observed regression proxy. Operator actions count pause/interrupt/reconcile. Unnecessary work is not independently classified.',
  };
}
