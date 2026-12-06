import { evaluateAdapterContract } from '../../src/adapter-contract.mjs';
import { ANTIGRAVITY_CAPABILITIES } from './antigravity.mjs';
import { hash } from './evidence.mjs';
import { isProducerCall, reviewerOptions, secondReviewerOptions, visualReviewerOptions } from './execution-options.mjs';

/** A provider that rejects for quota without a reset time (Claude and some Codex responses) gets bounded access checks, never an
 * invented reset: the wait used to be "now + 60 s", which every resume treated as a real reset, so the task retried each minute and
 * spent its call budget. state.retryAt stays the wake time every consumer (resume, supervisor, gate) waits for; retryAtSource says
 * whether the provider gave it ('provider') or it is the next access check ('recheck'). Checks run at these delays, counted per run of
 * quota rejections; a completed call resets the count, and after the last one the task stops for a person. */
export const QUOTA_RECHECK_MS = Object.freeze([5 * 60000, 15 * 60000, 60 * 60000]);
export const QUOTA_RECHECK_EXHAUSTED = 'quota_reset_unknown_access_checks_exhausted';
export const QUOTA_ROLES = Object.freeze(['agent', 'reviewer']);

export const hasSeparateReviewer = state => Boolean(state?.options?.reviewAdapter);
/** Without --review-agent the 'reviewer' role is unused, so a second reviewer on another provider than the
 * agent waits for its quota there. With --review-agent the second reviewer shares the agent's or the reviewer's provider and role
 * (execution-options.mjs checkSecondReviewer); there is no third role. */
const secondUsesReviewerSlot = state =>
  !hasSeparateReviewer(state) &&
  !!state?.options?.secondReviewAdapter &&
  state.options.secondReviewAdapter !== state.options.adapter;
const visualUsesReviewerSlot = state =>
  !hasSeparateReviewer(state) &&
  !!state?.options?.visualReviewAdapter &&
  state.options.visualReviewAdapter !== state.options.adapter;
export const hasReviewerRole = state =>
  hasSeparateReviewer(state) || secondUsesReviewerSlot(state) || visualUsesReviewerSlot(state);

/** Exact same role rule as execution-options.mjs callOptionsFor: producer calls (repair, repair-plan, visual-diagnosis) belong to
 * 'agent'; independent reviews belong to 'reviewer' only when --review-agent is configured. A second-opinion twin or visual reviewer
 * belongs to the role whose provider it uses: the reviewer's when it shares the configured reviewer's provider or takes the unused
 * reviewer slot, otherwise the agent's. A task saved before second/visual reviews keeps its roles unchanged. */
export function quotaRole(state, job, readOnly) {
  if (isProducerCall(job, readOnly)) return 'agent';
  if ((job?.kind === 'visual' || job?.purpose === 'visual-review') && state?.options?.visualReviewAdapter) {
    const visual = state.options.visualReviewAdapter;
    if (hasSeparateReviewer(state)) return visual === state.options.reviewAdapter ? 'reviewer' : 'agent';
    return visual === state.options.adapter ? 'agent' : 'reviewer';
  }
  const second = state?.options?.secondReviewAdapter;
  if (job?.secondOpinion === true && second) {
    if (hasSeparateReviewer(state)) return second === state.options.reviewAdapter ? 'reviewer' : 'agent';
    return second === state.options.adapter ? 'agent' : 'reviewer';
  }
  return hasSeparateReviewer(state) ? 'reviewer' : 'agent';
}

export function roleOptions(state, role) {
  if (role !== 'reviewer') return state.options;
  if (hasSeparateReviewer(state)) return reviewerOptions(state.options);
  if (secondUsesReviewerSlot(state)) return secondReviewerOptions(state.options);
  return visualUsesReviewerSlot(state) ? visualReviewerOptions(state.options) : state.options;
}

export const slotHasWait = slot =>
  Boolean(slot && (slot.resumeAfterQuota === true || (slot.retryAt !== undefined && slot.retryAt !== null)));

export function inferLegacyQuotaRole(state) {
  if (state.waitingQuotaRole === 'reviewer' && (hasReviewerRole(state) || state.quotaWaits?.reviewer))
    return 'reviewer';
  if (state.waitingQuotaRole === 'agent') return 'agent';
  const agentWaiting = slotHasWait(state.quotaWaits?.agent),
    reviewerWaiting = slotHasWait(state.quotaWaits?.reviewer);
  if (reviewerWaiting && !agentWaiting) return 'reviewer';
  if (agentWaiting && !reviewerWaiting) return 'agent';
  if (hasReviewerRole(state)) {
    const unsettled = (state.quotaEpisodes ?? []).filter(e => e?.outcome === undefined).at(-1),
      reviewerAdapter = roleOptions(state, 'reviewer').adapter;
    if (
      unsettled?.role === 'reviewer' ||
      (unsettled?.adapter === reviewerAdapter && reviewerAdapter !== state.options.adapter)
    )
      return 'reviewer';
  }
  return 'agent';
}

/** Reconcile legacy top-level quota wait fields with per-role state.quotaWaits without losing either external retryAt edits
 * (e.g. selectProviderQuota or older checkpoints) or independent per-role waits. mutate:false keeps statusReport read-only. */
export function reconcileQuotaWaits(state, { mutate = true, now = Date.now() } = {}) {
  const waits = {};
  for (const role of QUOTA_ROLES) {
    const raw = state.quotaWaits?.[role];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const expectedAdapter = roleOptions(state, role).adapter;
    if (raw.adapter && raw.adapter !== expectedAdapter) continue;
    waits[role] = { ...raw, role, adapter: expectedAdapter };
  }
  const topPending = state.status === 'waiting_limit' || state.resumeAfterQuota === true;
  const hasTop =
    topPending || state.retryAt !== undefined || state.quotaRechecks !== undefined || state.retryAtSource !== undefined;
  if (hasTop) {
    const owner = inferLegacyQuotaRole(state),
      slot = waits[owner];
    if (!slot) {
      waits[owner] = {
        role: owner,
        adapter: roleOptions(state, owner).adapter,
        ...(state.retryAt !== undefined ? { retryAt: state.retryAt } : {}),
        ...(state.retryAtSource !== undefined ? { retryAtSource: state.retryAtSource } : {}),
        ...(topPending ? { resumeAfterQuota: true } : {}),
        ...(Number.isInteger(state.quotaRechecks) && state.quotaRechecks > 0
          ? { quotaRechecks: state.quotaRechecks }
          : {}),
        ...(topPending && typeof state.stopReason === 'string' && state.stopReason
          ? { reason: state.stopReason.slice(0, 2000) }
          : {}),
      };
    } else if (topPending) {
      const topMs = Date.parse(state.retryAt),
        slotMs = Date.parse(slot.retryAt);
      if (state.retryAt !== slot.retryAt) {
        if (!Number.isFinite(topMs)) slot.retryAt = state.retryAt;
        else if (!(Number.isFinite(slotMs) && slotMs <= now && topMs > now)) slot.retryAt = state.retryAt;
      }
      if (state.retryAtSource !== undefined && state.retryAtSource !== slot.retryAtSource)
        slot.retryAtSource = state.retryAtSource;
      if (Number.isInteger(state.quotaRechecks) && state.quotaRechecks !== slot.quotaRechecks)
        slot.quotaRechecks = state.quotaRechecks;
      slot.resumeAfterQuota = true;
    }
  }
  for (const role of QUOTA_ROLES) {
    const slot = waits[role];
    if (slot && !slotHasWait(slot) && !(Number.isInteger(slot.quotaRechecks) && slot.quotaRechecks > 0))
      delete waits[role];
  }
  if (mutate) {
    if (Object.keys(waits).length) state.quotaWaits = waits;
    else delete state.quotaWaits;
  }
  return waits;
}

export function clearTopLevelQuotaWait(state, { keepRechecks = false } = {}) {
  delete state.retryAt;
  delete state.retryAtSource;
  delete state.resumeAfterQuota;
  delete state.waitingQuotaRole;
  delete state.waitingQuotaAdapter;
  if (!keepRechecks) delete state.quotaRechecks;
}

export function syncTopLevelQuotaWait(state, role) {
  const slot = state.quotaWaits?.[role];
  if (!slot || !slotHasWait(slot)) {
    clearTopLevelQuotaWait(state);
    return;
  }
  state.retryAt = slot.retryAt;
  if (slot.retryAtSource) state.retryAtSource = slot.retryAtSource;
  else delete state.retryAtSource;
  state.resumeAfterQuota = true;
  state.waitingQuotaRole = role;
  state.waitingQuotaAdapter = slot.adapter ?? roleOptions(state, role).adapter;
  if (Number.isInteger(slot.quotaRechecks) && slot.quotaRechecks > 0) state.quotaRechecks = slot.quotaRechecks;
  else delete state.quotaRechecks;
}

export function activeRoleWait(state, role, now = Date.now()) {
  const slot = state.quotaWaits?.[role];
  if (!slot || !slotHasWait(slot)) return null;
  const deadline = Date.parse(slot.retryAt);
  if (!Number.isFinite(deadline) || deadline > now) return slot;
  return null;
}

export function parkIfRoleWaiting(state, role, now = Date.now()) {
  const slot = activeRoleWait(state, role, now);
  if (!slot) return false;
  const deadline = Date.parse(slot.retryAt);
  if (!Number.isFinite(deadline)) {
    state.active = null;
    state.status = 'blocked';
    state.stopReason = 'Saved quota wait has no valid reset deadline; inspect provider metadata before resuming';
    return true;
  }
  syncTopLevelQuotaWait(state, role);
  state.active = null;
  state.status = 'waiting_limit';
  state.stopReason =
    slot.reason || 'Quota wait active for ' + role + ' (' + (slot.adapter ?? roleOptions(state, role).adapter) + ')';
  return true;
}

export function pickWaitingRole(state, jobs, now = Date.now()) {
  let bestRole = null,
    bestMs = Infinity;
  for (const job of jobs) {
    const role = quotaRole(state, job, true),
      slot = activeRoleWait(state, role, now);
    if (!slot) continue;
    const ms = Date.parse(slot.retryAt);
    if (!Number.isFinite(ms)) return role;
    if (ms < bestMs) {
      bestMs = ms;
      bestRole = role;
    }
  }
  return bestRole;
}

export function clearRoleQuotaOnSuccess(state, role, waitAtDispatch) {
  const slot = state.quotaWaits?.[role];
  if (slot && slot.retryAt === waitAtDispatch) {
    delete slot.quotaRechecks;
    if (waitAtDispatch !== undefined) {
      delete slot.retryAt;
      delete slot.resumeAfterQuota;
      delete slot.retryAtSource;
      delete slot.reason;
    }
    if (!slotHasWait(slot)) {
      delete state.quotaWaits[role];
      if (!Object.keys(state.quotaWaits).length) delete state.quotaWaits;
    }
  }
  if (state.waitingQuotaRole === role && (!state.quotaWaits?.[role] || !slotHasWait(state.quotaWaits[role]))) {
    clearTopLevelQuotaWait(state, { keepRechecks: Boolean(state.quotaWaits?.[role]?.quotaRechecks) });
  } else if (!state.waitingQuotaRole && !state.quotaWaits?.[role]?.retryAt) {
    delete state.quotaRechecks;
  }
}

export function recordQuotaWait(
  state,
  retryAt,
  { role = 'agent', adapter = roleOptions(state, role).adapter, reason = null, now = Date.now() } = {},
) {
  state.quotaWaits ??= {};
  const slot = (state.quotaWaits[role] ??= { role, adapter });
  slot.role = role;
  slot.adapter = adapter;
  slot.updatedAt = new Date(now).toISOString();
  const nextReason = typeof reason === 'string' && reason ? reason.slice(0, 2000) : null;
  const current = Date.parse(slot.retryAt);
  let provider = Date.parse(retryAt);
  // A reset time that is already past is no reset. Recorded as one, the resume was immediate, the provider
  // rejected again with the same stale time, and a resume or the supervisor looped without bound. It gets the bounded access checks.
  if (Number.isFinite(provider) && provider <= now) provider = NaN;
  if (Number.isFinite(provider)) {
    // A provider deadline replaces a scheduled access check and only extends another provider deadline.
    const replaces = slot.retryAtSource === 'recheck' || !Number.isFinite(current) || provider >= current;
    slot.retryAt = new Date(
      slot.retryAtSource !== 'recheck' && Number.isFinite(current) ? Math.max(current, provider) : provider,
    ).toISOString();
    if (nextReason && (replaces || !slot.reason)) slot.reason = nextReason;
    slot.retryAtSource = 'provider';
    slot.resumeAfterQuota = true;
    syncTopLevelQuotaWait(state, role);
    return 'provider';
  }
  // One episode: parallel rejections of the same group share the access check already scheduled, or the provider's known deadline.
  if (Number.isFinite(current) && current > now && slot.resumeAfterQuota === true) {
    if (nextReason && !slot.reason) slot.reason = nextReason;
    slot.resumeAfterQuota = true;
    syncTopLevelQuotaWait(state, role);
    return slot.retryAtSource === 'recheck' ? 'recheck-shared' : 'provider';
  }
  const attempt = slot.quotaRechecks ?? 0,
    delay = QUOTA_RECHECK_MS[attempt];
  if (delay === undefined) {
    if (nextReason) slot.reason = nextReason;
    delete slot.retryAt;
    delete slot.retryAtSource;
    delete slot.resumeAfterQuota;
    clearTopLevelQuotaWait(state, { keepRechecks: !hasReviewerRole(state) });
    return 'exhausted';
  }
  if (nextReason) slot.reason = nextReason;
  slot.quotaRechecks = attempt + 1;
  slot.retryAt = new Date(now + delay).toISOString();
  slot.retryAtSource = 'recheck';
  slot.resumeAfterQuota = true;
  syncTopLevelQuotaWait(state, role);
  return 'recheck';
}

export function recordQuotaEpisode(
  state,
  {
    job,
    stage,
    result,
    wait,
    stale,
    route,
    synthetic,
    adapter = state.options.adapter,
    modelsHash = hash(state.options.models ?? {}),
    role = 'agent',
  },
) {
  synthetic = synthetic || result.quotaSource === 'synthetic';
  const typed = typeof result.quotaEvidence?.source === 'string' && result.quotaEvidence.kind === 'quota';
  const source = synthetic
    ? 'synthetic'
    : wait !== 'provider'
      ? 'access_check'
      : adapter === 'api'
        ? result.reason === 'api_throttle_backoff'
          ? 'api_backoff'
          : 'api_retry_after'
        : typed
          ? 'typed_provider_event'
          : 'unattributed_deadline';
  (state.quotaEpisodes ??= []).push({
    at: new Date().toISOString(),
    role,
    adapter,
    job: job.id,
    stage,
    scopeHash: job.scopeHash,
    modelsHash,
    route,
    sessionId: job.sessionId ?? null,
    reason: result.reason ?? null,
    source,
    evidenceSource: typed ? result.quotaEvidence.source.slice(0, 80) : null,
    provenance: synthetic ? 'synthetic' : 'live',
    providerInvoked: result.providerInvoked !== false,
    providerRetryAt: typeof result.retryAt === 'string' ? result.retryAt : null,
    staleProviderReset: stale,
    wait,
    retryAt: state.quotaWaits?.[role]?.retryAt ?? state.retryAt ?? null,
    ...(synthetic ? { synthetic: true } : {}),
  });
  state.quotaEpisodes = state.quotaEpisodes.slice(-40);
}

export function settleQuotaEpisodes(
  state,
  {
    job,
    result,
    dispatchedAt,
    route,
    synthetic,
    adapter = state.options.adapter,
    modelsHash = hash(state.options.models ?? {}),
  },
) {
  if (!['completed', 'quota', 'blocked', 'failed'].includes(result.status)) return;
  for (const e of state.quotaEpisodes ?? []) {
    if (
      e.outcome !== undefined ||
      e.adapter !== adapter ||
      e.job !== job.id ||
      e.scopeHash !== job.scopeHash ||
      e.modelsHash !== modelsHash ||
      hash(e.route) !== hash(route) ||
      e.sessionId !== (job.sessionId ?? null) ||
      Date.parse(e.at) > dispatchedAt ||
      !Number.isFinite(Date.parse(e.retryAt)) ||
      Date.parse(e.retryAt) > dispatchedAt
    )
      continue;
    Object.assign(e, {
      outcome: result.status,
      recovered: result.status === 'completed',
      settledAt: new Date().toISOString(),
      resumedProvenance: synthetic ? 'synthetic' : 'live',
      resumedProviderInvoked: result.providerInvoked !== false,
    });
  }
}

export const verifiedLiveReset = e =>
  e?.source === 'typed_provider_event' &&
  e.provenance === 'live' &&
  e.synthetic !== true &&
  e.recovered === true &&
  e.resumedProvenance === 'live' &&
  e.resumedProviderInvoked === true &&
  e.wait === 'provider' &&
  e.staleProviderReset !== true;

export function adapterQuotaRecovery(options) {
  const adapter = options.adapter;
  const clientMode =
    options.clientMode ??
    (adapter === 'codex' ? 'codex-exec' : adapter === 'antigravity' ? 'antigravity-cli' : adapter);
  const contract = evaluateAdapterContract({ adapter, clientMode });
  const typedResetContract =
    adapter === 'antigravity' || adapter === 'antigravity-sdk'
      ? ANTIGRAVITY_CAPABILITIES.quota.typedResetContract
      : contract.capabilities.quotaDeadlineMetadata.supported;
  const automatic = !['antigravity', 'antigravity-sdk'].includes(adapter) && typedResetContract;
  const reason =
    adapter === 'antigravity' || adapter === 'antigravity-sdk'
      ? 'Antigravity has no typed reset contract; native automatic quota recovery remains unqualified.'
      : contract.requiresSupervisorWrapper
        ? 'Automatic wait-after-quota recovery requires `chalko supervisor` wrapper; live natural quota exhaust->wait->resume remains unproven.'
        : null;
  return {
    adapter,
    clientMode,
    automatic,
    typedResetContract,
    accessChecks: !['antigravity', 'antigravity-sdk'].includes(adapter),
    passiveHooks: contract.passiveHooksSupported,
    requiresSupervisorWrapper: contract.requiresSupervisorWrapper,
    evidenceLevel: contract.capabilities.quotaDeadlineMetadata.evidence,
    verifiedLive:
      adapter === 'antigravity' || adapter === 'antigravity-sdk' ? ANTIGRAVITY_CAPABILITIES.quota.verifiedLive : false,
    scope: 'Protocol capability only; successful synthetic recovery is not live account qualification.',
    reason,
  };
}

export function currentWaitingQuotaRole(state, waits = reconcileQuotaWaits(state, { mutate: false })) {
  if (state.status !== 'waiting_limit' && state.resumeAfterQuota !== true) return null;
  if (state.waitingQuotaRole === 'reviewer' && (hasReviewerRole(state) || waits.reviewer)) return 'reviewer';
  if (state.waitingQuotaRole === 'agent') return 'agent';
  if (slotHasWait(waits.reviewer) && !slotHasWait(waits.agent)) return 'reviewer';
  if (slotHasWait(waits.agent) && !slotHasWait(waits.reviewer)) return 'agent';
  return inferLegacyQuotaRole(state);
}

export function roleQuotaSummary(role, options, slot, waiting) {
  return {
    ...adapterQuotaRecovery(options),
    role,
    waiting,
    retryAt: waiting ? (slot?.retryAt ?? null) : null,
    retryAtSource: waiting ? (slot?.retryAtSource ?? null) : null,
    quotaRechecks: Number.isInteger(slot?.quotaRechecks) ? slot.quotaRechecks : 0,
    waitReason: waiting ? (slot?.reason ?? null) : null,
  };
}

export function quotaRecoverySummary(state) {
  const waits = reconcileQuotaWaits(state, { mutate: false });
  const waitingRole = currentWaitingQuotaRole(state, waits);
  const primaryRole = waitingRole ?? 'agent';
  const agentEntry = roleQuotaSummary(
    'agent',
    state.options,
    waits.agent,
    waitingRole === 'agent' || slotHasWait(waits.agent),
  );
  const byRole = { agent: agentEntry };
  if (hasReviewerRole(state) || waits.reviewer) {
    byRole.reviewer = roleQuotaSummary(
      'reviewer',
      roleOptions(state, 'reviewer'),
      waits.reviewer,
      waitingRole === 'reviewer' || slotHasWait(waits.reviewer),
    );
  }
  const primary = byRole[primaryRole] ?? agentEntry;
  return { ...primary, byRole };
}

export function stopSummary(state) {
  if (state.pendingMutation)
    return {
      kind: 'pending_mutation',
      reason: state.stopReason ?? 'Interrupted mutation requires explicit --reconcile',
    };
  if (state.status === 'paused') return { kind: 'paused', reason: state.stopReason ?? 'User paused' };
  if (state.status === 'waiting_limit') {
    const waits = reconcileQuotaWaits(state, { mutate: false });
    const role = currentWaitingQuotaRole(state, waits) ?? 'agent';
    const adapter = waits[role]?.adapter ?? state.waitingQuotaAdapter ?? roleOptions(state, role).adapter;
    return {
      kind: state.retryAtSource === 'recheck' ? 'quota_access_check' : 'quota_wait',
      role,
      adapter,
      reason: state.stopReason ?? null,
      retryAt: state.retryAt ?? null,
    };
  }
  if (
    !['running', 'pending', 'verified'].includes(state.status) &&
    state.stopDetail &&
    state.stopReason?.includes(state.stopDetail.reason)
  )
    return { ...state.stopDetail };
  return state.stopReason ? { kind: 'other', reason: state.stopReason } : null;
}

export function lifecycleReport(state) {
  return {
    stop: stopSummary(state),
    quotaRecovery: quotaRecoverySummary(state),
    quotaEpisodes: (state.quotaEpisodes ?? []).map(e => ({ ...e, verifiedLiveReset: verifiedLiveReset(e) })),
  };
}
