import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { hash, checkJourneysMatch } from './evidence.mjs';
import { bindContractEvidenceVerdicts } from './contract-evidence.mjs';
import {
  reviewResolutionContext,
  settleReview,
  applyReviewVerdicts,
  restatedFindings,
  restoreArchivedFindingIds,
  verifyCurrentSourceAnchors,
} from './review-resolution.mjs';
import { recordDeltaBase } from './review-delta.mjs';
import { recordFinding } from './metrics.mjs';
import { jobReviewerOptions, routeIsCurrent, routeMatchesCurrent } from './execution-options.mjs';
import { event } from './task-events.mjs';
import { within, stateLogRoot, rememberProcessTermination } from './harness-policy.mjs';
import { parseReview } from './harness-review-parse.mjs';
import { sealed, readBoundLog, validLog, sealedFindingCopy } from './harness-seals.mjs';
import { completeScopeRecheck } from './scope-recheck.mjs';
import { saveTask } from './harness-checkpoint.mjs';

export function recordReviewFailure(state, job, reason, result = {}) {
  state.reviewFailures = (state.reviewFailures || []).filter(f => f.jobId !== job.id);
  state.reviewFailures.push({
    jobId: job.id,
    scopeHash: job.scopeHash,
    revision: state.revision,
    reason,
    ...(reason === 'timeout' ? { kind: 'timeout' } : {}),
    ...(result.transport?.contractCoverageLimit
      ? { contractCoverageLimit: result.transport.contractCoverageLimit }
      : {}),
    log: result.log || null,
    logHash: result.logHash || null,
    outcomeStatus: result.status ?? null,
    at: new Date().toISOString(),
  });
  event(state, 'review-incomplete', { jobId: job.id, reason });
}
export async function stopIncompleteReviewScopes(state) {
  const incomplete = (state.reviewFailures || []).filter(f =>
    state.reviewJobs.some(j => j.id === f.jobId && j.scopeHash === f.scopeHash),
  );
  if (!incomplete.length) return false;
  const scopeFailure = 'Incomplete review scopes: ' + incomplete.map(f => f.jobId + ': ' + f.reason).join('; ');
  state.status = 'blocked';
  state.stopReason =
    state.stopReason && !state.stopReason.includes(scopeFailure)
      ? state.stopReason + '; ' + scopeFailure
      : state.stopReason || scopeFailure;
  await saveTask(state);
  return true;
}
/** Reuse only a completed, hash-checked read-only result bound to this task, scope, revision and model profile. Missing binding on an
 * older checkpoint is not adoption evidence. Parsing, coverage and prior-verdict settlement still use the ordinary acceptance path. */
export async function adoptedReview(state, job) {
  const record = job.completedLog;
  if (!record) return null;
  delete job.completedLog;
  const reviewer = jobReviewerOptions(state.options, job);
  const matches = b =>
    b?.taskId === state.id &&
    b.jobId === job.id &&
    b.scopeHash === job.scopeHash &&
    b.revision === state.revision &&
    b.adapter === reviewer.adapter &&
    b.modelsHash === hash(reviewer.models ?? {}) &&
    b.readOnly === true &&
    (job.contractItems?.length ? routeMatchesCurrent(reviewer, b.route) : routeIsCurrent(reviewer, b.route));
  try {
    const logRoot = stateLogRoot(state.root, record.log);
    if (!matches(record) || !logRoot || !within(logRoot, resolve(state.root, record.log))) return null;
    const info = await lstat(resolve(state.root, record.log));
    if (!info.isFile() || info.nlink !== 1 || info.size > 8 * 1024 * 1024 || !(await validLog(state, record)))
      return null;
    const raw = await readBoundLog(state, record);
    if (
      raw.status !== 'completed' ||
      !matches(raw.invocation) ||
      raw.invocation.id !== record.id ||
      hash(raw.invocation.route) !== hash(record.route)
    )
      return null;
    if (
      rememberProcessTermination(state, raw, {
        origin: 'provider',
        jobId: job.id,
        stage: 'source-review',
        readOnly: true,
        dispatchId: record.id,
        log: record.log,
        logHash: record.logHash,
        adopted: true,
      })
    ) {
      await saveTask(state);
      return null;
    }
    const required = reviewResolutionContext(state, job).findings.filter(f => f.status !== 'resolved');
    if (required.some(f => !raw.reviewTransport?.priorFindings?.includes(f.id))) return null;
    return {
      ...raw,
      log: record.log,
      logHash: record.logHash,
      route: record.route,
      transport: raw.reviewTransport,
      reviewPurpose: raw.purpose,
      adopted: true,
    };
  } catch {
    return null;
  }
}
export function inlineContextRequest(text, purpose) {
  if (purpose !== 'inline-review' || typeof text !== 'string') return null;
  let data;
  try {
    data = JSON.parse(
      text
        .trim()
        .replace(/^\x60{3}(?:json)?\s*/, '')
        .replace(/\s*\x60{3}$/, ''),
    );
  } catch {
    return null;
  }
  if (data?.needsContext !== true) return null;
  if (
    Object.keys(data).some(k => !['needsContext', 'reason'].includes(k)) ||
    typeof data.reason !== 'string' ||
    !data.reason.trim() ||
    data.reason.length > 2000
  )
    throw Error('Ambiguous inline context request; no coverage accepted');
  return data.reason;
}
const RETRYABLE_SOURCE_REVIEW = /^Agent review was not structured JSON$/;
export async function acceptSourceReview(state, job, result, pending, { canRetry = false } = {}) {
  try {
    const contextReason = inlineContextRequest(result.text, result.reviewPurpose);
    const reviewAdapter = jobReviewerOptions(state.options, job).adapter;
    if (contextReason && reviewAdapter === 'api') throw Error('API review needs supporting context: ' + contextReason);
    if (contextReason && ['opencode', 'antigravity'].includes(reviewAdapter)) {
      const reason =
        (reviewAdapter === 'antigravity' ? 'Antigravity ACP' : 'OpenCode') +
        ' review needs supporting context: ' +
        contextReason;
      delete job.completedLog;
      recordReviewFailure(state, job, reason, result);
      return reason;
    }
    if (contextReason) {
      delete job.completedLog;
      job.nativeReviewRequired = true;
      job.contextRequestReason = contextReason;
      event(state, 'review-context-requested', { jobId: job.id, reason: contextReason, log: result.log });
      pending.push(job);
      return null;
    }
    const delta = result.transport?.mode === 'delta' ? result.transport : null,
      { priorFindings, ...parsed } = parseReview(
        result.text,
        delta ? { ...job, files: delta.inspectedFiles } : job,
        state.manifest,
      ),
      settled = settleReview({ ...parsed, priorFindings }, result.transport, job);
    if (parsed.contractVerdicts) parsed.contractVerdicts = bindContractEvidenceVerdicts(state, parsed.contractVerdicts);
    await verifyCurrentSourceAnchors(state, settled.verdicts);
    parsed.reviewedFiles = settled.reviewedFiles;
    parsed.coverageLimits = settled.coverageLimits;
    parsed.findings = restoreArchivedFindingIds(state, job, result.transport, parsed.findings);
    const open = [...settled.verdicts].filter(([, v]) => v.status === 'unresolved').map(([id]) => id);
    // Preserve the original ID when the new report corroborates the same defect and location.
    const restated = restatedFindings(
      parsed.findings,
      state.findings.filter(f => open.includes(f.id)),
    );
    if (restated.size) {
      parsed.findings = parsed.findings.filter(f => !restated.has(f.id));
      event(state, 'restated-findings-dropped', {
        jobId: job.id,
        ids: [...restated.keys()],
        priors: [...restated.values()],
      });
    }
    delete job.formatRetryScope;
    delete job.formatRetryReason;
    state.reviewFailures = (state.reviewFailures || []).filter(f => f.jobId !== job.id);
    const openIds = [...new Set([...parsed.findings.map(f => f.id), ...open])];
    // The sealed record keeps a copy of every finding it leaves open (F1 review A): a finding deleted from, or resolved in, task.json
    // without a sealed verdict is restored from here (restoreSealedFindings) and must be judged again.
    const openFindings = openIds.flatMap(id => {
      const finding = parsed.findings.find(f => f.id === id) ?? state.findings.find(f => f.id === id);
      if (!finding) return [];
      const anchor = settled.verdicts.get(id)?.currentAnchor;
      return [sealedFindingCopy(anchor ? { ...finding, ...anchor, jobId: job.id } : finding)];
    });
    const record = await sealed(state, {
      ...parsed,
      ...(job.contractItems?.length ? { contractAdapter: reviewAdapter } : {}),
      reviewAdapter,
      ...(job.secondOpinion === true ? { secondOpinion: true } : {}),
      findings: openIds,
      openFindings,
      jobId: job.id,
      scopeHash: job.scopeHash,
      revision: state.revision,
      status: 'completed',
      log: result.log,
      logHash: result.logHash,
      sessionId: result.sessionId,
      route: result.route,
      transport: result.transport,
      ...(result.adopted ? { adopted: true } : {}),
      priorVerdicts: Object.fromEntries([...settled.verdicts].map(([id, v]) => [id, v.status])),
    });
    state.reviews.push(record);
    for (const f of parsed.findings) recordFinding(state, f);
    applyReviewVerdicts(state, settled.verdicts, record);
    completeScopeRecheck(state, job, record);
    await recordDeltaBase(state, job, record);
    if (result.adopted) event(state, 'review-adopted', { jobId: job.id, log: result.log });
    event(state, 'source-reviewed', {
      id: job.id,
      findings: parsed.findings.length,
      files: parsed.reviewedFiles.length,
    });
  } catch (e) {
    delete job.completedLog;
    const retryKey = state.revision + '|' + job.scopeHash;
    if (
      !result.adopted &&
      Array.isArray(pending) &&
      canRetry &&
      job.formatRetryScope !== retryKey &&
      RETRYABLE_SOURCE_REVIEW.test(e.message)
    ) {
      job.formatRetryScope = retryKey;
      job.formatRetryReason = e.message;
      event(state, 'source-review-retried', { jobId: job.id, reason: e.message, log: result.log ?? null });
      pending.push(job);
      return null;
    }
    recordReviewFailure(state, job, e.message, result);
  }
  return null;
}
export const passedChecks = state =>
  state.manifest.checks
    .filter(
      c =>
        c.required !== false &&
        (e =>
          e?.status === 'passed' &&
          e.exitCode === 0 &&
          e.revision === state.revision &&
          e.endRevision === state.revision &&
          checkJourneysMatch(c, e))(state.evidence.filter(e => e.checkId === c.id).at(-1)),
    )
    .map(c => c.id);
