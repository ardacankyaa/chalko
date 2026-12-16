import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { inspectRepository } from '../../src/project/repository.mjs';
import { readScopeContext, formatScopeContext } from './context.mjs';
import { hash } from './evidence.mjs';
export const RECHECK_LIMITS = Object.freeze({ supportFiles: 8, supportBytes: 24000, pending: 8, history: 32 });
const failed = message => Object.assign(new Error(message), { code: 'invalid_scope_recheck' });
export function normalizeReviewSupport(paths = []) {
  if (!Array.isArray(paths) || paths.length > RECHECK_LIMITS.supportFiles)
    throw failed('Review support accepts at most ' + RECHECK_LIMITS.supportFiles + ' repository paths');
  for (const p of paths)
    if (
      typeof p !== 'string' ||
      !p ||
      p.length > 512 ||
      isAbsolute(p) ||
      /[\\:\x00-\x1f]/.test(p) ||
      p.split('/').some(s => !s || s === '.' || s === '..')
    )
      throw failed('Review support must use existing repository-relative paths');
  return [...new Set(paths)].sort();
}
export function scopeRecheckSupport(state) {
  const support = { ...(state.scopeReviewSupport ?? {}) };
  for (const request of state.reviewRechecks ?? [])
    if (['pending', 'active'].includes(request.status))
      support[request.scopeId] = normalizeReviewSupport(request.support);
  return support;
}
export function bindReviewSupport(job, manifest, paths = []) {
  const support = normalizeReviewSupport(paths);
  if (!support.length) return job;
  if (support.some(p => !manifest.files.includes(p)))
    throw failed('Review support path is not in the current repository inventory');
  const hashes = manifest.fileReviewHashes ?? manifest.fileHashes;
  const bound = scope => hash({ scope, support: support.map(p => [p, hashes[p]]) });
  return {
    ...job,
    supportFiles: support,
    scopeHash: bound(job.scopeHash),
    ...(job.legacyScopeHashes ? { legacyScopeHashes: job.legacyScopeHashes.map(bound) } : {}),
  };
}
async function checkedSupport(state, paths) {
  const support = normalizeReviewSupport(paths),
    context = await readScopeContext(state, { files: support }, { maxBytes: RECHECK_LIMITS.supportBytes });
  if (context.omitted.length) throw failed('Review support exceeds the bounded context; use smaller supporting files');
  return { support, context };
}
export async function requestScopeRecheck(state, scopeId, paths = []) {
  if (state.pendingMutation) throw failed('Recheck cannot bypass interrupted-mutation reconciliation');
  if (
    typeof scopeId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,120}$/.test(scopeId) ||
    !state.reviewJobs.some(j => j.id === scopeId)
  )
    throw failed('Unknown review scope: ' + String(scopeId));
  const pending = (state.reviewRechecks ?? []).filter(r => ['pending', 'active'].includes(r.status));
  if (pending.length >= RECHECK_LIMITS.pending || pending.some(r => r.scopeId === scopeId))
    throw failed('A scope recheck is already pending or the pending request bound was reached');
  let support;
  try {
    ({ support } = await checkedSupport({ ...state, manifest: await inspectRepository(state.root) }, paths));
  } catch (error) {
    throw failed(error.message);
  }
  const request = { id: randomUUID(), scopeId, support, requestedAt: new Date().toISOString(), status: 'pending' };
  state.reviewRechecks = [
    ...(state.reviewRechecks ?? [])
      .filter(r => r.status === 'completed')
      .slice(-(RECHECK_LIMITS.history - RECHECK_LIMITS.pending)),
    ...pending,
    request,
  ];
  return request;
}
export async function activateScopeRechecks(state) {
  const requests = (state.reviewRechecks ?? []).filter(r => ['pending', 'active'].includes(r.status));
  for (const request of requests) {
    const job = state.reviewJobs.find(j => j.id === request.scopeId);
    if (!job) throw failed('Requested review scope no longer exists: ' + request.scopeId);
    await checkedSupport(state, request.support);
  }
  for (const request of requests) {
    const job = state.reviewJobs.find(j => j.id === request.scopeId);
    state.scopeReviewSupport ??= {};
    state.scopeReviewSupport[job.id] = normalizeReviewSupport(request.support);
    if (request.status === 'pending') {
      request.supersededReviews = state.reviews
        .filter(r => r.jobId === job.id)
        .map(r => ({ jobId: r.jobId, scopeHash: r.scopeHash, revision: r.revision, log: r.log, logHash: r.logHash }));
      state.reviews = state.reviews.filter(r => r.jobId !== job.id);
      for (const key of ['sessionId', 'sessionAdapter', 'sessionPurpose', 'lastOutcomeStatus', 'lastReviewTransport'])
        delete job[key];
      request.status = 'active';
      request.startedAt = new Date().toISOString();
    }
    job.recheckId = request.id;
  }
}
export function completeScopeRecheck(state, job, record) {
  const request = (state.reviewRechecks ?? []).find(r => r.id === job.recheckId && r.status === 'active');
  if (!request) return;
  Object.assign(request, {
    status: 'completed',
    completedAt: new Date().toISOString(),
    revision: state.revision,
    log: record.log,
    logHash: record.logHash,
    inspectedSupport: request.support.filter(p => record.reviewedFiles.includes(p)),
  });
}
export async function scopeSupportingContext(state, job) {
  if (!job.supportFiles?.length) return '';
  const { context } = await checkedSupport(state, job.supportFiles);
  return (
    '\nExplicit supporting evidence for this scope (not additional assigned coverage). Read only to evaluate the current consumer contract and prior findings; list a supporting path in reviewedFiles only if actually inspected. The support paths and their content hashes remain dependencies of this scope on later resumes.\n' +
    formatScopeContext(context)
  );
}
