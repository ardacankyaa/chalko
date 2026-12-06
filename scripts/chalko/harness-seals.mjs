import { readFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hash, coversReviewJob } from './evidence.mjs';
import {
  loadEvidenceKey,
  cachedEvidenceKey,
  sealEvidence,
  sealTaskEvidence,
  taskSealStatus,
  logSealValid,
} from './evidence-seal.mjs';
import { sameScope } from './review-planner.mjs';
import { settleReviewFindings } from './review-resolution.mjs';
import { interruptionUnresolved } from './process-recovery.mjs';
import { event } from './task-events.mjs';
import { parseReview } from './harness-review-parse.mjs';
import { within, stateLogRoot, PROCESS_RECOVERY_REASON, rememberProcessTermination } from './harness-policy.mjs';

/** A sealed copy of an evidence record (evidence-seal.mjs): the JSON form task.json will hold, so later in-memory changes to shared
 * objects cannot drift from what was sealed. Call once every trust-relevant field, log and logHash included, is final. */
export async function sealed(state, record) {
  return sealTaskEvidence(await loadEvidenceKey(state.root, { create: true }), state, record);
}

export async function readBoundLog(state, record) {
  const text = await readFile(join(state.root, record.log), 'utf8');
  if (hash(text) !== record.logHash) throw Error('Execution log changed while reading');
  return JSON.parse(text);
}

/** Rebinds reviews, and the delta base, recorded under an earlier key formula to the current key when that formula gives the same
 * key for the current inputs (legacyKeys). The review saw the same inputs, so it stays current instead of being paid for again. */
export function adoptLegacyKeys(state, jobs = state.reviewJobs) {
  // A rebound record is re-sealed only when its seal verified before the rebinding (key loaded by the caller); otherwise it stays
  // unverifiable and runs again.
  const key = cachedEvidenceKey(state.root),
    rebind = (record, change) => {
      const valid = taskSealStatus(key, state, record) === 'valid';
      Object.assign(record, change);
      if (valid) sealEvidence(key, record);
    };
  for (const r of state.reviews ?? []) {
    const job = jobs.find(j => j.id === r.jobId);
    if (job && r.scopeHash !== job.scopeHash && job.legacyScopeHashes?.includes(r.scopeHash))
      rebind(r, { legacyScopeHash: r.scopeHash, scopeHash: job.scopeHash });
  }
  const base = state.reviewDeltaBase,
    job = base && jobs.find(j => j.id === base.jobId);
  if (
    job?.deltaContext &&
    typeof base.backendReview === 'boolean' &&
    base.backendReview === job.backendReview &&
    job.legacyDeltaContexts?.includes(base.deltaContext)
  )
    rebind(base, { deltaContext: job.deltaContext });
}

/** Saved output remains process evidence even when a legacy checkpoint accepted its quality report.
 * Inspection changes in-memory recovery state only; the execution owner persists its barrier. */
export function rememberSavedTermination(state, raw, record, receiptPath) {
  if (!raw?.termination || raw.termination.confirmed === true) return false;
  const dispatchId = raw.invocation?.id ?? record.dispatchId ?? null;
  const matches = p =>
    p?.log === record.log &&
    p.logHash === record.logHash &&
    (p.receiptPath ?? 'termination') === receiptPath &&
    (dispatchId === null || (p.dispatchId ?? null) === dispatchId);
  const episodes = [state.interruption, ...(state.interruptionHistory ?? [])];
  const acknowledged = episodes.some(
    e =>
      Number.isFinite(Date.parse(e?.reconciledAt)) &&
      !interruptionUnresolved(e) &&
      Array.isArray(e.processes) &&
      e.processes.some(matches),
  );
  // Acknowledgment invalidates the old cache; it never upgrades confirmed:false or rewrites the source log.
  if (!acknowledged && !state.interruption?.processes?.some(matches))
    rememberProcessTermination(state, raw, {
      origin: record.checkId ? 'check' : 'provider',
      ...(record.checkId
        ? { checkId: record.checkId }
        : {
            jobId: raw.invocation?.jobId ?? record.jobId ?? null,
            stage: raw.purpose ?? 'source-review',
            readOnly: raw.invocation?.readOnly !== false,
          }),
      dispatchId,
      log: record.log,
      logHash: record.logHash,
      receiptPath,
      saved: true,
      ...(record.id ? { adopted: true } : {}),
    });
  return true;
}

export async function savedLogProcessesValid(state, raw, record, seen, depth, receiptPath = '') {
  if (depth > 8) return false;
  let valid = !rememberSavedTermination(state, raw, record, receiptPath + 'termination');
  for (const field of ['groups', 'orchestrator'])
    if (Array.isArray(raw?.[field]))
      for (const [index, part] of raw[field].entries()) {
        if (
          !(await savedLogProcessesValid(state, part, record, seen, depth + 1, receiptPath + field + '/' + index + '/'))
        )
          valid = false;
        // A part's log is named inside its parent's log, which the parent record's seal binds through logHash.
        if (part?.log && part.logHash && !(await validLog(state, part, { seen, depth: depth + 1 }))) valid = false;
      }
  return valid;
}

/** Hash-checked, process-safe and (unless requireSeal is false) sealed evidence. The unkeyed hash alone is agent-writable (F1);
 * requireSeal:false is only for inspections that can add a barrier, never for reuse or verification. */
export async function validLog(state, record, { requireSeal = true, seen = new Set(), depth = 0 } = {}) {
  const key = record.log + '|' + record.logHash;
  if (depth > 8 || seen.has(key)) return false;
  try {
    const path = resolve(state.root, record.log || ''),
      logRoot = stateLogRoot(state.root, record.log);
    if (!record.logHash || !logRoot || !within(logRoot, path) || (await lstat(path)).isSymbolicLink()) return false;
    const text = await readFile(path, 'utf8');
    if (hash(text) !== record.logHash) return false;
    seen.add(key);
    if (!(await savedLogProcessesValid(state, JSON.parse(text), record, seen, depth))) return false;
    if (record.initialLog || record.initialLogHash) {
      const initialPath = resolve(state.root, typeof record.initialLog === 'string' ? record.initialLog : ''),
        initialRoot = stateLogRoot(state.root, record.initialLog);
      if (
        typeof record.initialLog !== 'string' ||
        typeof record.initialLogHash !== 'string' ||
        !record.initialLogHash ||
        !initialRoot ||
        !within(initialRoot, initialPath) ||
        (await lstat(initialPath)).isSymbolicLink()
      )
        return false;
      const initialText = await readFile(initialPath, 'utf8');
      if (hash(initialText) !== record.initialLogHash) return false;
      const initialRecord = {
        ...record,
        log: record.initialLog,
        logHash: record.initialLogHash,
        initialLog: undefined,
        initialLogHash: undefined,
      };
      if (!(await savedLogProcessesValid(state, JSON.parse(initialText), initialRecord, seen, depth + 1, 'initial/')))
        return false;
    }
    return !requireSeal || depth > 0 || (await evidenceSeal(state, record)) === 'valid';
  } catch {
    return false;
  } finally {
    seen.delete(key);
  }
}

const SEALED_COLLECTIONS = ['reviews', 'evidence', 'visualReviews', 'visualDiagnoses'];
const bareReference = record => Object.keys(record).every(k => k === 'log' || k === 'logHash');

/** 'valid', 'unsigned' or 'invalid' for a saved record. A bare {log, logHash} reference (a finding's diagnosis or visual log, a
 * historical visual review re-read from its log) is valid only when a record in this task carries a valid log seal for that log. */
export async function evidenceSeal(state, record) {
  const key = await loadEvidenceKey(state.root).catch(() => null);
  const status = taskSealStatus(key, state, record);
  if (status !== 'unsigned' || !bareReference(record)) return status;
  const sameLog = r => r?.log === record.log && r.logHash === record.logHash;
  const direct = SEALED_COLLECTIONS.some(name =>
    (state[name] ?? []).some(r => sameLog(r) && logSealValid(key, state, r)),
  );
  const inherited = (state.visualReviews ?? []).some(
    r => Array.isArray(r?.boundHistory) && r.boundHistory.some(sameLog) && taskSealStatus(key, state, r) === 'valid',
  );
  return direct || inherited ? 'valid' : 'unsigned';
}

const FINDING_COPY_FIELDS = [
  'id',
  'title',
  'severity',
  'path',
  'line',
  'expected',
  'actual',
  'detail',
  'reproduction',
  'evidence',
  'jobId',
  'origin',
  'category',
];
export const sealedFindingCopy = f =>
  Object.fromEntries(
    FINDING_COPY_FIELDS.filter(k => f[k] !== undefined).map(k => [k, JSON.parse(JSON.stringify(f[k]))]),
  );

/** A resolved finding counts as resolved only through a sealed review whose verdict resolved it (review-resolution.mjs records the
 * resolving log in finding.resolution). */
export async function sealedResolution(state, finding, key, source) {
  const proof = finding.resolution;
  if (!proof?.log) return false;
  const order = r => Number(/^\.chalko\/logs\/(\d+)-/.exec(r?.log ?? '')?.[1]);
  const resolved = (state.reviews ?? []).find(
    r =>
      r?.log === proof.log &&
      r.logHash === proof.logHash &&
      r.revision === proof.revision &&
      r.jobId === proof.jobId &&
      (!proof.scopeHash || r.scopeHash === proof.scopeHash) &&
      r.priorVerdicts?.[finding.id] === 'resolved' &&
      order(r) >= order(source) &&
      r.log !== source.log &&
      taskSealStatus(key, state, r) === 'valid',
  );
  return !!resolved && (await validLog(state, resolved));
}

/** Source findings that the latest sealed review of each job (or the sealed delta base, when no sealed review of its job remains) left
 * open, but that task.json no longer holds open: deleted, or marked resolved without a sealed verdict. task.json is agent-writable;
 * these copies are not. With restore, each missing finding is put back open (F1 review A). Accepted findings are exempt. */
export async function sealedOpenFindingGaps(state, { restore = false } = {}) {
  const key = await loadEvidenceKey(state.root).catch(() => null);
  if (!key) return [];
  const accepted = new Set((state.accepted ?? []).map(a => a.id)),
    latest = new Map();
  for (const r of state.reviews ?? [])
    if (typeof r?.jobId === 'string' && Array.isArray(r.openFindings) && taskSealStatus(key, state, r) === 'valid')
      latest.set(r.jobId, r);
  const base = state.reviewDeltaBase;
  if (
    base &&
    !latest.has(base.jobId) &&
    Array.isArray(base.openFindings) &&
    taskSealStatus(key, state, base) === 'valid'
  )
    latest.set(base.jobId, base);
  const gaps = [];
  for (const source of latest.values())
    for (const copy of source.openFindings) {
      if (!copy?.id || accepted.has(copy.id)) continue;
      const current = state.findings.find(f => f.id === copy.id);
      if (
        current &&
        hash(sealedFindingCopy(current)) === hash(copy) &&
        (['open', 'pending_verification'].includes(current.status) ||
          (current.status === 'resolved' && (await sealedResolution(state, current, key, source))))
      )
        continue;
      gaps.push(copy.id);
      if (!restore) continue;
      if (current) {
        for (const field of FINDING_COPY_FIELDS) delete current[field];
        Object.assign(current, sealedFindingCopy(copy), { status: 'open' });
        delete current.resolution;
      } else state.findings.push({ ...copy, status: 'open', revision: source.revision ?? state.revision });
      event(state, 'sealed-finding-restored', {
        id: copy.id,
        jobId: source.jobId,
        reason: current ? 'finding fields or resolution did not match sealed evidence' : 'missing from task state',
      });
    }
  return [...new Set(gaps)];
}

export async function inspectSavedProcessLogs(state) {
  const records = [
    ...(state.evidence ?? []),
    ...(state.reviews ?? []),
    ...(state.repairs ?? []),
    ...(state.visualReviews ?? []),
    ...(state.visualDiagnoses ?? []),
    ...(state.reviewJobs ?? []).map(j => j.completedLog),
    ...Object.values(state.visualGroupProgress?.done ?? {}),
    ...[state.interruption, ...(state.interruptionHistory ?? [])].flatMap(e =>
      Array.isArray(e?.processes) ? e.processes : [],
    ),
    ...(state.findings ?? []).flatMap(f => [
      { log: f.diagnosisLog, logHash: f.diagnosisLogHash },
      { log: f.visualLog, logHash: f.visualLogHash },
    ]),
  ];
  // Every saved log is still inspected for unconfirmed process termination, sealed or not: this can only add a recovery barrier.
  const seen = new Set();
  for (const record of records)
    if (record?.log && record.logHash) {
      const key = record.log + '|' + record.logHash;
      if (!seen.has(key)) {
        seen.add(key);
        await validLog(state, record, { requireSeal: false });
      }
    }
}

export function processRecoveryGate(state, gate) {
  if (interruptionUnresolved(state.interruption)) {
    gate.status = 'Blocked';
    if (!gate.reasons.includes(PROCESS_RECOVERY_REASON)) gate.reasons.push(PROCESS_RECOVERY_REASON);
  }
}

export const isCurrentSourceResolution = f =>
  f.status === 'resolved' && f.resolution?.method === 'explicit-current-source-verdict';

export async function readCurrentSourceVerdicts(state, manifest, job, record) {
  try {
    const text = await readFile(join(state.root, record.log), 'utf8');
    if (hash(text) !== record.logHash) return null;
    const raw = JSON.parse(text);
    if (raw.status !== 'completed' || raw.reviewTransport?.mode === 'delta') return null;
    // A saved review is re-read only for its verdicts on earlier findings; its own findings were bounded when it was accepted.
    const parsed = parseReview(raw.text, job, manifest, { checkLines: false });
    return {
      locations: raw.reviewTransport?.priorFindingLocations ?? {},
      verdicts: settleReviewFindings(parsed, raw.reviewTransport),
    };
  } catch {
    return null;
  }
}

export async function validCurrentSourceResolution(state, finding, manifest, jobs, isValidLog, sourceVerdicts) {
  const proof = finding.resolution;
  const job = jobs.find(
    j =>
      j.id === proof.jobId &&
      j.scopeHash === proof.scopeHash &&
      j.files.includes(proof.currentPath) &&
      !j.files.includes(finding.path),
  );
  if (!job) return false;
  const record = state.reviews.filter(r => r.jobId === job.id && r.scopeHash === job.scopeHash).at(-1);
  if (
    !coversReviewJob(job, record) ||
    record.log !== proof.log ||
    record.logHash !== proof.logHash ||
    record.priorVerdicts?.[finding.id] !== 'resolved' ||
    !record.reviewedFiles?.includes(proof.currentPath) ||
    !(await isValidLog(record))
  )
    return false;
  if (!sourceVerdicts.has(record)) sourceVerdicts.set(record, readCurrentSourceVerdicts(state, manifest, job, record));
  const dispatch = await sourceVerdicts.get(record),
    verdict = dispatch?.verdicts.get(finding.id);
  const origin = dispatch?.locations[finding.id];
  return (
    origin?.path === finding.path &&
    origin.line === finding.line &&
    verdict?.status === 'resolved' &&
    verdict.currentAnchor?.path === proof.currentPath &&
    verdict.currentAnchor.line === proof.currentLine &&
    verdict.evidence === proof.evidence
  );
}
