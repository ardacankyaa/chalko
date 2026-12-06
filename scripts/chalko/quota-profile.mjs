import { createHash } from 'node:crypto';
import { callOptionsFor } from './execution-options.mjs';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const MODEL = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
/** Extract literal request fields, never replay a command, permission or path. */
export function legacyRequestProfile(command, adapter) {
  if (
    !['claude', 'codex'].includes(adapter) ||
    !Array.isArray(command) ||
    !command.length ||
    command.length > 512 ||
    command.some(a => typeof a !== 'string' || a.length > 16384 || /[\0\r\n]/.test(a))
  )
    return null;
  const program = command[0].replaceAll('\\', '/').split('/').at(-1).toLowerCase();
  if (![adapter, adapter + '.exe'].includes(program)) return null;
  let model,
    effort,
    models = 0,
    efforts = 0;
  for (let i = 1; i < command.length; i++) {
    const arg = command[i];
    if (
      arg === '-m' ||
      arg.startsWith('--model=') ||
      arg.startsWith('--effort=') ||
      arg.startsWith('--config=model_reasoning_effort')
    )
      return null;
    if (arg === '--model') {
      if (++models > 1 || typeof command[i + 1] !== 'string' || !MODEL.test(command[i + 1])) return null;
      model = command[++i];
    } else if (adapter === 'claude' && arg === '--effort') {
      if (++efforts > 1 || !EFFORTS.has(command[i + 1])) return null;
      effort = command[++i];
    } else if (
      adapter === 'codex' &&
      ['--config', '-c'].includes(arg) &&
      typeof command[i + 1] === 'string' &&
      command[i + 1].startsWith('model_reasoning_effort')
    ) {
      const match = /^model_reasoning_effort="(low|medium|high|xhigh|max)"$/.exec(command[++i]);
      if (++efforts > 1 || !match) return null;
      effort = match[1];
    }
  }
  // Omitted fields stay omitted. This does not attest a provider default backend.
  return { model, effort, tier: 'unknown' };
}
export async function restoreLegacyQuotaProfiles(state, { readEvidence }) {
  if (!['claude', 'codex'].includes(state.options.adapter)) return;
  const candidates = [
    ...state.reviewJobs,
    ...(state.visualJob ? [state.visualJob] : []),
    ...Object.values(state.visualGroupProgress?.jobs ?? {}),
    ...(state.visualDiagnosisJob ? [state.visualDiagnosisJob] : []),
  ].filter(
    j =>
      !(j.lastOutcomeStatus === 'completed' && j.sessionAdapter === state.options.adapter) &&
      j.attempts > 0 &&
      !j.quotaRoute &&
      (state.status === 'waiting_limit' || j.quotaProfileUnavailable),
  );
  if (candidates.length > 200) throw Error('Legacy quota profile inventory exceeds task bound');
  for (const job of candidates) {
    // Review jobs run on the configured reviewer, visual diagnosis on the agent.
    const options = callOptionsFor(state.options, job, true),
      adapter = options.adapter,
      modelsHash = hash(options.models ?? {});
    const old = job.quotaProfileUnavailable;
    if (job.quotaPolicyOverrideHash === modelsHash || (old && old.modelsHash !== modelsHash)) continue;
    const failure =
      old?.evidence ??
      (state.reviewFailures ?? [])
        .filter(r => r.jobId === job.id && r.scopeHash === job.scopeHash && r.revision === state.revision)
        .at(-1);
    if (failure?.outcomeStatus && failure.outcomeStatus !== 'quota') continue;
    const bound =
      failure && failure.jobId === job.id && failure.scopeHash === job.scopeHash && failure.revision === state.revision;
    const record = bound ? await readEvidence(failure) : null;
    // Another scope may have caused the global quota wait after a non-quota error.
    if (record && record.status !== 'quota') continue;
    const purpose = old?.purpose ?? job.sessionPurpose ?? job.purpose ?? null,
      originalSessionId = old ? old.originalSessionId : (job.sessionId ?? null);
    const profile =
      record &&
      record.status === 'quota' &&
      (record.sessionId ?? null) === originalSessionId &&
      (record.sessionId == null ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record.sessionId)) &&
      (record.purpose ?? null) === purpose
        ? legacyRequestProfile(record.command, adapter)
        : null;
    if (profile) {
      job.quotaRoute = {
        adapter,
        modelsHash,
        purpose,
        ...profile,
        provenance: 'legacy_invocation_log',
        evidenceLogHash: failure.logHash,
      };
      job.sessionAdapter = adapter;
      job.sessionId = record.sessionId ?? undefined;
      job.sessionPurpose = record.purpose ?? undefined;
      delete job.quotaProfileUnavailable;
    } else
      job.quotaProfileUnavailable = {
        adapter,
        modelsHash,
        purpose,
        scopeHash: job.scopeHash,
        originalSessionId,
        evidence: failure
          ? {
              jobId: failure.jobId,
              scopeHash: failure.scopeHash,
              revision: failure.revision,
              log: failure.log,
              logHash: failure.logHash,
              outcomeStatus: failure.outcomeStatus,
            }
          : null,
      };
  }
}
export function quotaProfileUnavailable(state, job, options = state.options) {
  const blocked = job.quotaProfileUnavailable,
    modelsHash = hash(options.models ?? {});
  return (
    !!blocked &&
    blocked.adapter === options.adapter &&
    blocked.scopeHash === job.scopeHash &&
    blocked.modelsHash === modelsHash &&
    blocked.purpose === (job.purpose ?? null) &&
    job.quotaPolicyOverrideHash !== modelsHash
  );
}
/** Explicit CLI routing fields select a new policy, not proof of the old request. */
export function recordRoutingOverride(state) {
  const modelsHash = hash(state.options.models ?? {});
  let recorded = false;
  for (const job of [
    ...(state.reviewJobs ?? []),
    ...(state.visualJob ? [state.visualJob] : []),
    ...Object.values(state.visualGroupProgress?.jobs ?? {}),
    ...(state.visualDiagnosisJob ? [state.visualDiagnosisJob] : []),
  ])
    if (job.quotaProfileUnavailable && callOptionsFor(state.options, job, true) === state.options) {
      job.quotaPolicyOverrideHash = modelsHash;
      recorded = true;
    }
  if (recorded) {
    state.events ??= [];
    state.events.push({
      at: new Date().toISOString(),
      type: 'routing-policy-selected',
      detail: { source: 'explicit_cli_fields', modelsHash, originalProfileUnattested: true },
    });
    state.events = state.events.slice(-200);
  }
}

/** An explicit provider switch changes whose quota applies, never the saved provider deadline.
 * Called by explicit resume or trusted gate policy, after pause/uncertain-mutation guards. Model/effort changes alone do not qualify. */
export function selectProviderQuota(state, previousAdapter, { now = Date.now() } = {}) {
  const adapter = state.options.adapter;
  if (adapter === previousAdapter || state.pendingMutation || state.active?.kind === 'repair') return false;
  const adapters = new Set(['claude', 'codex', 'antigravity', 'antigravity-sdk', 'api', 'opencode']);
  if (!adapters.has(adapter) || !adapters.has(previousAdapter) || !Number.isFinite(now))
    throw Error('Invalid provider quota selection');
  const previous = state.providerQuotaWaits ?? {};
  if (
    !previous ||
    typeof previous !== 'object' ||
    Array.isArray(previous) ||
    Object.keys(previous).some(k => !adapters.has(k)) ||
    Object.values(previous).some(
      v =>
        !v ||
        typeof v !== 'object' ||
        Array.isArray(v) ||
        (v.retryAt !== null && (typeof v.retryAt !== 'string' || v.retryAt.length > 100)),
    )
  )
    throw Error('Invalid provider quota checkpoint');
  const waits = { ...previous },
    pending = state.status === 'waiting_limit' || state.resumeAfterQuota === true;
  // A wait the separate reviewer (or a second reviewer) hit belongs to that reviewer, not to the agent being switched; leave it.
  const owner = (state.quotaEpisodes ?? []).filter(e => e?.outcome === undefined).at(-1)?.adapter;
  if (
    pending &&
    (state.options.reviewAdapter || state.options.secondReviewAdapter) &&
    owner &&
    owner !== previousAdapter
  )
    return false;
  // A wait remembers whether its time is the provider's reset or a scheduled access check (harness.mjs recordQuotaWait), and how many
  // checks that provider already used; switching back restores both instead of treating a check time as a reset.
  const rechecks = Number.isInteger(state.quotaRechecks) && state.quotaRechecks > 0 ? state.quotaRechecks : undefined;
  if (pending)
    waits[previousAdapter] = {
      retryAt: typeof state.retryAt === 'string' ? state.retryAt : null,
      reason: typeof state.stopReason === 'string' ? state.stopReason.slice(0, 2000) : null,
      ...(state.retryAtSource === 'recheck' ? { source: 'recheck' } : {}),
      ...(rechecks ? { rechecks } : {}),
    };
  state.providerQuotaWaits = waits;
  state.resumeAfterQuota = false;
  delete state.retryAtSource;
  delete state.quotaRechecks;
  const selected = waits[adapter],
    deadline = Date.parse(selected?.retryAt);
  if (Number.isInteger(selected?.rechecks) && selected.rechecks > 0) state.quotaRechecks = selected.rechecks;
  if (selected && (!Number.isFinite(deadline) || deadline > now)) {
    state.status = 'waiting_limit';
    state.retryAt = selected.retryAt;
    state.stopReason = selected.reason || 'rate_limit';
    if (selected.source === 'recheck') state.retryAtSource = 'recheck';
  } else {
    if (pending) state.status = 'pending';
    delete state.retryAt;
    if (pending) state.stopReason = null;
  }
  state.events ??= [];
  state.events.push({
    at: new Date(now).toISOString(),
    type: 'quota-provider-selected',
    detail: {
      previousAdapter,
      adapter,
      previousRetryAt: waits[previousAdapter]?.retryAt ?? null,
      selectedRetryAt: state.retryAt ?? null,
    },
  });
  state.events = state.events.slice(-200);
  return true;
}
