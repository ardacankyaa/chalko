import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { replaceFile } from '../../src/platform/atomic-replace.mjs';
import { ownCheckpoint } from '../lib/checkpoint-lock.mjs';

const LIMITS = Object.freeze({
  gate: 8 * 1024 * 1024,
  accepted: 4 * 1024 * 1024,
  'worktree-baseline': 128 * 1024,
  'prompt-baseline': 8 * 1024 * 1024,
  'install-policy': 1024 * 1024,
  'task-authority': 4096,
  'evidence-key': 4096,
  'evidence-key-state': 4096,
});
const SHA256 = /^[a-f0-9]{64}$/,
  HARNESSES = new Set(['claude', 'codex', 'antigravity']),
  HARNESS_PRIVATE = /^(?:\.chalko|\.vyrun|\.claude|\.codex|\.agents)\//;
const READ_CHUNK_BYTES = 65536,
  READ_RETRY_LIMIT = 3,
  LOCK_RETRY_LIMIT = 9,
  LOCK_RETRY_STEP_MS = 20;
const pause = ms => new Promise(done => setTimeout(done, ms));
const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const inside = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};

export class OwnerRecordError extends Error {
  constructor(kind, message, { code = 'CHALKO_OWNER_RECORD_INVALID', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'OwnerRecordError';
    this.kind = kind;
    this.code = code;
  }
}
export const isOwnerRecordError = (error, kind) =>
  Boolean(
    error && error.name === 'OwnerRecordError' && typeof error.kind === 'string' && (!kind || error.kind === kind),
  );

const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const isBoundedString = (value, max = 200) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
const isNullable = (value, check) => value === undefined || value === null || check(value);
const isSha256 = value => typeof value === 'string' && SHA256.test(value);

/** Safe repository-relative path without Windows separators, NULs, traversal segments or `.chalko/` / `.vyrun/`. */
export function isSafeRelativePath(path) {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 1024 &&
    !/[\\:\x00]/.test(path) &&
    !path.split('/').some(p => !p || p === '.' || p === '..') &&
    !path.startsWith('.chalko/') &&
    !path.startsWith('.vyrun/')
  );
}
const isSnapshotSafePath = path => isSafeRelativePath(path) && !HARNESS_PRIVATE.test(path);
const isHashMap = (value, { pathCheck = isSafeRelativePath, max = 10000 } = {}) =>
  isPlainObject(value) &&
  Object.keys(value).length <= max &&
  Object.entries(value).every(([k, v]) => pathCheck(k) && isSha256(v));
const isViewMap = (value, digestCheck = isSha256) =>
  isPlainObject(value) &&
  Object.keys(value).length <= 64 &&
  Object.entries(value).every(([k, v]) => isBoundedString(k, 200) && digestCheck(v));
const isAuthorityEntry = e =>
  isPlainObject(e) &&
  isBoundedString(e.taskId, 200) &&
  ['gate', 'cli'].includes(e.origin) &&
  ['audit', 'fix'].includes(e.mode) &&
  typeof e.trustChecks === 'boolean' &&
  typeof e.improveUX === 'boolean' &&
  ['auto', 'proposal', 'native'].includes(e.repairStrategy) &&
  (e.secondReview === undefined ||
    (isPlainObject(e.secondReview) &&
      ['claude', 'codex'].includes(e.secondReview.adapter) &&
      isPlainObject(e.secondReview.models) &&
      Object.keys(e.secondReview).every(k => ['adapter', 'models'].includes(k))));
const isAcceptedEntry = f => isPlainObject(f) && isBoundedString(f.id, 200);
const isGateVerification = v => {
  if (!isPlainObject(v) || typeof v.regressionTests !== 'boolean') return false;
  if (
    v.regression !== undefined &&
    v.regression !== null &&
    (!isPlainObject(v.regression) ||
      !isBoundedString(v.regression.status, 64) ||
      !isNullable(v.regression.revision, r => isBoundedString(r, 200)))
  )
    return false;
  if (
    v.validators !== undefined &&
    v.validators !== null &&
    (!isPlainObject(v.validators) ||
      !Array.isArray(v.validators.edited) ||
      !v.validators.edited.every(isSafeRelativePath) ||
      !isNullable(v.validators.revision, r => isBoundedString(r, 200)))
  )
    return false;
  return true;
};

/** Validates the inner `data` payload for an owner-record kind, throwing `OwnerRecordError` on malformed data. */
export const MAX_REMEMBERED_JOURNEYS = 64;

export function validateOwnerRecordPayload(kind, data) {
  const fail = (msg = 'Invalid CHALKO owner record') => {
    throw new OwnerRecordError(kind, msg);
  };
  if (!isPlainObject(data)) fail(kind === 'gate' ? 'Invalid CHALKO owner gate record' : 'Invalid CHALKO owner record');
  if (kind === 'accepted') {
    if (
      data.schema !== 1 ||
      !Array.isArray(data.findings) ||
      data.findings.length > 5000 ||
      !data.findings.every(isAcceptedEntry)
    )
      fail('Invalid CHALKO acceptance record');
    return data;
  }
  if (kind === 'task-authority') {
    if (data.schema !== 1 || !isAuthorityEntry(data.current) || !isNullable(data.previous, isAuthorityEntry))
      fail('Invalid CHALKO task-authority record');
    return data;
  }
  if (kind === 'worktree-baseline') {
    if (data.schema !== 1 || (data.endViews !== null && !isViewMap(data.endViews)))
      fail('Invalid CHALKO worktree-baseline record');
    return data;
  }
  if (kind === 'install-policy') {
    if (
      data.schema !== 1 ||
      (data.policyPin !== 'absent' && !isSha256(data.policyPin)) ||
      !isHashMap(data.validators, { pathCheck: isSafeRelativePath }) ||
      (data.dependencies !== undefined && data.dependencies !== 1)
    )
      fail('Invalid CHALKO install-policy record');
    return data;
  }
  if (kind === 'prompt-baseline') {
    if (
      data.schema !== 1 ||
      !isBoundedString(data.id, 200) ||
      !HARNESSES.has(data.harness) ||
      data.harness === 'antigravity' ||
      !isBoundedString(data.sessionId, 200) ||
      !isNullable(data.turnId, t => isBoundedString(t, 200))
    )
      fail('Invalid CHALKO prompt-baseline record');
    if (
      data.harness === 'codex' &&
      data.turnId !== undefined &&
      data.turnId !== null &&
      !isBoundedString(data.turnId, 200)
    )
      fail('Invalid CHALKO prompt-baseline record');
    // Capture writes { files: null } first to invalidate the previous prompt before scanning the repo.
    if (data.files === null) return data;
    if (
      (data.policyPin !== 'absent' && !isSha256(data.policyPin)) ||
      !isHashMap(data.files, { pathCheck: isSnapshotSafePath, max: 50000 })
    )
      fail('Invalid CHALKO prompt-baseline record');
    if (data.revision !== undefined && !isSha256(data.revision)) fail('Invalid CHALKO prompt-baseline record');
    if (data.journeysHash !== undefined && !isSha256(data.journeysHash)) fail('Invalid CHALKO prompt-baseline record');
    if (
      data.validators !== undefined &&
      (!Array.isArray(data.validators) ||
        data.validators.some(p => !isSnapshotSafePath(p) || !Object.hasOwn(data.files, p)))
    )
      fail('Invalid CHALKO prompt-baseline record');
    if (data.validatorError !== undefined && !isBoundedString(data.validatorError, 300))
      fail('Invalid CHALKO prompt-baseline record');
    if (data.dependencies !== undefined && data.dependencies !== 1) fail('Invalid CHALKO prompt-baseline record');
    if (data.capturedAt !== undefined && (!Number.isSafeInteger(data.capturedAt) || data.capturedAt < 0))
      fail('Invalid CHALKO prompt-baseline record');
    return data;
  }
  if (kind === 'gate') {
    if (
      data.schema !== 1 ||
      !isBoundedString(data.cycleId, 200) ||
      !Number.isSafeInteger(data.rounds) ||
      data.rounds < 0 ||
      !Array.isArray(data.sentImprovements) ||
      data.sentImprovements.some(s => !isBoundedString(s, 200)) ||
      !Array.isArray(data.history) ||
      data.history.some(h => !isPlainObject(h))
    )
      fail('Invalid CHALKO owner gate record');
    if (data.inProgress !== undefined && typeof data.inProgress !== 'boolean') fail('Invalid CHALKO owner gate record');
    if (
      data.agentTokens !== undefined &&
      (!Array.isArray(data.agentTokens) ||
        data.agentTokens.length > 20 ||
        data.agentTokens.some(n => !Number.isSafeInteger(n) || n < 0))
    )
      fail('Invalid CHALKO owner gate record');
    if (data.harness !== undefined && !HARNESSES.has(data.harness)) fail('Invalid CHALKO owner gate record');
    for (const k of [
      'sessionId',
      'taskId',
      'baselineId',
      'lastRevision',
      'lastContextHash',
      'lastTool',
      'baseHead',
      'startedAt',
      'lastAt',
    ]) {
      if (!isNullable(data[k], v => isBoundedString(v, 200))) fail('Invalid CHALKO owner gate record');
    }
    for (const k of [
      'suspended',
      'improvementRound',
      'lowRound',
      'preexistingRound',
      'criterionSent',
      'uiTouchedSent',
    ]) {
      if (data[k] !== undefined && typeof data[k] !== 'boolean') fail('Invalid CHALKO owner gate record');
    }
    if (
      data.lastDecision !== undefined &&
      data.lastDecision !== null &&
      !['allow', 'continue'].includes(data.lastDecision)
    )
      fail('Invalid CHALKO owner gate record');
    if (
      data.journeyStop !== undefined &&
      (!isPlainObject(data.journeyStop) ||
        !['Blocked', 'Needs review'].includes(data.journeyStop.status) ||
        !isSha256(data.journeyStop.fingerprint) ||
        !isNullable(data.journeyStop.path, p => isBoundedString(p, 300) && isSafeRelativePath(p)) ||
        !isBoundedString(data.journeyStop.reason, 1200))
    )
      fail('Invalid CHALKO journey gate status');
    if (
      data.protectedJourneys !== undefined &&
      (!Array.isArray(data.protectedJourneys) ||
        data.protectedJourneys.length > MAX_REMEMBERED_JOURNEYS ||
        !data.protectedJourneys.every(p => isBoundedString(p, 300) && isSafeRelativePath(p)))
    )
      fail('Invalid CHALKO protected journey paths');
    if (!isNullable(data.lastKind, v => isBoundedString(v, 64))) fail('Invalid CHALKO owner gate record');
    if (!isNullable(data.policyPin, p => p === 'absent' || isSha256(p))) fail('Invalid CHALKO owner gate record');
    if (
      data.acceptedPin !== undefined &&
      (!Array.isArray(data.acceptedPin) || data.acceptedPin.length > 5000 || !data.acceptedPin.every(isAcceptedEntry))
    )
      fail('Invalid CHALKO owner gate record');
    if (
      data.knownFindings !== undefined &&
      data.knownFindings !== null &&
      (!Array.isArray(data.knownFindings) ||
        data.knownFindings.length > 4000 ||
        data.knownFindings.some(s => !isBoundedString(s, 200)))
    )
      fail('Invalid CHALKO owner gate record');
    for (const k of ['carried', 'endHashes']) {
      if (!isNullable(data[k], m => isHashMap(m, { pathCheck: isSafeRelativePath })))
        fail('Invalid CHALKO owner gate record');
    }
    for (const k of ['carriedViews', 'endViews']) {
      if (!isNullable(data[k], v => isViewMap(v, d => isBoundedString(d, 200))))
        fail('Invalid CHALKO owner gate record');
    }
    if (
      data.lastEvaluated !== undefined &&
      data.lastEvaluated !== null &&
      (!isPlainObject(data.lastEvaluated) ||
        !isBoundedString(data.lastEvaluated.revision, 200) ||
        !isBoundedString(data.lastEvaluated.status, 64) ||
        !isNullable(data.lastEvaluated.contextHash, c => isBoundedString(c, 200)) ||
        !isNullable(data.lastEvaluated.journeysHash, isSha256))
    )
      fail('Invalid CHALKO owner gate record');
    if (data.verification !== undefined && data.verification !== null && !isGateVerification(data.verification))
      fail('Invalid CHALKO owner gate record');
    if (data.interruption !== undefined && data.interruption !== null && !isPlainObject(data.interruption))
      fail('Invalid CHALKO owner gate record');
    return data;
  }
  if (kind === 'evidence-key-state') {
    if (
      data.schema !== 1 ||
      !isBoundedString(data.keyId, 200) ||
      !isBoundedString(data.ino, 64) ||
      !isBoundedString(data.ctimeNs, 64)
    )
      fail('Invalid CHALKO evidence-key-state record');
    return data;
  }
  if (kind === 'evidence-key') {
    const key = typeof data.key === 'string' ? Buffer.from(data.key, 'base64') : null;
    if (data.algorithm !== 'HMAC-SHA256' || !isBoundedString(data.keyId, 200) || !key || key.length !== 32)
      fail('Invalid CHALKO evidence key');
    return data;
  }
  throw Error('Unknown CHALKO owner record');
}

async function ordinaryDirectory(path, create, kind) {
  if (create)
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new OwnerRecordError(kind, 'CHALKO owner data must use an ordinary directory');
  return realpath(path);
}
async function location(root, kind, create) {
  if (!Object.hasOwn(LIMITS, kind)) throw Error('Unknown CHALKO owner record');
  const project = await realpath(root),
    configured = process.env.CHALKO_OWNER_DATA_DIR ?? join(homedir(), '.chalko-owner');
  if (!isAbsolute(configured) || !basename(resolve(configured)))
    throw new OwnerRecordError(kind, 'CHALKO_OWNER_DATA_DIR must be an absolute directory');
  const requested = resolve(configured),
    parent = await realpath(dirname(requested)),
    base = join(parent, basename(requested));
  if (inside(project, base)) throw new OwnerRecordError(kind, 'CHALKO owner data must be outside the project');
  const home = await ordinaryDirectory(base, create, kind);
  if (inside(project, home)) throw new OwnerRecordError(kind, 'CHALKO owner data must be outside the project');
  const id = createHash('sha256')
    .update(process.platform === 'win32' ? project.toLowerCase() : project)
    .digest('hex');
  const folder = await ordinaryDirectory(join(home, id), create, kind);
  if (!inside(home, folder) || inside(project, folder))
    throw new OwnerRecordError(kind, 'Unsafe CHALKO owner data path');
  return { file: join(folder, kind + '.json'), folder, id, limit: LIMITS[kind] };
}

const fileIdentity = info => ({
  dev: info.dev,
  ino: info.ino,
  ctimeNs: info.ctimeNs,
  nlink: info.nlink,
  size: info.size,
});
const sameFileIdentity = (a, b) =>
  a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink && a.size === b.size;
const transientReadError = error =>
  error?.transientReplace === true ||
  (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code));

async function readVerifiedFile(file, folder, kind, limit, { singleLink = true } = {}) {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(limit) || (singleLink && info.nlink !== 1n)) {
    throw new OwnerRecordError(
      kind,
      kind === 'gate' ? 'Invalid CHALKO owner gate record' : 'Invalid CHALKO owner record',
    );
  }
  const actual = await realpath(file);
  if (!inside(folder, actual) || dirname(actual) !== folder)
    throw new OwnerRecordError(kind, 'Unsafe CHALKO owner record path');
  const handle = await open(actual, 'r');
  let total = 0,
    chunks = [];
  try {
    if (!sameFileIdentity(info, await handle.stat({ bigint: true }))) {
      throw Object.assign(new OwnerRecordError(kind, 'CHALKO owner record changed before reading'), {
        transientReplace: true,
      });
    }
    const bound = Math.min(limit + 1, Number(info.size) + 1),
      bufSize = Math.max(1, Math.min(bound, READ_CHUNK_BYTES));
    const buf = Buffer.alloc(bufSize);
    for (;;) {
      const remaining = limit + 1 - total;
      const toRead = Math.min(buf.length, remaining);
      if (toRead <= 0) break;
      const { bytesRead } = await handle.read(buf, 0, toRead, total);
      if (!bytesRead) break;
      total += bytesRead;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      if (total > limit) break;
    }
    if (total > limit) throw new OwnerRecordError(kind, 'Oversized CHALKO owner record');
    if (BigInt(total) !== info.size || !sameFileIdentity(info, await handle.stat({ bigint: true }))) {
      throw Object.assign(new OwnerRecordError(kind, 'CHALKO owner record changed while reading'), {
        transientReplace: true,
      });
    }
  } finally {
    await handle.close();
  }
  const after = await lstat(file, { bigint: true });
  if (!sameFileIdentity(info, after)) {
    throw Object.assign(new OwnerRecordError(kind, 'CHALKO owner record changed after reading'), {
      transientReplace: true,
    });
  }
  return { text: Buffer.concat(chunks, total).toString('utf8'), info: fileIdentity(info) };
}

async function cleanupOrphanedTemps(folder, kind) {
  const pattern = new RegExp('^' + escapeRegExp(kind) + '\\.json\\.[0-9a-f-]{8,36}\\.tmp$');
  let names = [];
  try {
    names = await readdir(folder);
  } catch {
    return;
  }
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const candidate = join(folder, name);
    try {
      const info = await lstat(candidate);
      if (info.isFile() && !info.isSymbolicLink()) await unlink(candidate).catch(() => {});
    } catch {}
  }
}

async function writeAtomicFile(file, text, kind) {
  const temp = file + '.' + randomUUID() + '.tmp';
  let handle = null,
    closed = false;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    closed = true;
    await replaceFile(temp, file);
    await cleanupOrphanedTemps(dirname(file), kind);
  } finally {
    if (handle && !closed) await handle.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function readOwnerRecordUnlocked(root, kind) {
  let place;
  try {
    place = await location(root, kind, false);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const { file, folder, id, limit } = place;
  for (let attempt = 0; ; attempt++) {
    let text;
    try {
      ({ text } = await readVerifiedFile(file, folder, kind, limit, { singleLink: true }));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (transientReadError(error) && attempt < READ_RETRY_LIMIT) {
        await pause(15 * (attempt + 1));
        continue;
      }
      if (isOwnerRecordError(error)) throw error;
      throw new OwnerRecordError(kind, error.message, { cause: error });
    }
    let record;
    try {
      record = JSON.parse(text);
    } catch (error) {
      throw new OwnerRecordError(kind, error.message, { cause: error });
    }
    if (record?.schema !== 1 || record.project !== id || record.kind !== kind || !Object.hasOwn(record, 'data')) {
      throw new OwnerRecordError(kind, 'CHALKO owner record is bound to a different project or purpose');
    }
    return validateOwnerRecordPayload(kind, record.data);
  }
}

async function writeOwnerRecordUnlocked(root, kind, data) {
  validateOwnerRecordPayload(kind, data);
  const { file, id, limit } = await location(root, kind, true);
  const text = JSON.stringify({ schema: 1, project: id, kind, data });
  if (Buffer.byteLength(text) > limit) throw new OwnerRecordError(kind, 'Oversized CHALKO owner record');
  await writeAtomicFile(file, text, kind);
}

async function removeOwnerRecordUnlocked(root, kind) {
  let place;
  try {
    place = await location(root, kind, false);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  await rm(place.file, { force: true });
  await cleanupOrphanedTemps(place.folder, kind);
}

/** The cross-process record lock: a lock file next to the record, retried with a bounded back-off while another owner holds it. */
async function lockRecordFile(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ownCheckpoint(file);
    } catch (error) {
      if (attempt >= LOCK_RETRY_LIMIT || !/^Checkpoint is already owned/.test(error.message)) throw error;
      await pause(LOCK_RETRY_STEP_MS * (attempt + 1));
    }
  }
}

// Callers in this process that want the same record wait in a first-come queue before they touch the lock file. Without it they all
// poll the lock file on the same back-off schedule, wake together and only one wins per round, so ten concurrent writers used the
// whole retry budget and the last one failed under load. When a different process holds the file, queued callers may fail in
// sequence. Once at the head, each caller gets LOCK_RETRY_STEP_MS * LOCK_RETRY_LIMIT * (LOCK_RETRY_LIMIT + 1) / 2
// milliseconds of back-off (about 0.9 s with the current constants) to acquire a lock released during its turn.
// Keys: `file` comes from location(), whose folder is already a realpath, so other spellings of the project root share one key.
// Windows folders are case-insensitive by default, so the key is lower-cased there; on a case-sensitive Windows folder this can only
// serialize two distinct records, never let two writers of one record through.
// Only a caller that holds no record lock queues. A caller already inside a locked function (for this or any other record) takes the
// lock file directly with its bounded retry budget, as every caller did before the queue existed: queuing there could wait forever,
// for itself on the same record, or in a cycle when two callers each hold one record and want the other's.
// Held locks are leases in the async context that end when the locked function settles, so work it started without awaiting and
// that outlives it queues like any other caller instead of competing with the next holder for the lock file.
// QUEUE_WAIT_LIMIT_MS caps the wait to reach the head. Timed-out callers remove their own queue entries,
// even if the holder never finishes. The holder keeps exclusive ownership until its callback and lock release settle.
const QUEUE_WAIT_LIMIT_MS = 10_000;
const queueTimeout = () => Error('Checkpoint is already owned by a running controller.');
const recordQueues = new Map();
const heldLocks = new AsyncLocalStorage();
const queueKey = file => (process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file));

/** Runs `fn` while holding the record lock (not re-entrant: a nested call for a held record fails after the retry budget). */
async function withRecordLock(file, fn) {
  const key = queueKey(file),
    held = (heldLocks.getStore() ?? []).filter(lease => lease.active),
    lease = { key, active: true };
  const locked = async () => {
    const release = await lockRecordFile(file);
    try {
      return await heldLocks.run([...held, lease], fn);
    } finally {
      lease.active = false;
      await release();
    }
  };
  if (held.length) return locked();
  let waiters = recordQueues.get(key);
  let deadline;
  if (waiters) {
    deadline = performance.now() + QUEUE_WAIT_LIMIT_MS;
    await new Promise((resolveTurn, rejectTurn) => {
      const takeTurn = () => {
        clearTimeout(timer);
        resolveTurn();
      };
      const timer = setTimeout(() => {
        waiters.delete(takeTurn);
        rejectTurn(queueTimeout());
      }, QUEUE_WAIT_LIMIT_MS);
      waiters.add(takeTurn);
    });
  } else {
    waiters = new Set();
    recordQueues.set(key, waiters);
  }
  try {
    // The holder can release after the deadline but before the timeout callback runs.
    if (deadline !== undefined && performance.now() >= deadline) throw queueTimeout();
    return await locked();
  } finally {
    const next = waiters.values().next().value;
    if (next) {
      waiters.delete(next);
      next();
    } else recordQueues.delete(key);
  }
}

/** Test diagnostics: callers holding or waiting for owner-record locks in this process, and records with a queue. Drained queues
 * leave no entry behind. */
export const ownerRecordQueueState = () => ({
  records: recordQueues.size,
  callers: [...recordQueues.values()].reduce((sum, waiters) => sum + 1 + waiters.size, 0),
});

/** Acquires the per-record lock once and runs `fn` with unlocked read/write/remove helpers (non-reentrant lock). */
export async function withOwnerRecordLock(root, kind, fn) {
  const { file, folder, id, limit } = await location(root, kind, true);
  return withRecordLock(file, () =>
    fn({
      file,
      folder,
      id,
      limit,
      read: () => readOwnerRecordUnlocked(root, kind),
      write: data => writeOwnerRecordUnlocked(root, kind, data),
      remove: () => removeOwnerRecordUnlocked(root, kind),
    }),
  );
}

export async function ownerRecordPath(root, kind) {
  return (await location(root, kind, true)).file;
}

export async function removeOwnerRecord(root, kind) {
  let place;
  try {
    place = await location(root, kind, false);
    await lstat(place.file);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  return withOwnerRecordLock(root, kind, ({ remove }) => remove());
}

export async function readOwnerRecord(root, kind) {
  return readOwnerRecordUnlocked(root, kind);
}

/** The per-project evidence key (evidence-seal.mjs). It lives only in owner data, never in the project, its logs, reports or child
 * environments. Key publication and rotation use the owner checkpoint lock and atomic replacement with mode 0600.
 * Returns null when it does not exist and create is false. */
const SECRET_KIND = 'evidence-key',
  SECRET_LIMIT = 4096;
const secretText = id =>
  JSON.stringify({
    schema: 1,
    project: id,
    kind: SECRET_KIND,
    data: { algorithm: 'HMAC-SHA256', keyId: randomUUID(), key: randomBytes(32).toString('base64') },
  });
async function readSecretFile(file, folder, id) {
  for (let attempt = 0; ; attempt++) {
    let text, info;
    try {
      ({ text, info } = await readVerifiedFile(file, folder, SECRET_KIND, SECRET_LIMIT, { singleLink: false }));
    } catch (error) {
      if (transientReadError(error) && attempt < READ_RETRY_LIMIT) {
        await pause(15 * (attempt + 1));
        continue;
      }
      throw error;
    }
    let record;
    try {
      record = JSON.parse(text);
    } catch (error) {
      throw new OwnerRecordError(SECRET_KIND, 'Invalid CHALKO evidence key', { cause: error });
    }
    const key = typeof record?.data?.key === 'string' ? Buffer.from(record.data.key, 'base64') : null;
    if (
      record?.schema !== 1 ||
      record.project !== id ||
      record.kind !== SECRET_KIND ||
      record.data.algorithm !== 'HMAC-SHA256' ||
      typeof record.data.keyId !== 'string' ||
      !record.data.keyId ||
      !key ||
      key.length !== 32
    )
      throw Error('CHALKO evidence key is bound to a different project or is malformed');
    // Hard links and their removal change the inode's change time; the recorded identity notices a link planted (and maybe removed again)
    // from inside the project, which could have exposed the key bytes.
    return {
      key,
      keyId: record.data.keyId,
      identity: { ino: String(info.ino), ctimeNs: String(info.ctimeNs) },
      nlink: Number(info.nlink),
    };
  }
}

/** The project's evidence key, with `rotated` set when an exposed key was replaced. Read-only callers (create false) get key null for a
 * missing or possibly exposed key. Only a creating caller rotates. */
export async function ownerEvidenceKeyInfo(root, { create = false } = {}) {
  let place;
  try {
    place = await location(root, 'evidence-key', create);
  } catch (error) {
    if (!create && error.code === 'ENOENT') return { key: null, rotated: null };
    throw error;
  }
  const { file, id } = place,
    folder = dirname(file);
  const readOrRotate = async () => {
    let found = null;
    try {
      found = await readSecretFile(file, folder, id);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const recorded = found ? await readOwnerRecordUnlocked(root, 'evidence-key-state') : null;
    const same = key =>
      recorded?.schema === 1 &&
      recorded.keyId === key.keyId &&
      key.nlink === 1 &&
      recorded.ino === key.identity.ino &&
      recorded.ctimeNs === key.identity.ctimeNs;
    if (found && same(found)) {
      // Do not return the old generation if a writer rotated between the key and metadata reads.
      const verified = await readSecretFile(file, folder, id);
      if (same(verified)) return { key: verified.key, rotated: null };
    }
    if (!create) return { key: null, rotated: null };
    // A key that was never recorded or whose publication was interrupted is replaced, never adopted.
    const rotated = found
      ? found.nlink !== 1
        ? 'the key file had an extra hard link'
        : 'the recorded key identity is missing or changed'
      : null;
    const next = secretText(id);
    await writeAtomicFile(file, next, SECRET_KIND);
    const fresh = await readSecretFile(file, folder, id);
    if (fresh.keyId !== JSON.parse(next).data.keyId || fresh.nlink !== 1)
      throw Error('CHALKO evidence key was replaced during publication');
    await writeOwnerRecordUnlocked(root, 'evidence-key-state', { schema: 1, keyId: fresh.keyId, ...fresh.identity });
    return { key: fresh.key, rotated };
  };
  return create ? withRecordLock(file, readOrRotate) : readOrRotate();
}
export async function ownerEvidenceKey(root, options) {
  return (await ownerEvidenceKeyInfo(root, options)).key;
}
export async function writeOwnerRecord(root, kind, data) {
  return withOwnerRecordLock(root, kind, ({ write }) => write(data));
}
export async function updateOwnerRecord(root, kind, updater) {
  return withOwnerRecordLock(root, kind, async ({ read, write }) => {
    const next = await updater(await read());
    if (next !== undefined) await write(next);
    return next;
  });
}
