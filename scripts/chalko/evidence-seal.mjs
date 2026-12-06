import { createHmac, timingSafeEqual } from 'node:crypto';
import { ownerEvidenceKeyInfo } from './owner-records.mjs';

/** Evidence seals (F1). The gated agent can write `.chalko/task.json` and `.chalko/logs/`, so an unkeyed log hash proves nothing: the
 * agent can append a record and a matching log. Every record whose reuse can skip a check or a review, or that can make the gate say
 * Verified, carries an HMAC-SHA256 over its canonical form under a per-project key kept in owner data outside the project
 * (owner-records.mjs). The record includes its logHash, so the seal also binds the log bytes that validLog hashes.
 * A record without a valid seal (legacy checkpoint, forged or edited record) is never reused and never counts as current evidence. */
export const SEAL_VERSION = 'v1';
const DOMAIN = 'chalko-evidence-seal-v1\n';
const keys = new Map();
const cacheKey = root => (process.env.CHALKO_OWNER_DATA_DIR ?? '') + '\0' + root;

const rotations = new Map();
/** Loads (create: true also creates, and rotates a possibly exposed key) the project's evidence key and caches it in this process
 * only. Never logged or exported. refresh re-reads the owner file, so a planted hard link or a rotation is noticed at task start. */
export async function loadEvidenceKey(root, { create = false, refresh = false } = {}) {
  const id = cacheKey(root),
    cached = keys.get(id);
  if (cached && !refresh) return cached;
  let info;
  try {
    info = await ownerEvidenceKeyInfo(root, { create });
  } catch (error) {
    keys.delete(id);
    throw error;
  }
  if (info.key) keys.set(id, info.key);
  else keys.delete(id);
  if (info.rotated) rotations.set(id, info.rotated);
  return info.key;
}
/** Why the key was rotated since the last call (once), or null. */
export function takeKeyRotation(root) {
  const id = cacheKey(root),
    reason = rotations.get(id) ?? null;
  rotations.delete(id);
  return reason;
}
/** The key already loaded for this root in this process, or null. Lets synchronous rebinding re-seal what it verified. */
export const cachedEvidenceKey = root => keys.get(cacheKey(root)) ?? null;

/** Stable JSON: the record as it round-trips through task.json, object keys sorted at every level, the seal itself left out. */
export function canonicalEvidence(record) {
  const sort = value =>
    Array.isArray(value)
      ? value.map(sort)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map(k => [k, sort(value[k])]),
          )
        : value;
  const { seal, ...rest } = record;
  return JSON.stringify(sort(JSON.parse(JSON.stringify(rest))));
}
const macOf = (key, record) =>
  createHmac('sha256', key)
    .update(DOMAIN + canonicalEvidence(record))
    .digest();
// A narrower seal over the log reference alone: it proves the harness wrote that log with those bytes, so a bare {log, logHash}
// reference (a finding's diagnosis log, a historical visual review re-read from its log) stays checkable even when unrelated record
// metadata was edited. It never makes the record itself valid.
const LOG_DOMAIN = 'chalko-log-seal-v1\n';
const logMacOf = (key, record) =>
  createHmac('sha256', key)
    .update(LOG_DOMAIN + JSON.stringify([record.log, record.logHash, record.evidenceTask]))
    .digest();
const SEAL_PATTERN = new RegExp('^' + SEAL_VERSION + '\\.[0-9a-f]{64}$');
function macMatches(given, expected) {
  if (typeof given !== 'string' || !SEAL_PATTERN.test(given)) return false;
  const raw = Buffer.from(given.slice(SEAL_VERSION.length + 1), 'hex');
  return raw.length === expected.length && timingSafeEqual(raw, expected);
}

/** Seals the record in place. Call after every trust-relevant field (including log and logHash) is final. */
export function sealEvidence(key, record) {
  if (!key) throw Error('CHALKO evidence key unavailable; evidence cannot be sealed');
  if (typeof record.log === 'string' && typeof record.logHash === 'string')
    record.logSeal = SEAL_VERSION + '.' + logMacOf(key, record).toString('hex');
  else delete record.logSeal;
  record.seal = SEAL_VERSION + '.' + macOf(key, record).toString('hex');
  return record;
}
/** 'valid', 'unsigned' (no seal, e.g. a legacy checkpoint) or 'invalid' (wrong key, edited or forged record). */
export function sealStatus(key, record) {
  if (!record || typeof record !== 'object') return 'invalid';
  if (record.seal === undefined) return 'unsigned';
  return key && macMatches(record.seal, macOf(key, record)) ? 'valid' : 'invalid';
}
/** True when the record carries a valid log seal for its own log and logHash (the log, not the rest of the record). */
const taskOrigin = state => (state.origin === 'gate' ? 'gate' : 'cli');
const belongsToTask = (state, record) =>
  typeof state?.id === 'string' &&
  record?.evidenceTask?.id === state.id &&
  record.evidenceTask.origin === taskOrigin(state);
export function sealTaskEvidence(key, state, record) {
  return sealEvidence(
    key,
    JSON.parse(JSON.stringify({ ...record, evidenceTask: { id: state.id, origin: taskOrigin(state) } })),
  );
}
export function taskSealStatus(key, state, record) {
  const status = sealStatus(key, record);
  return status === 'valid' && !belongsToTask(state, record) ? 'invalid' : status;
}
export function logSealValid(key, state, record) {
  return (
    !!key &&
    belongsToTask(state, record) &&
    typeof record.log === 'string' &&
    typeof record.logHash === 'string' &&
    macMatches(record.logSeal, logMacOf(key, record))
  );
}
/** Every sealed record of a checkpoint, in a fixed order (two parses of the same task.json give aligned lists). */
export function sealedRecords(task) {
  const list = v => (Array.isArray(v) ? v : []);
  return [
    ...list(task?.reviews),
    ...list(task?.evidence),
    ...list(task?.visualReviews),
    ...list(task?.visualDiagnoses),
    ...list(task?.reviewJobs).map(j => j?.completedLog),
    ...Object.values(task?.visualGroupProgress?.done ?? {}),
    task?.reviewDeltaBase,
  ];
}
/** A worktree seeded from the main folder has its own key. Each rewritten record is re-sealed for the worktree only when its original
 * verified under the main folder's key; any other record loses its seal and runs again in the worktree. */
export function resealCopiedEvidence(original, rewritten, fromKey, toKey) {
  const before = sealedRecords(original),
    after = sealedRecords(rewritten);
  if (before.length !== after.length) throw Error('Copied checkpoint does not match its source');
  after.forEach((record, i) => {
    if (!record || typeof record !== 'object') return;
    if (fromKey && toKey && sealStatus(fromKey, before[i]) === 'valid') sealEvidence(toKey, record);
    else {
      delete record.seal;
      delete record.logSeal;
    }
  });
  return rewritten;
}
export const SEAL_LIMIT = {
  unsigned:
    'Saved evidence has no owner-key seal (checkpoint written before evidence sealing, or added outside the harness); it is not reused and needs a fresh run.',
  invalid:
    'Saved evidence seal does not verify (record or log edited after the harness wrote it, or a different owner key); it is not reused and needs a fresh run.',
};
