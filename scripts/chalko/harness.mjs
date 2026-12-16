import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fingerprint } from '../../src/project/repository.mjs';
import { hash, coversReviewJob } from './evidence.mjs';
import { loadEvidenceKey, takeKeyRotation } from './evidence-seal.mjs';
import { runValidationCommand } from './process.mjs';
import { interruptionUnresolved, supervisorRecoveryBlock } from './process-recovery.mjs';
import { runAgent } from './agents.mjs';
import { API_THROTTLE_BACKOFF_MS } from './api-agent.mjs';
import { applyRepairPlan } from './repair-plan.mjs';
import { protectedValidationFiles } from '../../src/project/protection.mjs';
import { validationHashes } from '../../src/project/dependency-files.mjs';
import { readAccepted } from './accept.mjs';
import { accumulateUsage, initializeUsage, normalizeUsage } from './usage.mjs';
import { callKind, callTimeoutMs, SIZED_ADAPTERS } from './call-timeout.mjs';
import { recoverCodexSessionUsage, defaultCodexSessionsDir } from './codex-session-usage.mjs';
import { readReviewCriteria } from './context.mjs';
import {
  contractEvidenceBatch,
  contractEvidenceNote,
  evidenceRoundChangedOutsideBatch,
  recordContractEvidenceAttempt,
  recordContractEvidenceRound,
  hasContractJourneyCheck,
} from './contract-evidence.mjs';
import { prepareReview } from './review-context.mjs';
import { scopeRecheckSupport, activateScopeRechecks } from './scope-recheck.mjs';
import { updateUnavailableSourceFindings } from './review-resolution.mjs';
import { quotaProfileUnavailable } from './quota-profile.mjs';
import { improvementRepairEvidence, loopPhase } from './improvement-policy.mjs';
import { visualEvidence } from './visual-phase.mjs';
import { resolveVisualCandidates } from './visual-diagnosis.mjs';
import { triageOpportunities, settleApplications, openApplications } from './visual-apply.mjs';
import { discover, isolatedRegression, MAX_ISOLATED_REGRESSIONS } from './discovery.mjs';
import {
  callOptionsFor,
  isProducerCall,
  currentRouteFor,
  jobReviewerOptions,
  tierProfile,
} from './execution-options.mjs';
import { prioritizePendingScopes, sameScope } from './review-planner.mjs';
import { event } from './task-events.mjs';
import {
  severity,
  isSourceFinding,
  STALL_LIMIT,
  noteRepairAttempt,
  assessLastRepair,
  isCheckFinding,
  failureKey,
  failureEvidence,
  batchFailures,
  focusedRetryNote,
  stalledFindings,
  selectRepairBatch,
} from './repair-loop.mjs';
import {
  usedTokens,
  expectedCallTokens,
  stageKey,
  stageCounters,
  recordStageUsage,
  recordCallCost,
  noteUnknownUsage,
  unknownUsageSummary,
  budgetVerdict,
  noteStop,
  budget,
} from './task-budget.mjs';
import {
  EVIDENCE_KEY_UNAVAILABLE,
  PROCESS_RECOVERY_REASON,
  within,
  userStopped,
  skill,
  planReviewJobs,
  uxPolicyError,
  assertTaskPolicy,
  isFlakyCheckFinding,
  recordInterruptedRepair,
  processRecoveryStopped,
  rememberProcessTermination,
} from './harness-policy.mjs';
import { parseReview } from './harness-review-parse.mjs';
import {
  QUOTA_RECHECK_MS,
  QUOTA_RECHECK_EXHAUSTED,
  QUOTA_ROLES,
  hasSeparateReviewer,
  hasReviewerRole,
  slotHasWait,
  quotaRole,
  roleOptions,
  reconcileQuotaWaits,
  clearTopLevelQuotaWait,
  syncTopLevelQuotaWait,
  activeRoleWait,
  parkIfRoleWaiting,
  pickWaitingRole,
  clearRoleQuotaOnSuccess,
  recordQuotaWait,
  recordQuotaEpisode,
  settleQuotaEpisodes,
  verifiedLiveReset,
} from './harness-quota.mjs';
import {
  sealed,
  adoptLegacyKeys,
  validLog,
  evidenceSeal,
  sealedOpenFindingGaps,
  inspectSavedProcessLogs,
  isCurrentSourceResolution,
  validCurrentSourceResolution,
} from './harness-seals.mjs';
import {
  additiveJourney,
  journeyBudgetText,
  missingJourneyWork,
  repairableFindings,
  visualDiagnosisFirst,
  visualCallCount,
  taskBudgetPlan,
  repairPromptBatch,
  failingCheckNote,
  estimatedRepairReviewJobs,
  repairReviewReserve,
  ownAddedRegressions,
} from './harness-repair-prompt.mjs';
import { visualReviewers, earlierVisualFindings, visualPhase, visualDiagnosisPhase } from './harness-visual.mjs';
import { checkedOptions, accountExecution, saveTask, log, snapshot } from './harness-checkpoint.mjs';
import { checkAll, redUnchecked, redBeforeGreen, redStrengthenBatch, RED_STRENGTHEN_NOTE } from './harness-checks.mjs';
import {
  recordReviewFailure,
  stopIncompleteReviewScopes,
  adoptedReview,
  acceptSourceReview,
  passedChecks,
} from './harness-review-exec.mjs';
import { requestRepair, markStaleFindings, prunePostRepairReviews } from './harness-repair.mjs';
import { checkedGate, currentReviewRoute, statusReport } from './harness-status.mjs';

export { privateDirectory } from './state-directory.mjs';
export {
  accountExecution,
  saveTask,
  checkpointLocation,
  readTaskSnapshot,
  recordTaskAuthority,
  loadTask,
  createTask,
} from './harness-checkpoint.mjs';
export { markStaleFindings, prunePostRepairReviews } from './harness-repair.mjs';
export { CONTRACT_EVIDENCE_PREFIX, MAX_CONTRACT_EVIDENCE } from './contract-evidence.mjs';
export { RED_BEFORE_GREEN_PREFIX, RED_ACCEPTED } from './regression-evidence.mjs';
export { discover, readPolicy } from './discovery.mjs';
export { normalizeExecutionAdapter, resolveExecutionOptions } from './execution-options.mjs';
export {
  architectureFiles,
  buildReviewJobs,
  inlineFits,
  INLINE_BUDGET,
  isHighRiskReviewJob,
  prioritizePendingScopes,
  repairCallReserve,
  reviewBudgetPlan,
  sourceBatches,
  targetedRepairJobs,
  visualCallCountForPolicy,
  withSecondOpinions,
} from './review-planner.mjs';
export { expectedCallTokens, stageKey, unknownUsageSummary } from './task-budget.mjs';
export { failureKey, focusedRetryNote, stalledFindings, selectRepairBatch } from './repair-loop.mjs';
export { assertTaskPolicy };
export { parseReview };
export { QUOTA_RECHECK_MS, QUOTA_RECHECK_EXHAUSTED, quotaRole, roleOptions, verifiedLiveReset };
export { adoptLegacyKeys, inspectSavedProcessLogs };
export {
  journeyBudgetText,
  missingJourneyWork,
  repairPromptBatch,
  failingCheckNote,
  estimatedRepairReviewJobs,
  repairReviewReserve,
  ownAddedRegressions,
};
export { visualReviewers, earlierVisualFindings };
export { statusReport };

const riskTier = (job, repair, retry = true) =>
  repair ||
  ['architecture', 'repair-plan', 'comprehensive', 'visual-diagnosis'].includes(job.kind) ||
  (retry && job.attempts > 0) ||
  job.files.some(f => /(?:auth|security|crypto|harness|agents\.mjs|process\.mjs)/i.test(f))
    ? 'deep'
    : job.kind !== 'visual' && job.files.every(f => /\.(?:md|txt|json|ya?ml)$/.test(f))
      ? 'fast'
      : 'standard';
/** The options a call runs with. Independent review calls (source, architecture, security, visual review) use
 * the configured reviewer; repair, edit proposals and visual diagnosis are the agent's own work. */
function callOptions(state, job, readOnly) {
  return callOptionsFor(state.options, job, readOnly);
}
/** A saved quota pin lives in agent-writable task.json (F1 review C). It is honoured only when its model and effort are the route the
 * current policy gives this job, at its first-attempt tier or its retry tier; any other pin (a weaker model, a lower tier) is ignored. */
const quotaPinned = (state, job, repair = false) => {
  const pin = job.quotaRoute;
  const opts = callOptions(state, job, !repair);
  if (!(
    pin?.adapter === opts.adapter &&
    pin.modelsHash === hash(opts.models ?? {}) &&
    pin.purpose === (job.purpose ?? null)
  ))
    return false;
  return [riskTier(job, repair, false), riskTier(job, repair, true)].some(risk => {
    const r = tierProfile(opts, risk);
    return (r.model ?? null) === (pin.model ?? null) && (r.effort ?? null) === (pin.effort ?? null);
  });
};
/** A job retried after an earlier attempt moves to the deep tier (route). The tier is unchanged; the change of
 * profile is returned here so it is recorded instead of silent. A quota-pinned route keeps its saved profile and is no escalation.
 * With an explicit --model/--effort every tier resolves to that profile (tierProfile), so a retry keeps it: the explicit selection
 * wins over the deep-tier default effort, and a retry whose model and effort are unchanged is not an escalation. Only an explicit
 * --deep-model/--deep-effort (or a tier default the selection leaves open) can change the profile of a retry. */
function retryEscalation(state, job, repair = false) {
  if (quotaPinned(state, job, repair) || !(job.attempts > 0)) return null;
  const base = riskTier(job, repair, false);
  if (base === 'deep') return null;
  const opts = callOptions(state, job, !repair),
    from = tierProfile(opts, base),
    to = tierProfile(opts, 'deep');
  if ((from.model ?? null) === (to.model ?? null) && (from.effort ?? null) === (to.effort ?? null)) return null;
  return { from: base, to: 'deep', reason: 'retry', attempt: job.attempts + 1 };
}
function route(state, job, repair = false) {
  const pin = job.quotaRoute;
  if (quotaPinned(state, job, repair)) return { model: pin.model, effort: pin.effort, tier: pin.tier };
  return tierProfile(callOptions(state, job, !repair), riskTier(job, repair));
}
function usage(state, result, sessionId, adapter = state.options.adapter) {
  accumulateUsage(state.usage, result, { adapter, sessionId: result.sessionId || sessionId });
}
async function invoke(
  state,
  job,
  prompt,
  invokeAgent,
  readOnly,
  deadline,
  imageInputs,
  apiThrottleEpisode,
  now = Date.now,
) {
  if (processRecoveryStopped(state)) return { status: 'blocked', providerInvoked: false, reason: state.stopReason };
  if (userStopped(state)) return { status: 'cancelled', reason: 'User stopped before agent dispatch' };
  // Prompt preparation can take long enough to cross the wall-time deadline; never dispatch past a budget.
  const expected = expectedCallTokens(state, job, readOnly),
    dispatchBudget = budget(state, deadline, expected, state, now);
  if (dispatchBudget)
    return {
      status: 'blocked',
      providerInvoked: false,
      reason: dispatchBudget,
      text: '',
      usage: null,
      sessionId: job.sessionId ?? null,
    };
  const opts = callOptions(state, job, readOnly),
    adapter = opts.adapter,
    modelsHash = hash(opts.models ?? {}),
    role = quotaRole(state, job, readOnly);
  const roleWait = activeRoleWait(state, role, Date.now());
  if (roleWait) {
    syncTopLevelQuotaWait(state, role);
    return {
      status: 'quota',
      providerInvoked: false,
      reason: roleWait.reason || 'quota_wait_active',
      retryAt: roleWait.retryAt,
      role,
      adapter: roleWait.adapter,
      text: '',
      usage: null,
      sessionId: job.sessionId ?? null,
    };
  }
  if (quotaProfileUnavailable(state, job, opts))
    return {
      status: 'blocked',
      providerInvoked: false,
      reason: 'quota_profile_unavailable',
      text: '',
      usage: null,
      sessionId: job.sessionId ?? null,
    };
  const waitAtDispatch = state.quotaWaits?.[role]?.retryAt;
  const selected = route(state, job, !readOnly),
    escalation = retryEscalation(state, job, !readOnly),
    stage = stageKey(job, readOnly);
  // Provider session IDs are opaque: an identical UUID format does not make
  // one provider's conversation resumable by another provider.
  if (job.sessionAdapter !== adapter || job.sessionPurpose !== job.purpose) delete job.sessionId;
  // A completed read-only job runs again only after its evidence went stale. Resuming it replayed the old snapshots and reasoning:
  // such calls answered in seconds with session-cumulative usage. Quota-interrupted work still resumes.
  // A read-only call stopped at its time limit also starts fresh: resuming it would send the whole prompt again into a session that
  // already holds it, and its cumulative usage would mix both calls.
  if (readOnly && (job.lastOutcomeStatus === 'completed' || job.lastOutcomeReason === 'timeout')) delete job.sessionId;
  job.sessionAdapter = adapter;
  job.sessionPurpose = job.purpose;
  const resumedSession = job.sessionId ?? null;
  // The limit is saved with the in-flight record: a resume after a crash charges a dead call at most this long (accountExecution).
  // The per-call limit follows the call kind and prompt size (call-timeout.mjs); a job whose previous attempt timed out gets at least
  // twice that limit. --call-timeout-seconds replaces the sizing; the remaining active-minute budget bounds every limit.
  const callPromptBytes = Buffer.byteLength(String(prompt ?? ''));
  const limit = callTimeoutMs({
    adapter,
    baseMs: state.options.timeoutMs,
    explicitMs: state.options.callTimeoutMs,
    kind: callKind(job, readOnly),
    tier: selected.tier,
    promptBytes: callPromptBytes,
    previousTimeoutMs: job.lastOutcomeReason === 'timeout' ? job.timedOutMs : undefined,
    remainingMs: deadline - now(),
  });
  const dispatchId = randomUUID(),
    dispatchedAt = Date.now();
  state.inFlight ??= {};
  state.inFlight[dispatchId] = {
    jobId: job.id,
    adapter,
    startedAt: new Date(dispatchedAt).toISOString(),
    stage,
    timeoutMs: limit.timeoutMs,
  };
  state.calls++;
  job.attempts = (job.attempts || 0) + 1;
  event(state, 'agent-dispatched', {
    job: job.id,
    readOnly,
    route: selected,
    transport: job.lastReviewTransport ?? null,
  });
  await saveTask(state);
  if (userStopped(state) || processRecoveryStopped(state)) {
    delete state.inFlight[dispatchId];
    state.calls--;
    job.attempts--;
    event(state, 'agent-dispatch-cancelled', { job: job.id });
    await saveTask(state);
    return { status: 'cancelled', reason: state.stopReason || 'User stopped before agent dispatch' };
  }
  const persistedBudget = budget({ ...state, calls: Math.max(0, state.calls - 1) }, deadline, expected, state, now);
  if (persistedBudget) {
    delete state.inFlight[dispatchId];
    state.calls--;
    job.attempts--;
    event(state, 'agent-dispatch-cancelled', { job: job.id, reason: persistedBudget });
    await saveTask(state);
    return {
      status: 'blocked',
      providerInvoked: false,
      reason: persistedBudget,
      text: '',
      usage: null,
      sessionId: job.sessionId ?? null,
    };
  }
  if (escalation) event(state, 'route-escalated', { job: job.id, ...escalation });
  const throttleDeadlineAtDispatch = apiThrottleEpisode ? apiThrottleEpisode.deadlineAtStart : state.retryAt,
    timeoutMs = limit.timeoutMs;
  let result;
  try {
    result = await invokeAgent({
      adapter,
      ...(opts !== state.options && adapter !== state.options.adapter && opts.clientMode
        ? { clientMode: opts.clientMode }
        : {}),
      root: state.root,
      prompt,
      readOnly,
      ...(!readOnly
        ? {
            protectedPaths: job.protectedPaths,
            ...(job.requiredChecksFile ? { requiredChecksFile: job.requiredChecksFile } : {}),
          }
        : {}),
      purpose: job.purpose,
      imageInputs,
      ...(readOnly && job.unsuppliedReview ? { readFiles: true } : {}),
      ...(job.reviewObjectives ? { reviewObjectives: job.reviewObjectives } : {}),
      ...(readOnly && job.contractItems?.length ? { hasContract: true } : {}),
      ...selected,
      ...(adapter === 'api' ? { apiEndpoint: state.options.apiEndpoint } : {}),
      sessionId: job.sessionId,
      timeoutMs,
      ...(adapter === 'claude' ? { maxBudgetUsd: state.options.maxBudgetUsd } : {}),
      onSession: async id => {
        job.sessionId = id;
        job.sessionAdapter = adapter;
        await saveTask(state);
      },
    });
  } catch (error) {
    delete state.inFlight[dispatchId];
    state.usage.unknownCalls++;
    state.usage.lastUnknownReason = 'Provider invocation failed before final telemetry';
    noteUnknownUsage(state, stage);
    const receipt = rememberProcessTermination(state, error, {
      origin: 'provider',
      jobId: job.id,
      stage,
      readOnly,
      dispatchId,
    });
    // The provider error wins: a checkpoint lock must not replace it or skip the termination log. The lock is attached for diagnosis.
    let checkpointError = null;
    const persist = async () => {
      try {
        await saveTask(state);
      } catch (saveError) {
        if (saveError?.code !== 'CHALKO_CHECKPOINT_REPLACE') throw saveError;
        checkpointError ??= saveError;
      }
    };
    await persist();
    if (receipt) {
      Object.assign(
        receipt,
        await log(state, job.id, { status: 'failed', reason: error.message, termination: error.termination }),
      );
      await persist();
    }
    if (checkpointError && error && typeof error === 'object') error.checkpointSaveError = checkpointError;
    throw error;
  }
  delete state.inFlight[dispatchId];
  const terminationReceipt = rememberProcessTermination(state, result, {
    origin: 'provider',
    jobId: job.id,
    stage,
    readOnly,
    dispatchId,
  });
  if (terminationReceipt) await saveTask(state);
  if (
    adapter === 'api' &&
    result.status === 'quota' &&
    ['api_throttle_backoff', 'api_rate_limit'].includes(result.reason)
  ) {
    const providerDeadline = Date.parse(result.retryAt);
    if (apiThrottleEpisode?.backoffUntil) {
      const sharedDeadline = Date.parse(apiThrottleEpisode.backoffUntil);
      result = {
        ...result,
        retryAt: new Date(
          Math.max(Number.isFinite(providerDeadline) ? providerDeadline : 0, sharedDeadline),
        ).toISOString(),
      };
    } else {
      const attempt = state.apiThrottleRetries ?? 0,
        delay = API_THROTTLE_BACKOFF_MS[attempt];
      if (delay === undefined) result = { ...result, status: 'blocked', reason: 'api_throttle_retry_budget_reached' };
      else {
        const retryAt = new Date(
          Math.max(
            Number.isFinite(providerDeadline) ? providerDeadline : 0,
            result.reason === 'api_throttle_backoff' ? Date.now() + delay : 0,
          ),
        ).toISOString();
        state.apiThrottleRetries = attempt + 1;
        if (apiThrottleEpisode) apiThrottleEpisode.backoffUntil = retryAt;
        result = { ...result, retryAt };
        event(state, 'api-throttle-backoff', { attempt: attempt + 1, retryAt });
      }
    }
  }
  // Reset after successful recovery, while retaining a newer wait set by a parallel result.
  else if (adapter === 'api' && result.status === 'completed' && state.retryAt === throttleDeadlineAtDispatch)
    delete state.apiThrottleRetries;
  job.lastOutcomeStatus = result.status;
  job.lastOutcomeReason = result.status === 'completed' ? null : (result.reason ?? null);
  let usageKnown = true,
    recovered = null;
  if (result.providerInvoked === false) {
    state.calls--;
    job.attempts--;
    event(state, 'provider-preflight-stopped', { job: job.id, reason: result.reason });
  } else {
    const before = usedTokens(state),
      counters = stageCounters(state),
      promptBytes = callPromptBytes,
      inlineContextBytes = Number(job?.lastReviewTransport?.providedInlineBytes ?? 0) || 0,
      files = Array.isArray(job.files) ? job.files : [];
    if (!terminationReceipt) {
      recovered = await recoverTimedOutUsage(state, job, stage, result, { dispatchedAt, resumedSession, adapter });
      if (recovered) result = { ...result, usage: recovered.usage };
    }
    usage(state, result, job.sessionId, adapter);
    recordStageUsage(state, job, readOnly, counters, { promptBytes, inlineContextBytes, fileCount: files.length });
    if (!state.usage.unknownCalls) recordCallCost(state, job, readOnly, usedTokens(state) - before);
    // Each call is traceable to its owned files, route, the context it was given and its split token breakdown.
    const after = stageCounters(state),
      callUnknown = after.unknownCalls > counters.unknownCalls;
    usageKnown = !callUnknown;
    if (callUnknown) noteUnknownUsage(state, stage, after.unknownCalls - counters.unknownCalls);
    else if (recovered) {
      state.usage.recoveredCalls = (state.usage.recoveredCalls ?? 0) + 1;
      if (recovered.bounded)
        state.usage.recoveredAllowanceTokens = (state.usage.recoveredAllowanceTokens ?? 0) + recovered.allowanceTokens;
      else state.usage.unboundedRecoveredCalls = (state.usage.unboundedRecoveredCalls ?? 0) + 1;
    }
    const tokenBreakdown = callUnknown
      ? null
      : {
          inputTokens: after.inputTokens - counters.inputTokens,
          cachedInputTokens: after.cachedInputTokens - counters.cachedInputTokens,
          cacheWriteInputTokens: after.cacheWriteInputTokens - counters.cacheWriteInputTokens,
          outputTokens: after.outputTokens - counters.outputTokens,
          totalBudgetTokens: after.totalBudgetTokens - counters.totalBudgetTokens,
        };
    (state.callLedger ??= []).push({
      at: new Date().toISOString(),
      job: job.id,
      stage,
      readOnly,
      adapter,
      role: isProducerCall(job, readOnly) ? 'agent' : 'reviewer',
      ...(job.secondOpinion === true && !isProducerCall(job, readOnly) ? { secondOpinion: true, quotaRole: role } : {}),
      files: files.slice(0, 40),
      fileCount: files.length,
      route: {
        model: selected.model ?? null,
        effort: selected.effort ?? null,
        tier: selected.tier,
        ...(escalation ? { escalatedFrom: escalation.from, escalation: escalation.reason } : {}),
      },
      promptBytes,
      inlineContextBytes,
      images: imageInputs?.length ?? 0,
      timeoutMs,
      timeoutBasis: limit.basis,
      status: result.status,
      tokens: tokenBreakdown?.totalBudgetTokens ?? null,
      tokenBreakdown,
      usageSource: callUnknown ? 'unknown' : recovered ? 'provider_reported_recovered' : 'provider_reported',
      ...(recovered && !callUnknown ? { allowanceTokens: recovered.allowanceTokens } : {}),
    });
    state.callLedger = state.callLedger.slice(-200);
  }
  job.sessionId = result.sessionId || job.sessionId;
  if (result.status === 'completed') {
    delete job.quotaRoute;
    delete job.quotaProfileUnavailable;
    delete job.quotaPolicyOverrideHash;
    clearRoleQuotaOnSuccess(state, role, waitAtDispatch);
  }
  settleQuotaEpisodes(state, {
    job,
    result,
    dispatchedAt,
    route: selected,
    synthetic: invokeAgent !== runAgent,
    adapter,
    modelsHash,
  });
  if (result.status === 'quota') {
    job.quotaRoute = {
      adapter,
      modelsHash,
      purpose: job.purpose ?? null,
      model: selected.model,
      effort: selected.effort,
      tier: selected.tier,
    };
    const checkedAt = Date.now(),
      providerRetryAt = Date.parse(result.retryAt),
      stale = Number.isFinite(providerRetryAt) && providerRetryAt <= checkedAt;
    if (stale)
      event(state, 'quota-reset-stale', {
        job: job.id,
        role,
        adapter,
        providerRetryAt: result.retryAt,
        reason: result.reason ?? null,
      });
    const wait = recordQuotaWait(state, result.retryAt, {
      role,
      adapter,
      reason: result.reason ?? null,
      now: checkedAt,
    });
    recordQuotaEpisode(state, {
      job,
      stage,
      result,
      wait,
      stale,
      route: selected,
      synthetic: invokeAgent !== runAgent,
      adapter,
      modelsHash,
      role,
    });
    if (wait === 'exhausted') result = { ...result, status: 'blocked', reason: QUOTA_RECHECK_EXHAUSTED };
    else if (wait === 'recheck')
      event(state, 'quota-recheck-scheduled', {
        role,
        adapter,
        attempt: state.quotaWaits[role].quotaRechecks,
        checkAt: state.quotaWaits[role].retryAt,
        reason: result.reason ?? null,
      });
  }
  // A timeout is a typed state, not only a reason string.
  if (result.reason === 'timeout' && result.status !== 'completed') {
    job.timedOutMs = timeoutMs;
    event(state, 'provider-timeout', {
      job: job.id,
      stage,
      readOnly,
      timeoutMs,
      timeoutBasis: limit.basis,
      providerInvoked: result.providerInvoked !== false,
      attempt: job.attempts,
      usageKnown,
    });
    if (!terminationReceipt) {
      const jobs = state.stopDetail?.kind === 'timeout' ? state.stopDetail.jobs : [];
      state.stopDetail = {
        kind: 'timeout',
        reason: 'timeout',
        jobs: [...new Set([...jobs, job.id])].slice(0, 20),
        stage,
        adapter,
        timeoutMs,
        timeoutBasis: limit.basis,
        usageKnown,
        ...(recovered && usageKnown ? { usageSource: 'provider_reported_recovered' } : {}),
        at: new Date().toISOString(),
      };
    }
  } else if (result.status === 'completed') delete job.timedOutMs;
  await saveTask(state);
  const binding = {
    id: dispatchId,
    taskId: state.id,
    jobId: job.id,
    scopeHash: job.scopeHash,
    revision: state.revision,
    adapter,
    modelsHash,
    readOnly,
    route: selected,
  };
  const executed = await log(state, job.id, {
    ...result,
    prompt: undefined,
    invocation: binding,
    reviewTransport: job.lastReviewTransport ?? null,
    purpose: job.purpose ?? null,
  });
  // A completed source review is recorded with its log at once, so a crash before its parallel group settles
  // leaves evidence the resume can adopt (adoptedReview) instead of dispatching the job again.
  if (readOnly && !terminationReceipt && result.status === 'completed' && state.reviewJobs?.includes(job)) {
    job.completedLog = await sealed(state, { ...executed, ...binding, route: selected, at: new Date().toISOString() });
    await saveTask(state);
  }
  if (terminationReceipt) {
    Object.assign(terminationReceipt, executed);
    processRecoveryStopped(state);
    await saveTask(state);
  }
  return {
    ...result,
    ...executed,
    route: selected,
    usageKnown,
    timeoutMs,
    timeoutBasis: limit.basis,
    ...(terminationReceipt ? { status: 'blocked', reason: PROCESS_RECOVERY_REASON } : {}),
  };
}
/** runTask dependencies for usage recovery, per running task: the Codex sessions folder and the reader (tests inject both). */
const usageRecovery = new WeakMap();
const completeUsage = (usage, adapter) => normalizeUsage(usage, { adapter })?.accountingStatus === 'complete';
/** A Codex call that ended without final usage (stopped at its time limit, or failed after the session started) may still have its
 * usage in the session's own rollout log (codex-session-usage.mjs). Only that session's log is read, after the process was stopped and
 * its termination confirmed. Recovered counters are provider-reported (source provider_reported_recovered) through the last logged
 * request; a request still running at the stop is not in the log, so the last logged request's size is charged once more as an
 * allowance (usage.recoveredAllowanceTokens, counted against --max-tokens). A session resumed by this call reports its whole cumulative
 * spend, earlier calls included: an overcount, never a gap. Without a usable log the usage stays unknown and the existing stops apply. */
async function recoverTimedOutUsage(
  state,
  job,
  stage,
  result,
  { dispatchedAt, resumedSession, adapter = state.options.adapter },
) {
  if (adapter !== 'codex' || result.status === 'completed' || completeUsage(result.usage, 'codex')) return null;
  const sessionId = result.sessionId || job.sessionId,
    deps = usageRecovery.get(state);
  if (typeof sessionId !== 'string' || !deps) return null;
  let found;
  try {
    found = await deps.recover({
      sessionId,
      sessionsDir: deps.sessionsDir,
      startedAt: dispatchedAt,
      finishedAt: Date.now(),
    });
  } catch {
    found = { status: 'unavailable', reason: 'recovery_failed' };
  }
  // Review fix 1: the last logged request is a floor, not a bound. The unlogged request is charged at twice the logged
  // model_context_window: the window bounds its input, and its output is bounded again by the window, since for several models the
  // window covers input only and output is extra (and Codex may report a reduced effective window). This is a conservative bound
  // resting on that assumption, not a provider guarantee. Without a valid window the usage cannot be bounded and stays unknown under a
  // token cap. Without a cap it is recorded for reporting and marked unbounded (a cap added on resume treats it as unknown).
  const bound =
    Number.isSafeInteger(found?.contextWindow) &&
    found.contextWindow > 0 &&
    Number.isSafeInteger(2 * found.contextWindow)
      ? 2 * found.contextWindow
      : null;
  if (found?.status === 'recovered' && bound === null && state.options.maxTokens)
    found = { status: 'unavailable', reason: 'no_request_bound' };
  if (found?.status !== 'recovered' || !completeUsage(found.usage, 'codex')) {
    event(state, 'provider-usage-unrecovered', {
      job: job.id,
      stage,
      sessionId,
      reason: String(found?.reason ?? 'unavailable').slice(0, 80),
    });
    return null;
  }
  const includesEarlierTurns = resumedSession !== null && resumedSession === sessionId;
  event(state, 'provider-usage-recovered', {
    job: job.id,
    stage,
    sessionId,
    source: 'provider_reported_recovered',
    file: found.file ?? null,
    totalBudgetTokens: found.usage.totalBudgetTokens,
    allowanceTokens: bound ?? 0,
    bounded: bound !== null,
    includesEarlierTurns,
  });
  return {
    usage: { ...found.usage, source: 'provider_reported_recovered' },
    allowanceTokens: bound ?? 0,
    bounded: bound !== null,
    includesEarlierTurns,
  };
}
/** A read-only call that timed out is dispatched once more in the same run when its usage is known (reported or recovered), the
 * adapter's limits are sized (SIZED_ADAPTERS) and not fixed by --call-timeout-seconds, and the remaining active time exceeds the
 * limit that expired; the retry gets at least twice that limit (callTimeoutMs). Unknown usage is never retried automatically. */
function timeoutRetry(state, job, result, deadline, now = Date.now) {
  if (
    result?.reason !== 'timeout' ||
    result.status === 'completed' ||
    result.providerInvoked === false ||
    result.usageKnown !== true
  )
    return false;
  if (
    !SIZED_ADAPTERS.includes(callOptions(state, job, true).adapter) ||
    Number.isSafeInteger(state.options.callTimeoutMs) ||
    processRecoveryStopped(state) ||
    userStopped(state)
  )
    return false;
  if (
    !state.execution?.id ||
    job.timeoutRetryRun === state.execution.id ||
    !(deadline - now() > (job.timedOutMs ?? Infinity))
  )
    return false;
  if (state.calls >= Math.max(0, state.options.maxAgentCalls - (state.options.smokeCalls ?? 0))) return false;
  job.timeoutRetryRun = state.execution.id;
  event(state, 'provider-timeout-retry', { job: job.id, previousTimeoutMs: job.timedOutMs });
  return true;
}
export async function runTask(state, deps = {}) {
  state.options = checkedOptions(state.options);
  // CLI, hooks and API callers share the same unresolved process-recovery barrier.
  const recovery = await supervisorRecoveryBlock(state.root, { taskId: state.id });
  if (recovery || interruptionUnresolved(state.interruption)) {
    state.status = 'blocked';
    state.stopReason =
      recovery?.reason ??
      'Process termination remains unconfirmed; inspect owned processes and descendants, then use chalko resume --reconcile from a trusted interactive terminal.';
    state.stopDetail = {
      kind: recovery?.kind ?? 'process_termination_unconfirmed',
      reason: state.stopReason,
      at: new Date().toISOString(),
    };
    await saveTask(state);
    return state;
  }
  initializeUsage(state.usage, { adapter: state.options.adapter });
  state.execution = {
    id: randomUUID(),
    startedAt: new Date().toISOString(),
    initialActiveMs: state.activeMs || 0,
    remainingMs: Math.max(0, state.options.maxMinutes * 60000 - (state.activeMs || 0)),
  };
  await saveTask(state);
  try {
    return await executeTask(state, deps);
  } catch (error) {
    if (error.code !== 'invalid_product_journey') throw error;
    const providerStatus = state.active?.lastOutcomeStatus,
      sessionId = state.active?.sessionId;
    state.discoveryFailure = {
      code: error.code,
      path: error.path,
      reason: error.message,
      phase: state.pendingMutation ? 'post-repair' : 'pre-execution',
      at: new Date().toISOString(),
    };
    recordInterruptedRepair(state);
    const repair = state.repairs.at(-1);
    if (repair && repair.attemptId === state.mutationAttempt?.id)
      Object.assign(repair, { providerStatus, sessionId, discoveryFailure: state.discoveryFailure });
    state.status = 'blocked';
    state.stopReason = 'Validation discovery blocked: ' + error.message;
    state.active = null;
    state.gate = {
      status: 'Blocked',
      reasons: [state.stopReason, 'Current checks and review coverage are unavailable.'],
      revision: await fingerprint(state.root),
      scope: 'Invalid declared journey input; historical evidence does not establish completion.',
    };
    event(state, 'discovery-blocked', state.discoveryFailure);
    return state;
  } finally {
    accountExecution(state);
    await saveTask(state);
  }
}
async function executeTask(
  state,
  {
    executeCheck = runValidationCommand,
    invokeAgent = runAgent,
    applyEdits = applyRepairPlan,
    codexSessionsDir,
    recoverSessionUsage = recoverCodexSessionUsage,
    now = Date.now,
  } = {},
) {
  usageRecovery.set(state, {
    sessionsDir: codexSessionsDir ?? defaultCodexSessionsDir(),
    recover: recoverSessionUsage,
  });
  const baselineAttempts = new Map();
  if (state.origin !== 'gate') {
    const ownerAccepted = await readAccepted(state.root);
    if (ownerAccepted.length) state.accepted = ownerAccepted;
    else delete state.accepted;
  }
  const deadline = now() + Math.max(0, state.options.maxMinutes * 60000 - (state.activeMs || 0));
  await inspectSavedProcessLogs(state);
  if (processRecoveryStopped(state)) {
    await saveTask(state);
    return state;
  }
  const instructions = await skill(state.root);
  state.skillHash = hash(instructions);
  if (state.pendingMutation) {
    state.status = 'blocked';
    state.stopReason = 'Interrupted mutation requires explicit --reconcile';
    await saveTask(state);
    return state;
  }
  if (state.status === 'paused') return state;
  // The owner evidence key (created on first use, rotated when possibly exposed) must be usable before saved evidence is judged or new
  // evidence is sealed. A key that cannot be read blocks the task: no saved evidence counts and nothing is reused or Verified.
  try {
    await loadEvidenceKey(state.root, { create: true, refresh: true });
  } catch (error) {
    state.status = 'blocked';
    state.stopReason = EVIDENCE_KEY_UNAVAILABLE + String(error?.message ?? error).slice(0, 200);
    state.active = null;
    event(state, 'evidence-key-unavailable', { reason: String(error?.message ?? error).slice(0, 200) });
    state.gate = await checkedGate(state, state.revision, state.manifest).catch(() => null);
    await saveTask(state);
    return state;
  }
  const rotated = takeKeyRotation(state.root);
  if (rotated) {
    state.evidenceKeyRotation = { at: new Date().toISOString(), reason: rotated };
    event(state, 'evidence-key-rotated', { reason: rotated });
  }
  const restored = await sealedOpenFindingGaps(state, { restore: true });
  if (restored.length) state.findingRestoration = { at: new Date().toISOString(), ids: restored.slice(0, 40) };
  const quotaNow = Date.now(),
    waits = reconcileQuotaWaits(state, { mutate: true, now: quotaNow });
  for (const role of QUOTA_ROLES) {
    const slot = waits[role];
    if (!slot || !slotHasWait(slot)) continue;
    const quotaDeadline = Date.parse(slot.retryAt);
    if (!Number.isFinite(quotaDeadline)) {
      state.status = 'blocked';
      state.stopReason = 'Saved quota wait has no valid reset deadline; inspect provider metadata before resuming';
      await saveTask(state);
      return state;
    }
    // An elapsed wait is over for this role; job models and provider sessions stay selected for the resumed work.
    // An elapsed access check is not a known reset: the next dispatch is the check, and quotaRechecks stays until a call for that role completes.
    if (quotaDeadline <= quotaNow) {
      event(state, slot.retryAtSource === 'recheck' ? 'quota-access-check-due' : 'quota-wait-elapsed', {
        role,
        adapter: slot.adapter,
        retryAt: slot.retryAt,
        ...(slot.retryAtSource === 'recheck' ? { attempt: slot.quotaRechecks } : {}),
      });
      delete slot.retryAt;
      delete slot.resumeAfterQuota;
      delete slot.retryAtSource;
      delete slot.reason;
      if (!(Number.isInteger(slot.quotaRechecks) && slot.quotaRechecks > 0)) delete waits[role];
    }
  }
  if (!Object.keys(waits).length) delete state.quotaWaits;
  const agentWait = activeRoleWait(state, 'agent', quotaNow),
    reviewerWait = hasReviewerRole(state) ? activeRoleWait(state, 'reviewer', quotaNow) : null;
  if (!hasReviewerRole(state)) {
    if (parkIfRoleWaiting(state, 'agent', quotaNow)) {
      await saveTask(state);
      return state;
    }
    clearTopLevelQuotaWait(state, {
      keepRechecks:
        Number.isInteger(state.quotaWaits?.agent?.quotaRechecks) && state.quotaWaits.agent.quotaRechecks > 0,
    });
  } else if (agentWait && reviewerWait) {
    const blocking = Date.parse(agentWait.retryAt) <= Date.parse(reviewerWait.retryAt) ? 'agent' : 'reviewer';
    parkIfRoleWaiting(state, blocking, quotaNow);
    await saveTask(state);
    return state;
  } else {
    clearTopLevelQuotaWait(state);
  }
  state.stopReason = null;
  delete state.stopDetail;
  // Resume always rediscovers trusted root/commands. A source change invalidates command evidence.
  const previousManifest = state.manifest;
  state.manifest = await discover(state.root);
  if (
    (state.options.adapter === 'opencode' || (state.options.adapter === 'antigravity' && !state.options.checksOnly)) &&
    state.manifest.visualReview &&
    !state.options.visualReviewAdapter
  ) {
    state.status = 'blocked';
    state.stopReason =
      (state.options.adapter === 'antigravity' ? 'Antigravity ACP' : 'OpenCode') +
      ' does not support the declared visualReview criteria; use a visual-capable adapter';
    await saveTask(state);
    return state;
  }
  const uxError = uxPolicyError(state.mode, state.options, state.manifest);
  if (uxError) {
    state.status = 'blocked';
    state.stopReason = uxError;
    await saveTask(state);
    return state;
  }
  if (userStopped(state)) return state;
  const revised = state.revision !== state.manifest.revision;
  state.revision = state.manifest.revision;
  if (!state.manifest.files.length) {
    state.reviewJobs = [];
    state.active = null;
    state.status = 'needs_review';
    state.stopReason =
      'No reviewable repository files discovered; inspect the selected folder, exclusions and Git ignore rules';
    state.gate = await checkedGate(state, state.revision, state.manifest);
    await saveTask(state);
    return state;
  }
  const criteriaContext = await readReviewCriteria(state);
  const priorJobs = state.reviewJobs;
  state.reviewJobs = planReviewJobs(state.options, state.manifest, hash(instructions), {
    reviewSupport: scopeRecheckSupport(state),
  }).map(j => {
    const reviewAdapter = jobReviewerOptions(state.options, j).adapter;
    const prior = priorJobs.find(p => p.id === j.id && sameScope(p.scopeHash, j)),
      sameAdapter = prior?.sessionAdapter === reviewAdapter;
    return {
      ...j,
      lastOutcomeStatus: sameAdapter ? prior.lastOutcomeStatus : undefined,
      completedLog: sameAdapter ? prior.completedLog : undefined,
      sessionId: sameAdapter ? prior.sessionId : undefined,
      sessionAdapter: sameAdapter ? prior.sessionAdapter : undefined,
      sessionPurpose: sameAdapter ? prior.sessionPurpose : undefined,
      quotaRoute: sameAdapter ? prior.quotaRoute : undefined,
      quotaProfileUnavailable:
        prior?.quotaProfileUnavailable?.adapter === reviewAdapter ? prior.quotaProfileUnavailable : undefined,
      quotaPolicyOverrideHash:
        prior?.quotaProfileUnavailable?.adapter === reviewAdapter ? prior.quotaPolicyOverrideHash : undefined,
      attempts: prior?.attempts || 0,
      nativeReviewRequired: prior?.nativeReviewRequired === true,
      contextRequestReason: prior?.contextRequestReason,
      formatRetryScope: prior?.formatRetryScope,
      formatRetryReason: prior?.formatRetryReason,
    };
  });
  state.status = 'running';
  state.stopReason = null;
  adoptLegacyKeys(state);
  if (revised) markStaleFindings(state, priorJobs, { priorManifest: previousManifest });
  updateUnavailableSourceFindings(state, previousManifest);
  await activateScopeRechecks(state);
  const sourceVerdicts = new Map();
  for (const finding of state.findings.filter(isCurrentSourceResolution)) {
    if (
      !(await validCurrentSourceResolution(
        state,
        finding,
        state.manifest,
        state.reviewJobs,
        r => validLog(state, r),
        sourceVerdicts,
      ))
    ) {
      finding.status = finding.sourceTransition?.jobId ? 'pending_verification' : 'open';
      delete finding.resolution;
    }
  }
  // A findings-bearing report is a reusable observation, never clean evidence.
  // Keep only current scopes; source/policy changes or repair verification still
  // invalidate affected observations, including findings that must be rechecked.
  // A source finding pending verification drops the reviews asked for its verdict (sourceFindingsForReview): the scope that reported it
  // and the source scope holding its file. A scope that only read the file as context keeps its review; re-running it never
  // judged the finding (for example a scope that had read a file as context and was re-reviewed for nothing).
  const priorReviews = state.reviews;
  state.reviews = (
    await Promise.all(
      state.reviews.map(async r => {
        const job = state.reviewJobs.find(j => j.id === r.jobId && j.scopeHash === r.scopeHash);
        // A review run on the pre-fix route that the current routing no longer gives its tier (an earlier routing bug) is
        // reviewed again once with the current route; the sealed record stays in the logs.
        if (job && !currentReviewRoute(jobReviewerOptions(state.options, job), job, r)) {
          event(state, 'route-mismatch-rereview', {
            jobId: r.jobId,
            route: r.route ?? null,
            current: currentRouteFor(jobReviewerOptions(state.options, job), r.route),
          });
          return null;
        }
        const pendingSourceIds = new Set(
          state.findings.filter(f => isSourceFinding(f) && f.status === 'pending_verification').map(f => f.id),
        );
        return job &&
          coversReviewJob(job, r) &&
          !r.findings?.some(id => pendingSourceIds.has(id)) &&
          !state.findings.some(
            f =>
              isSourceFinding(f) &&
              f.status === 'pending_verification' &&
              (f.jobId === r.jobId || f.sourceTransition?.jobId === r.jobId || job.files.includes(f.path)),
          ) &&
          (await validLog(state, r))
          ? r
          : null;
      }),
    )
  ).filter(Boolean);
  for (const r of priorReviews)
    if (!state.reviews.includes(r) && state.reviewJobs.some(j => j.id === r.jobId && j.scopeHash === r.scopeHash)) {
      const seal = await evidenceSeal(state, r);
      if (seal !== 'valid') event(state, 'evidence-not-reused', { kind: 'review', id: r.jobId, seal });
    }
  await saveTask(state);
  const fixing = state.mode === 'fix' && !state.options.checksOnly;
  for (;;) {
    if (!(await checkAll(state, executeCheck, deadline, now))) return state;
    // A failed capture would stop the visual phase; attribute required-check regressions to a pending UI/UX application first.
    if (fixing && settleApplications(state, null, passedChecks(state)).length) await saveTask(state);
    if (!state.options.checksOnly) {
      const adoptedPending = [];
      for (const job of state.reviewJobs) {
        if (state.reviews.some(r => r.jobId === job.id && r.scopeHash === job.scopeHash && coversReviewJob(job, r))) {
          delete job.completedLog;
          continue;
        }
        const result = await adoptedReview(state, job);
        if (processRecoveryStopped(state)) {
          state.active = null;
          await saveTask(state);
          return state;
        }
        if (result) {
          const reason = await acceptSourceReview(state, job, result, adoptedPending);
          if (reason) {
            state.status = 'blocked';
            state.stopReason = reason;
            await saveTask(state);
            return state;
          }
          await saveTask(state);
        }
      }
      const visualBefore = state.manifest.visualReview
        ? await visualEvidence(state, state.manifest, r => validLog(state, r))
        : null;
      if (processRecoveryStopped(state)) {
        state.active = null;
        await saveTask(state);
        return state;
      }
      if (userStopped(state)) return state;
      const visualAlreadyCurrent =
        ['passed', 'findings', 'incomplete'].includes(visualBefore?.status) && !!visualBefore?.record;
      const initialPlan = taskBudgetPlan(state, state.manifest, {
        jobs: state.reviewJobs,
        existingReviews: state.reviews,
        visualReviewed: visualAlreadyCurrent,
        visual: fixing && visualAlreadyCurrent ? visualBefore : null,
      });
      if (initialPlan.minimumMandatoryCalls > 0) {
        const earlyVerdict = budgetVerdict(state, deadline, 0, now);
        if (earlyVerdict && earlyVerdict.kind !== 'call_budget') {
          noteStop(state, earlyVerdict);
          state.status = 'needs_review';
          state.stopReason = earlyVerdict.reason;
          if (await stopIncompleteReviewScopes(state)) return state;
          break;
        }
      }
      if (
        state.options.requireScopeBudgetFit &&
        !state.options.partialAudit &&
        initialPlan.fitsMinimumMandatory === false
      ) {
        const minTotalCalls =
          initialPlan.callsSpent +
          ((state.options.smokeCalls ?? 0) > 0 ? initialPlan.qualificationReserve : 0) +
          initialPlan.minimumMandatoryCalls;
        const dispatchNote =
          state.calls === 0
            ? 'Zero model calls dispatched'
            : 'Zero additional model calls dispatched (' + state.calls + ' prior call(s) spent)';
        const reason =
          'Budget-scope mismatch: minimum mandatory full completion needs ' +
          initialPlan.minimumMandatoryCalls +
          ' call(s) (' +
          initialPlan.pendingScopes +
          ' review scope(s)' +
          (initialPlan.pendingVisualCalls ? ' + ' + initialPlan.pendingVisualCalls + ' visual review call(s)' : '') +
          (initialPlan.minimumRepairReserve
            ? ' + repair/verify reserve of ' +
              initialPlan.minimumRepairReserve +
              ' (' +
              initialPlan.repairReserveFormula +
              '), the same reserve the repair gate requires'
            : '') +
          '), exceeding remaining task budget of ' +
          initialPlan.availableWorkflowCalls +
          ' call(s). ' +
          dispatchNote +
          '; ' +
          (initialPlan.repairDispatchable === false
            ? 'more calls alone will not dispatch a repair: the open finding(s) are stalled, on unavailable source or visual-origin without current visual findings. Inspect them (chalko status), restore or re-review the source, or accept them; or use --checks-only or --partial-audit.'
            : 'pass --max-calls ' + minTotalCalls + '+, --checks-only, or opt into --partial-audit.');
        state.status = 'blocked';
        state.stopReason = reason;
        noteStop(state, { kind: 'budget_insufficient_for_scope', reason, detail: initialPlan });
        state.gate = await checkedGate(state, state.revision, state.manifest);
        await saveTask(state);
        return state;
      }
      if (state.options.partialAudit && state.auditScope !== 'partial') {
        state.auditScope = 'partial';
        event(state, 'partial-audit-authorized', {
          minimumMandatoryCalls: initialPlan.minimumMandatoryCalls,
          availableWorkflowCalls: initialPlan.availableWorkflowCalls,
          totalScopes: initialPlan.totalScopes,
          visualCalls: initialPlan.visualCalls,
        });
        await saveTask(state);
      }
      const multiScope = state.reviewJobs.length > 3 && !!state.manifest.visualReview;
      const unreviewed = state.reviewJobs.filter(
        job => !state.reviews.some(r => r.jobId === job.id && r.scopeHash === job.scopeHash && coversReviewJob(job, r)),
      );
      const remaining = multiScope ? prioritizePendingScopes(unreviewed) : [...unreviewed];
      let earlyVisualDone = visualAlreadyCurrent,
        seenArchitecture =
          state.reviews.some(
            r =>
              r.jobId === 'architecture-security' &&
              state.reviewJobs.some(j => j.id === r.jobId && j.scopeHash === r.scopeHash && coversReviewJob(j, r)),
          ) || !remaining.some(j => j.kind === 'architecture');
      // Bounded independent read-only workers; no repair races. On multi-scope projects (>3 scopes) with configured static views, run a core runtime scope + architecture/security and early static visual inspection before sweeping remaining slices, while draining non-waiting provider scopes before parking on an active role quota wait.
      const primaryVisualRole = hasSeparateReviewer(state) ? 'reviewer' : 'agent';
      // Track jobs deferred for quota in this run so an elapsed short wait on one provider cannot spin-retry the same job within the same pass even if another role holds a longer active wait; the next resume dispatches it once the blocking wait clears.
      const quotaDeferredIds = new Set();
      let parkedQuota = null,
        deferralsRetried = false;
      while (remaining.length) {
        if (userStopped(state)) return state;
        const checkNow = Date.now();
        const readyNow = remaining.filter(
          job => !quotaDeferredIds.has(job.id) && !activeRoleWait(state, quotaRole(state, job, true), checkNow),
        );
        if (!readyNow.length) {
          const waitRole = pickWaitingRole(state, remaining, checkNow);
          // Every left job was deferred for a wait that has since ended (a short provider deadline passed while the other provider's
          // scopes drained). Try them once more now instead of scheduling a 5-minute access check. Only once per run: a provider
          // whose short deadlines keep passing between two checks would otherwise be called again and again (seen under load: 10 calls).
          if (!waitRole && !deferralsRetried && remaining.some(j => quotaDeferredIds.has(j.id))) {
            deferralsRetried = true;
            quotaDeferredIds.clear();
            continue;
          }
          if (!waitRole || !parkIfRoleWaiting(state, waitRole, checkNow)) {
            const fallbackRole = quotaRole(state, remaining[0], true);
            const scheduled = recordQuotaWait(state, null, {
              role: fallbackRole,
              reason: parkedQuota?.reason || 'Quota wait active',
              now: checkNow,
            });
            if (scheduled === 'exhausted' || !parkIfRoleWaiting(state, fallbackRole, checkNow)) {
              clearTopLevelQuotaWait(state, { keepRechecks: false });
              state.active = null;
              state.status = 'blocked';
              state.stopReason = QUOTA_RECHECK_EXHAUSTED;
            }
          }
          await saveTask(state);
          return state;
        }
        const stop = budget(state, deadline, 0, state, now);
        if (stop) {
          clearTopLevelQuotaWait(state, { keepRechecks: true });
          state.status = 'needs_review';
          state.stopReason = stop;
          break;
        }
        if (
          !earlyVisualDone &&
          seenArchitecture &&
          multiScope &&
          state.manifest.visualReview &&
          state.repairs.length === 0 &&
          readyNow[0].kind !== 'architecture' &&
          !activeRoleWait(state, primaryVisualRole, checkNow)
        ) {
          earlyVisualDone = true;
          if (!(await visualPhase(state, invokeAgent, deadline, now, { invoke, saveTask, log }))) {
            if (state.status !== 'waiting_limit') {
              clearTopLevelQuotaWait(state, { keepRechecks: true });
              await saveTask(state);
            }
            return state;
          }
          const postVisualStop = budget(state, deadline, 0, state, now);
          if (postVisualStop) {
            clearTopLevelQuotaWait(state, { keepRechecks: true });
            state.status = 'needs_review';
            state.stopReason = postVisualStop;
            break;
          }
        }
        const maxBatch = Math.min(
          state.options.maxTokens ? 1 : state.options.concurrency,
          Math.max(0, state.options.maxAgentCalls - (state.options.smokeCalls ?? 0) - state.calls),
        );
        const hasTwins = state.reviewJobs.some(j => j.secondOpinion === true);
        const singleArch =
          multiScope &&
          state.manifest.visualReview &&
          state.repairs.length === 0 &&
          ((!seenArchitecture && (readyNow[0].kind === 'architecture' || readyNow[1]?.kind === 'architecture')) ||
            (hasTwins &&
              !earlyVisualDone &&
              readyNow[0].kind === 'architecture' &&
              readyNow[0].secondOpinion === true));
        const sameTierLimit = singleArch ? Math.min(maxBatch, 1) : maxBatch;
        const group = readyNow.slice(0, sameTierLimit);
        const dispatched = new Set(group),
          archWasSeen = seenArchitecture;
        if (group.some(j => j.kind === 'architecture' && !j.secondOpinion)) seenArchitecture = true;
        for (let idx = remaining.length - 1; idx >= 0; idx--)
          if (dispatched.has(remaining[idx])) remaining.splice(idx, 1);
        state.active = { kind: 'review', ids: group.map(j => j.id) };
        await saveTask(state);
        // Parallel headerless 429s share a fallback delay. Provider-supplied deadlines still apply to each result.
        const apiThrottleEpisode =
          state.options.adapter === 'api' ? { deadlineAtStart: state.retryAt, backoffUntil: null } : undefined;
        const results = await Promise.allSettled(
          group.map(async job => {
            const prepared = await prepareReview(state, job, instructions, criteriaContext, {
              isValidLog: r => validLog(state, r),
            });
            job.purpose = prepared.purpose;
            job.lastReviewTransport = prepared.transport;
            // A tools-mode review that could not get every assigned file in its prompt (an 80 KB report page with embedded data) must
            // read them with tools; 8 turns ran out before it finished and the gate could not verify (native A/B 2026-12-05).
            job.unsuppliedReview =
              prepared.transport?.mode === 'tools' && (prepared.transport.suppliedFiles ?? 0) < job.files.length;
            const retryNote =
              job.formatRetryScope === state.revision + '|' + job.scopeHash && job.formatRetryReason
                ? '\nYour previous review response was rejected: ' +
                  job.formatRetryReason +
                  '. Return a single valid JSON object only (no multiple JSON blocks or prose outside the JSON), covering all assigned files, criteria and objectives, and include priorFindings with exact supplied IDs: ' +
                  JSON.stringify(prepared.transport?.priorFindings ?? []) +
                  '.'
                : '';
            const result = prepared.blockedReason
              ? { status: 'blocked', providerInvoked: false, reason: prepared.blockedReason }
              : await invoke(
                  state,
                  job,
                  prepared.prompt + retryNote,
                  invokeAgent,
                  true,
                  deadline,
                  undefined,
                  apiThrottleEpisode,
                  now,
                );
            return { job, result: { ...result, transport: prepared.transport, reviewPurpose: prepared.purpose } };
          }),
        );
        if (processRecoveryStopped(state)) {
          clearTopLevelQuotaWait(state, { keepRechecks: true });
          state.active = null;
          await saveTask(state);
          return state;
        }
        let fatal = null,
          quota = null,
          missingWaitQuota = false,
          archDeferredByQuota = false;
        for (let index = 0; index < results.length; index++) {
          const item = results[index],
            assigned = group[index];
          if (item.status === 'rejected') {
            fatal = 'Agent process failure: ' + item.reason.message;
            recordReviewFailure(state, assigned, fatal);
            continue;
          }
          const { job, result } = item.value;
          if (result.status === 'cancelled' && userStopped(state)) continue;
          if (result.status !== 'completed') {
            const reason = result.reason || 'Agent unavailable';
            recordReviewFailure(state, job, reason, result);
            // A review that timed out with known usage is queued once more in this run with a longer limit (timeoutRetry); its failure
            // record stays until the retry completes.
            if (
              reason === 'timeout' &&
              !budgetVerdict(state, deadline, expectedCallTokens(state, job, true), now) &&
              timeoutRetry(state, job, result, deadline, now)
            ) {
              remaining.push(job);
              continue;
            }
            if (result.status === 'quota') {
              quotaDeferredIds.add(job.id);
              remaining.push(job);
              if (job.kind === 'architecture' && !job.secondOpinion) archDeferredByQuota = true;
              if (!quota) quota = { reason };
              if (!activeRoleWait(state, quotaRole(state, job, true), Date.now())) missingWaitQuota = true;
            } else if (!['timeout', 'quota_profile_unavailable'].includes(reason)) fatal = reason;
            continue;
          }
          const canRetry =
            !budgetVerdict(state, deadline, expectedCallTokens(state, job, true), now) &&
            state.calls < state.options.maxAgentCalls;
          const reason = await acceptSourceReview(state, job, result, remaining, { canRetry });
          if (reason) fatal = reason;
        }
        if (!archWasSeen && archDeferredByQuota) seenArchitecture = false;
        state.active = null;
        if (userStopped(state)) {
          await saveTask(state);
          return state;
        }
        if (quota) parkedQuota = quota;
        // Intended precedence: a simultaneous provider quota wait overrides a fatal failure, and we park immediately rather than draining another provider past a fatal error.
        if (fatal) {
          const nowMs = Date.now(),
            waitRole = quota && pickWaitingRole(state, remaining, nowMs);
          if (waitRole && parkIfRoleWaiting(state, waitRole, nowMs)) {
            await saveTask(state);
            return state;
          }
          clearTopLevelQuotaWait(state, { keepRechecks: true });
          state.status = 'blocked';
          state.stopReason = fatal;
          await saveTask(state);
          return state;
        }
        if (missingWaitQuota && quota) {
          const nowMs = Date.now(),
            waitRole = pickWaitingRole(state, remaining, nowMs);
          if (!waitRole || !parkIfRoleWaiting(state, waitRole, nowMs)) {
            const fallbackRole = quotaRole(state, remaining[0], true);
            const scheduled = recordQuotaWait(state, null, {
              role: fallbackRole,
              reason: quota.reason || 'Quota wait active',
              now: nowMs,
            });
            if (scheduled === 'exhausted' || !parkIfRoleWaiting(state, fallbackRole, nowMs)) {
              clearTopLevelQuotaWait(state, { keepRechecks: false });
              state.active = null;
              state.status = 'blocked';
              state.stopReason = QUOTA_RECHECK_EXHAUSTED;
            }
          }
          await saveTask(state);
          return state;
        }
        await saveTask(state);
      }
    }
    if (userStopped(state)) return state;
    if (!(await visualPhase(state, invokeAgent, deadline, now, { invoke, saveTask, log }))) return state;
    if (await stopIncompleteReviewScopes(state)) return state;
    const current = await fingerprint(state.root);
    if (userStopped(state)) return state;
    if (current !== state.revision) {
      state.status = 'blocked';
      state.stopReason = 'Source changed during read-only review; resume to audit the new revision';
      await saveTask(state);
      return state;
    }
    const rawVisual = await visualEvidence(state, state.manifest, r => validLog(state, r));
    resolveVisualCandidates(state, rawVisual);
    if (fixing) {
      const settled = settleApplications(state, rawVisual, passedChecks(state));
      if (settled.length) {
        event(state, 'uiux-applications-settled', { statuses: settled.map(r => [r.opportunityId, r.status]) });
        await saveTask(state);
      }
      const open = openApplications(state, state.revision).filter(r =>
        ['applied_unverified', 'regressed'].includes(r.status),
      );
      if (open.length) {
        state.stopReason =
          'UI/UX opportunity ' +
          open.map(r => r.opportunityId + ' ' + r.status).join(', ') +
          '; no automatic revert or further automatic repair until human review';
        break;
      }
    }
    const visual = improvementRepairEvidence(state, rawVisual);
    if (fixing) {
      assessLastRepair(state);
      const phase = loopPhase(state);
      if (state.loopPhaseSeen !== phase) {
        event(state, 'loop-phase', { phase, iteration: state.iterations });
        state.loopPhaseSeen = phase;
      }
    }
    const acceptedIds = new Set((state.accepted ?? []).map(a => a.id));
    const unresolved = state.findings.some(f => f.status !== 'resolved' && !acceptedIds.has(f.id)),
      onlyUiux = !unresolved && visual.status !== 'findings',
      triaged = state.uiuxApplications?.length ?? 0;
    const uiux =
      fixing && onlyUiux && state.manifest.uiuxApply
        ? triageOpportunities(state, rawVisual, state.manifest.uiuxApply, passedChecks(state))
        : [];
    if ((state.uiuxApplications?.length ?? 0) !== triaged) {
      event(state, 'uiux-opportunities-triaged', {
        recorded: state.uiuxApplications.length - triaged,
        candidates: uiux.length,
      });
      await saveTask(state);
    }
    const onlyFlaky =
      unresolved &&
      visual.status !== 'findings' &&
      !state.findings.some(f => f.status !== 'resolved' && !acceptedIds.has(f.id) && !isFlakyCheckFinding(state, f));
    if (fixing && state.options.trustChecks) {
      const unchecked = await redUnchecked(state, baselineAttempts);
      if (unchecked.length) {
        await redBeforeGreen(state, executeCheck, unchecked, deadline, now, baselineAttempts);
        await saveTask(state);
        if (processRecoveryStopped(state)) {
          await saveTask(state);
          return state;
        }
      }
    }
    const quietRound = fixing && state.options.trustChecks && onlyUiux && !uiux.length && visual.status !== 'findings';
    const strengthenCandidates = quietRound ? await redStrengthenBatch(state) : [];
    const evidenceCandidates =
      quietRound && !strengthenCandidates.length
        ? await contractEvidenceBatch(state, {
            sealStatus: evidenceSeal,
            isValidLog: record => validLog(state, record),
          })
        : [];
    if (
      state.mode !== 'fix' ||
      state.options.checksOnly ||
      (onlyUiux && !uiux.length && !evidenceCandidates.length && !strengthenCandidates.length) ||
      onlyFlaky
    )
      break;
    const deferred = onlyUiux && uiux.length ? 'UI/UX opportunities not applied: ' : '';
    const stop = budget(state, deadline, 0, state, now);
    if (stop || state.iterations >= state.options.maxIterations) {
      state.stopReason = deferred + (stop || 'Repair iteration budget reached');
      break;
    }
    const reserve = repairReviewReserve(state);
    if (reserve) {
      state.stopReason = deferred + reserve;
      break;
    }
    const stalled = new Set(stalledFindings(state).map(f => f.id));
    const repairable = repairableFindings(state, acceptedIds, stalled);
    // A failure scheduled for a focused retry is repaired on its own, with the failing required checks, before anything else. Only the
    // findings that repeated are focused. A scheduled retry whose findings are resolved or can no longer be repaired (stalled on the repeat
    // counter, or their file is gone) is closed with a reason instead of staying pending. A retry for a check alone has no editable path of
    // its own, so it keeps the normal batch (the source findings that may cause it) and changes only the framing.
    const live = new Map();
    for (const [key, entry] of Object.entries(state.strategySwitches ?? {}).filter(([, s]) => s.status === 'pending')) {
      const own = repairable.filter(
        f => f.status !== 'resolved' && entry.findings.includes(f.id) && failureKey(f) === key,
      );
      if (own.length) {
        live.set(key, own);
        continue;
      }
      const resolved = entry.findings.every(id => state.findings.find(f => f.id === id)?.status === 'resolved');
      Object.assign(entry, {
        status: resolved ? 'cleared' : 'skipped',
        reason: resolved
          ? 'resolved before the retry'
          : 'no longer repairable: stalled on the unchanged-finding counter or source unavailable',
      });
      event(state, 'strategy-switch-result', { key, status: entry.status, reason: entry.reason });
    }
    const focusSources = [...live.values()].flat().filter(f => !isCheckFinding(f));
    let batch = selectRepairBatch(
      focusSources.length ? [...focusSources, ...repairable.filter(isCheckFinding)] : repairable,
      { revision: state.revision },
    );
    let focusKeys = [...live].filter(([, own]) => own.some(f => batch.includes(f))).map(([key]) => key);
    if (focusSources.length) {
      const batchSources = batch.filter(f => !isCheckFinding(f)),
        batchIds = new Set(batch.map(f => f.id)),
        focusKeySet = new Set(focusKeys);
      const colocated = repairable
        .filter(
          f => f.status !== 'resolved' && !isCheckFinding(f) && !batchIds.has(f.id) && focusKeySet.has(failureKey(f)),
        )
        .sort((a, b) => severity[a.severity] - severity[b.severity])
        .slice(0, Math.max(0, 12 - batchSources.length));
      if (colocated.length) batch = [...batchSources, ...colocated, ...batch.filter(isCheckFinding)];
    }
    const narrowed = focusSources.length > 0;
    // A failed command cannot bypass the causal diagnosis required for visual repair.
    if (visual.status === 'findings' && batch.every(f => f.id.startsWith('check:'))) {
      batch = [];
      focusKeys = [];
    }
    let protectedBefore,
      ownTests = [];
    try {
      const before = validationHashes(state.manifest),
        guarded = await protectedValidationFiles(state.manifest);
      ownTests = ownAddedRegressions(state, guarded);
      protectedBefore = Object.fromEntries(guarded.filter(f => !ownTests.includes(f)).map(f => [f, before[f]]));
    } catch (error) {
      state.status = 'blocked';
      state.stopReason = 'Validation protection requires review: ' + error.message;
      await saveTask(state);
      return state;
    }
    if (visualDiagnosisFirst(visual, batch)) {
      const diagnosis = await visualDiagnosisPhase(
        state,
        visual,
        Object.keys(protectedBefore),
        instructions,
        invokeAgent,
        deadline,
        undefined,
        now,
        { invoke, saveTask, log },
      );
      if (!diagnosis) {
        if (state.status === 'running') break;
        await saveTask(state);
        return state;
      }
      batch = selectRepairBatch([...repairable, ...diagnosis.parsed.findings], { revision: state.revision });
      focusKeys = [];
    }
    let uiuxBatch = null;
    const markUiux = (status, reason, extra = {}) => {
      for (const r of state.uiuxApplications ?? [])
        if (r.status === 'mapped' && uiuxBatch?.some(f => f.id === r.candidateId))
          Object.assign(r, { status, reason, ...extra });
    };
    const dropUiux = () => {
      if (uiuxBatch)
        state.uiuxApplications = state.uiuxApplications.filter(
          r => !(r.status === 'mapped' && uiuxBatch.some(f => f.id === r.candidateId)),
        );
    };
    if (!batch.length && onlyUiux && uiux.length) {
      const diagnosis = await visualDiagnosisPhase(
        state,
        visual,
        Object.keys(protectedBefore),
        instructions,
        invokeAgent,
        deadline,
        uiux.map(c => c.opportunity),
        now,
        { invoke, saveTask, log },
      );
      if (!diagnosis) {
        if (state.status === 'running') {
          state.stopReason = deferred + state.stopReason;
          break;
        }
        await saveTask(state);
        return state;
      }
      const base = id => uiux.find(c => c.opportunity.id === id).record;
      for (const u of diagnosis.parsed.unmapped)
        state.uiuxApplications.push({
          ...base(u.opportunityId),
          status: 'unmapped',
          reason: 'Read-only source mapping left it unmapped: ' + u.reason,
        });
      uiuxBatch = diagnosis.parsed.findings;
      batch = uiuxBatch;
      for (const f of batch)
        state.uiuxApplications.push({
          ...base(f.opportunityId),
          status: 'mapped',
          reason: 'Bounded protected repair requested',
          candidateId: f.id,
          path: f.path,
          line: f.line,
          diagnosisLog: f.diagnosisLog,
          diagnosisLogHash: f.diagnosisLogHash,
        });
      if (!batch.length) {
        await saveTask(state);
        continue;
      }
    }
    let evidenceRound = false,
      strengthenRound = false;
    if (!batch.length && strengthenCandidates.length) {
      batch = strengthenCandidates;
      strengthenRound = true;
      focusKeys = [];
    }
    if (!batch.length && evidenceCandidates.length) {
      batch = evidenceCandidates;
      evidenceRound = true;
      focusKeys = [];
    }
    if (!batch.length && stalled.size) {
      const titles = stalledFindings(state).map(f => f.title);
      state.stopReason =
        'No progress: ' +
        titles.length +
        ' finding(s) stayed unchanged after ' +
        STALL_LIMIT +
        ' repairs: ' +
        titles.join('; ').slice(0, 400);
      event(state, 'loop-stalled', { findings: [...stalled] });
      break;
    }
    if (!batch.length) {
      const unavailable = state.findings.some(
        f => isSourceFinding(f) && f.status !== 'resolved' && !state.manifest.files.includes(f.path),
      );
      const flaky = state.findings
        .filter(f => f.status !== 'resolved' && !acceptedIds.has(f.id) && isFlakyCheckFinding(state, f))
        .map(f => f.id.slice(6));
      state.stopReason = unavailable
        ? 'A finding on unavailable source needs related current evidence; no speculative repair was dispatched'
        : flaky.length
          ? 'Required check(s) were flaky (' +
            flaky.join(', ') +
            '; failed then passed on rerun); stable pass required and no speculative repair was dispatched'
          : 'Visual issues remain without a permitted source diagnosis; no speculative repair was dispatched';
      break;
    }
    if (userStopped(state)) {
      dropUiux();
      return state;
    }
    if (parkIfRoleWaiting(state, 'agent', now())) {
      dropUiux();
      await saveTask(state);
      return state;
    }
    await snapshot(state);
    if (userStopped(state)) {
      dropUiux();
      return state;
    }
    noteRepairAttempt(state, batch);
    if (focusKeys.length)
      event(state, 'strategy-switch', { strategy: 'focused-retry', keys: focusKeys, findings: batch.map(f => f.id) });
    const repairNote = evidenceRound
      ? contractEvidenceNote(batch, { allowJourneys: hasContractJourneyCheck(state.manifest) })
      : strengthenRound
        ? RED_STRENGTHEN_NOTE
        : focusKeys.length
          ? focusedRetryNote(state, batch, focusKeys, narrowed)
          : '';
    let attempt, result;
    try {
      attempt = await requestRepair(
        state,
        batch,
        protectedBefore,
        instructions,
        invokeAgent,
        deadline,
        applyEdits,
        repairNote,
        now,
        ownTests,
        { evidenceRound, invoke, timeoutRetry },
      );
      result = attempt.result;
    } catch (error) {
      if (processRecoveryStopped(state)) {
        recordInterruptedRepair(state);
        state.active = null;
        await saveTask(state);
        return state;
      }
      if (userStopped(state) && !state.pendingMutation) {
        dropUiux();
        state.active = null;
        await saveTask(state);
        return state;
      }
      state.status = 'blocked';
      state.stopReason = 'Repair process failed: ' + error.message;
      recordInterruptedRepair(state);
      await saveTask(state);
      return state;
    }
    // A native turn limit with observed terminal output has finished writing. Persist one-off attempts
    // for a completed invocation before pause or rediscovery can interrupt verification of its output.
    const turnLimit =
      attempt.stage === 'native' &&
      result.status === 'blocked' &&
      result.reason === 'turn_limit' &&
      result.usageEvidence?.terminalResultObserved === true;
    if (
      (evidenceRound || strengthenRound) &&
      (result.status === 'completed' || turnLimit) &&
      result.providerInvoked !== false
    ) {
      if (strengthenRound) {
        state.redStrengthen ??= {};
        for (const f of batch) state.redStrengthen[f.testPath] = (state.redStrengthen[f.testPath] ?? 0) + 1;
        event(state, 'red-before-green-strengthen', { tests: batch.map(f => f.testPath) });
      } else {
        const clauses = batch.map(f => f.clauseId);
        state.contractEvidence = {
          attempted: [...new Set([...(state.contractEvidence?.attempted ?? []), ...clauses])],
          revision: state.revision,
        };
        await recordContractEvidenceAttempt(state, clauses, sealed);
        event(state, 'contract-evidence-round', { clauses });
      }
      await saveTask(state);
    }
    if (processRecoveryStopped(state)) {
      state.active = null;
      await saveTask(state);
      return state;
    }
    if (attempt.stage === 'budget') {
      dropUiux();
      state.active = null;
      state.stopReason = (uiuxBatch ? deferred : '') + result.reason;
      break;
    }
    if (userStopped(state)) {
      if (result.status === 'cancelled') {
        dropUiux();
        state.pendingMutation = false;
        state.active = null;
      }
      await saveTask(state);
      return state;
    }
    const fresh = await discover(state.root),
      journeysChanged = fresh.journeysHash !== state.manifest.journeysHash;
    if (
      (result.providerInvoked === false || (attempt.stage === 'proposal' && result.status !== 'completed')) &&
      fresh.revision === state.revision &&
      !journeysChanged
    ) {
      dropUiux();
      state.active = null;
      state.pendingMutation = false;
      state.mutationAttempt = null;
      state.status = result.status === 'quota' ? 'waiting_limit' : 'blocked';
      // A focused retry the proposal policy cannot run is closed, so a resume sends the normal batch instead of blocking again. A quota wait
      // or a user stop keeps it scheduled.
      if (attempt.stage === 'proposal' && !['quota', 'cancelled'].includes(result.status))
        for (const key of focusKeys) {
          Object.assign(state.strategySwitches[key], {
            status: 'skipped',
            reason: 'Proposal repair could not run it: ' + String(result.reason || result.status).slice(0, 200),
          });
          event(state, 'strategy-switch-result', {
            key,
            status: 'skipped',
            reason: state.strategySwitches[key].reason,
          });
        }
      state.stopReason = result.reason || 'Provider preflight stopped before repair';
      await saveTask(state);
      return state;
    }
    if (attempt.stage === 'proposal' && state.repairApplication) state.repairApplication.endRevision = fresh.revision;
    // A native session that reached its turn limit and returned its terminal result has finished writing; its edits are verified like
    // any repair's (stopping it as interrupted would leave an unverified product). Without a terminal result the
    // session's state is unknown and it still stops as interrupted.
    if (turnLimit) {
      result = { ...result, status: 'completed' };
      event(state, 'repair-turn-limit', { iteration: state.iterations });
    }
    state.iterations++;
    if (state.mutationAttempt) state.mutationAttempt.recorded = true;
    // An evidence round may only add tests or journeys under checks/added/. Any other change, or an edit of one that existed before, stops
    // the task: the edit is in the worktree, but a round that was not asked to change the product cannot be verified as a fix.
    if (evidenceRound || strengthenRound) {
      const before = state.manifest.fileHashes ?? {},
        after = fresh.fileHashes ?? {},
        allowed = new Set(strengthenRound ? batch.map(f => f.testPath) : []);
      const outside = evidenceRound
        ? evidenceRoundChangedOutsideBatch(batch, state.manifest, fresh)
        : [...new Set([...Object.keys(before), ...Object.keys(after)])]
            .filter(f => before[f] !== after[f] && !(allowed.has(f) && Object.hasOwn(after, f)))
            .sort();
      if (outside.length) {
        if (evidenceRound && result.status === 'completed' && result.providerInvoked !== false)
          await recordContractEvidenceRound(state, batch, fresh, sealed, { accepted: false });
        state.active = null;
        state.pendingMutation = false;
        state.status = 'blocked';
        state.stopReason =
          (evidenceRound
            ? 'Contract evidence round changed ' +
              outside.length +
              ' file(s) other than new checks/added tests or journeys'
            : 'Regression test strengthening changed ' + outside.length + ' file(s) other than the listed tests') +
          ' (' +
          outside.slice(0, 10).join(', ') +
          '); the round may only change those, so these edits are in the worktree and unverified';
        state.repairs.push({
          attemptId: state.mutationAttempt?.id,
          status: 'rejected',
          revision: state.revision,
          endRevision: fresh.revision,
          findings: batch.map(f => f.id),
          changedFiles: outside.slice(0, 40),
          method: attempt.stage,
          ...(evidenceRound ? { evidenceRound: true } : { strengthenRound: true }),
        });
        await saveTask(state);
        return state;
      }
    }
    const hashesBefore = state.manifest.fileHashes ?? {},
      hashesAfter = fresh.fileHashes ?? {},
      changedFiles = [...new Set([...Object.keys(hashesBefore), ...Object.keys(hashesAfter)])]
        .filter(f => hashesBefore[f] !== hashesAfter[f])
        .sort()
        .slice(0, 40);
    state.repairs.push({
      attemptId: state.mutationAttempt?.id,
      status: result.status === 'completed' ? 'applied' : 'interrupted',
      revision: state.revision,
      endRevision: fresh.revision,
      findings: batch.map(f => f.id),
      ...batchFailures(batch),
      changedFiles,
      ...(focusKeys.length ? { strategy: 'focused-retry', focusedFailures: focusKeys } : {}),
      method: attempt.stage,
      ...(uiuxBatch ? { kind: 'uiux-opportunity' } : {}),
      application: attempt.application,
      applicationLog: attempt.applicationLog,
      applicationLogHash: attempt.applicationLogHash,
      log: result.log,
      at: new Date().toISOString(),
      sessionId: result.sessionId,
      ...(turnLimit ? { turnLimit: true } : {}),
    });
    // An interrupted focused retry stays scheduled; an applied one is spent, whatever its outcome. A scheduled retry this applied repair did
    // not carry (a visual diagnosis replaced the batch) is superseded: its note would no longer describe the previous attempt, and the
    // failure can be scheduled again if it repeats after this repair.
    if (result.status === 'completed')
      for (const [key, entry] of Object.entries(state.strategySwitches ?? {})) {
        if (focusKeys.includes(key))
          Object.assign(entry, { status: 'tried', repair: state.repairs.length, batch: batch.map(f => f.id) });
        else if (entry.status === 'pending') {
          Object.assign(entry, {
            status: 'superseded',
            reason: 'Repair ' + state.repairs.length + ' used another batch',
          });
          event(state, 'strategy-switch-result', { key, status: 'superseded', repair: state.repairs.length });
        }
      }
    state.active = null;
    if (result.status !== 'completed') {
      markUiux('applied_unverified', 'Repair interrupted: ' + (result.reason || result.status), {
        endRevision: fresh.revision,
      });
      state.status = result.status === 'quota' ? 'waiting_limit' : 'blocked';
      state.stopReason = 'Repair interrupted: ' + (result.reason || result.status);
      await saveTask(state);
      return state;
    }
    let freshProtection;
    try {
      freshProtection = await protectedValidationFiles(fresh);
    } catch (error) {
      markUiux('applied_unverified', 'Validation protection requires review after repair', {
        endRevision: fresh.revision,
      });
      state.status = 'blocked';
      state.stopReason = 'Validation protection requires review after repair: ' + error.message;
      await saveTask(state);
      return state;
    }
    // A checkpoint manifest saved before dependencyHashes existed did not list large dependency files: they are not new, only newly seen.
    const after = validationHashes(fresh),
      newlySeen = f => !state.manifest.dependencyHashes && Object.hasOwn(fresh.dependencyHashes ?? {}, f);
    const addedQuality = freshProtection.some(
      f =>
        !Object.hasOwn(protectedBefore, f) &&
        !newlySeen(f) &&
        !isolatedRegression(f) &&
        !(additiveJourney(f) && fresh.checks.some(c => c.journeys === true)),
    );
    if (
      state.manifest.policyHash !== fresh.policyHash ||
      addedQuality ||
      Object.entries(protectedBefore).some(([f, h]) => after[f] !== h) ||
      ownTests.some(f => !Object.hasOwn(after, f))
    ) {
      markUiux('applied_unverified', 'Repair changed protected tests or quality criteria', {
        endRevision: fresh.revision,
      });
      state.pendingMutation = true;
      state.status = 'blocked';
      state.stopReason =
        'Repair changed or removed tests/quality criteria; human review required. Local checkpoint retained.';
      await saveTask(state);
      return state;
    }
    if (evidenceRound && result.providerInvoked !== false)
      await recordContractEvidenceRound(state, batch, fresh, sealed);
    state.pendingMutation = false;
    if (fresh.revision === state.revision && !journeysChanged) {
      for (const key of focusKeys) {
        const entry = state.strategySwitches[key];
        Object.assign(entry, {
          status: 'unchanged',
          findingsAfter: entry.findings,
          evidenceAfter: state.findings
            .filter(f => entry.findings.includes(f.id) && !isCheckFinding(f))
            .map(failureEvidence),
        });
        event(state, 'strategy-switch-result', {
          key,
          status: 'unchanged',
          repair: state.repairs.length,
          reason: 'source unchanged',
        });
      }
      const stalledAfter = new Set(stalledFindings(state).map(f => f.id)),
        attemptedIds = new Set(batch.map(f => f.id));
      const remainingOther = narrowed
        ? repairable.filter(f => !isCheckFinding(f) && !attemptedIds.has(f.id) && !stalledAfter.has(f.id))
        : [];
      if (remainingOther.length) {
        await saveTask(state);
        continue;
      }
      markUiux('not_applied', 'Repair did not change source');
      state.stopReason = evidenceRound
        ? 'Contract evidence round added no test: the ' +
          batch.length +
          ' unverified clause(s) may not be checkable inside this repository and need a person'
        : 'No progress: repair did not change source';
      break;
    }
    markUiux('pending_verification', 'Applied; fresh capture and visual review required', {
      endRevision: fresh.revision,
      repairAttemptId: state.repairs.at(-1).attemptId ?? null,
    });
    const priorManifest = state.manifest,
      priorJobs = state.reviewJobs;
    state.manifest = fresh;
    state.revision = fresh.revision;
    state.reviewJobs = planReviewJobs(state.options, fresh, hash(instructions), {
      reviewSupport: scopeRecheckSupport(state),
    });
    // Red before green for the own tests this repair added or changed; tests an evidence round added are recorded as evidence.
    if (state.options.trustChecks) {
      const before = priorManifest.fileHashes ?? {},
        after = fresh.fileHashes ?? {};
      const tests = ownAddedRegressions(
        state,
        Object.keys(after).filter(p => isolatedRegression(p) && before[p] !== after[p]),
      ).slice(0, MAX_ISOLATED_REGRESSIONS);
      if (tests.length) {
        await redBeforeGreen(state, executeCheck, tests, deadline, now, baselineAttempts, { evidence: evidenceRound });
        await saveTask(state);
        if (processRecoveryStopped(state)) {
          state.active = null;
          await saveTask(state);
          return state;
        }
      }
    }
    const { affectedJobIds, changedFiles: postChangedFiles } = markStaleFindings(state, priorJobs, {
      priorManifest,
      repairedBatch: batch,
    });
    updateUnavailableSourceFindings(state, priorManifest);
    state.reviews = prunePostRepairReviews(state, affectedJobIds);
    await saveTask(state);
    const pendingAfter = state.reviewJobs.filter(
      j => !state.reviews.some(r => r.jobId === j.id && sameScope(r.scopeHash, j) && coversReviewJob(j, r)),
    );
    const visualAfter = visualCallCount(state),
      neededAfter = pendingAfter.length + visualAfter;
    const remainingAfter = Math.max(0, state.options.maxAgentCalls - (state.options.smokeCalls ?? 0) - state.calls);
    const tokenNeededAfter = state.options.maxTokens
      ? pendingAfter.reduce((n, j) => n + expectedCallTokens(state, j, true), 0) +
        visualAfter * expectedCallTokens(state, { kind: 'visual' }, true)
      : 0;
    const tokensLeftAfter = state.options.maxTokens
      ? Math.max(0, state.options.maxTokens - usedTokens(state))
      : Infinity;
    const tokenUnknownAfter = Boolean(
      state.options.maxTokens &&
      ((state.usage?.unknownCalls ?? 0) > 0 || (state.usage?.unboundedRecoveredCalls ?? 0) > 0),
    );
    const tokenExceeded = Boolean(
      state.options.maxTokens &&
      neededAfter > 0 &&
      (tokenUnknownAfter || usedTokens(state) >= state.options.maxTokens || tokenNeededAfter > tokensLeftAfter),
    );
    if (!state.options.partialAudit && (neededAfter > remainingAfter || tokenExceeded)) {
      state.status = 'blocked';
      state.stopReason =
        neededAfter > remainingAfter
          ? 'Post-repair verification requires ' +
            neededAfter +
            ' call(s) (' +
            pendingAfter.length +
            ' affected review scope(s)' +
            (visualAfter ? ' + ' + visualAfter + ' visual review call(s)' : '') +
            '), exceeding remaining task budget of ' +
            remainingAfter +
            ' call(s) because repair invalidated more scope(s) than reserved; no partial re-review dispatched. The repair edits are applied in the worktree but unverified'
          : 'Post-repair verification requires about ' +
            tokenNeededAfter +
            ' token(s) across ' +
            neededAfter +
            ' call(s), exceeding remaining token budget of ' +
            tokensLeftAfter +
            (tokenUnknownAfter ? ' with unknown prior usage' : '') +
            ' because repair invalidated more scope(s) than reserved; no partial re-review dispatched. The repair edits are applied in the worktree but unverified';
      noteStop(state, {
        kind: 'budget_insufficient_for_scope',
        reason: state.stopReason,
        detail: {
          needed: neededAfter,
          remaining: remainingAfter,
          ...(state.options.maxTokens
            ? { tokenNeeded: tokenNeededAfter, tokensLeft: tokensLeftAfter, tokenUnknown: tokenUnknownAfter }
            : {}),
          invalidatedScopes: pendingAfter.map(j => j.id),
          changedFiles: [...postChangedFiles].slice(0, 40),
        },
      });
      event(state, 'post-repair-reserve-exceeded', {
        needed: neededAfter,
        remaining: remainingAfter,
        ...(state.options.maxTokens ? { tokenNeeded: tokenNeededAfter, tokensLeft: tokensLeftAfter } : {}),
        invalidatedScopes: pendingAfter.map(j => j.id),
      });
      break;
    }
  }
  const current = await fingerprint(state.root);
  state.gate = await checkedGate(state, current);
  if (userStopped(state)) {
    await saveTask(state);
    return state;
  }
  if (state.repairApplication?.endRevision === current && state.gate.status === 'Verified')
    state.repairApplication.status = 'verified';
  state.status =
    state.gate.status === 'Verified' ? 'verified' : state.status === 'blocked' ? 'blocked' : 'needs_review';
  if (state.status === 'verified' && state.completion?.contextHash !== state.gate.contextHash)
    state.completion = { at: new Date().toISOString(), contextHash: state.gate.contextHash, revision: current };
  state.stopReason ||= state.gate.reasons.join('; ') || null;
  state.active = null;
  await saveTask(state);
  return state;
}
