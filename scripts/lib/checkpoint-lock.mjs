import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { currentProcessIdentity, isValidProcessIdentity, verifyProcessOwnership } from './process-identity.mjs';

const MAX_LOCK_BYTES = 4096;
const MAX_PID = 2147483647;

function sameFile(a, b) {
  return Boolean(
    a &&
    b &&
    a.owner.pid === b.owner.pid &&
    a.owner.nonce === b.owner.nonce &&
    a.fileIdentity.dev === b.fileIdentity.dev &&
    a.fileIdentity.ino === b.fileIdentity.ino &&
    a.fileIdentity.ctimeNs === b.fileIdentity.ctimeNs,
  );
}

function sameClaimedHandle(current, owner, claimedFile) {
  return Boolean(
    current &&
    claimedFile &&
    current.owner.pid === owner.pid &&
    current.owner.nonce === owner.nonce &&
    current.fileIdentity.dev === claimedFile.dev &&
    current.fileIdentity.ino === claimedFile.ino,
  );
}

async function readOwner(path, reason) {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size > BigInt(MAX_LOCK_BYTES)) {
      throw Error();
    }
    const raw = await readFile(path, 'utf8');
    if (Buffer.byteLength(raw) > MAX_LOCK_BYTES) throw Error();
    const owner = JSON.parse(raw);
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)) throw Error();
    if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid > MAX_PID) throw Error();
    if (typeof owner.nonce !== 'string' || !owner.nonce || owner.nonce.length > 200) throw Error();
    if (owner.processIdentity !== undefined && !isValidProcessIdentity(owner.processIdentity, owner.pid)) {
      throw Error();
    }
    return {
      owner,
      fileIdentity: {
        dev: String(info.dev),
        ino: String(info.ino),
        ctimeNs: String(info.ctimeNs),
        size: String(info.size),
      },
    };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error(reason);
  }
}

async function claim(path, owner) {
  const file = await open(path, 'wx', 0o600);
  let closed = false;
  try {
    await file.writeFile(JSON.stringify(owner));
    const info = await file.stat({ bigint: true });
    await file.close();
    closed = true;
    return {
      dev: String(info.dev),
      ino: String(info.ino),
      ctimeNs: String(info.ctimeNs),
      size: String(info.size),
    };
  } catch (error) {
    if (!closed) await file.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw error;
  }
}

async function safeUnlink(path, owner, claimedFile, reason) {
  try {
    const current = await readOwner(path, reason);
    if (sameClaimedHandle(current, owner, claimedFile)) {
      await unlink(path);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function canReclaim(ownership, observedOwner, reconcileUnverifiedOwner) {
  if (ownership.status === 'dead' || ownership.status === 'pid_reused') return true;
  if (ownership.status === 'verified_alive') return false;
  if (ownership.status === 'unverified' && reconcileUnverifiedOwner && typeof reconcileUnverifiedOwner === 'object') {
    return (
      observedOwner.pid === reconcileUnverifiedOwner.expectedPid &&
      observedOwner.nonce === reconcileUnverifiedOwner.expectedNonce
    );
  }
  return false;
}

function ownedError(ownership) {
  if (ownership?.status === 'unverified') {
    return Error(
      'Checkpoint is already owned or process ownership is unverified (' +
        ownership.reason +
        '); inspect its lock file.',
    );
  }
  return Error('Checkpoint is already owned by a running controller.');
}

async function claimRecovery(path, owner, { inspectProcess } = {}) {
  try {
    return await claim(path, owner);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const reason = 'Checkpoint is already owned or recovery was interrupted; inspect its recovery guard.';
  const observed = await readOwner(path, reason);
  if (observed) {
    const ownership = await verifyProcessOwnership(observed.owner.pid, observed.owner.processIdentity, {
      probe: inspectProcess,
    });
    if (!canReclaim(ownership, observed.owner, null)) throw Error(reason);
  }
  // Hold a second exclusive fence while removing a proven dead/reused guard. Other reapers must
  // re-read its identity under this fence, so they cannot unlink a replacement guard.
  const fence = path + '.reap';
  let fenceFile;
  try {
    fenceFile = await claim(fence, owner);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw Error('Checkpoint recovery guard reclamation is in progress or interrupted; inspect its recovery guard.');
    }
    throw error;
  }
  try {
    const current = await readOwner(path, reason);
    if (current) {
      if (!observed || !sameFile(observed, current)) throw Error(reason);
      const ownership = await verifyProcessOwnership(current.owner.pid, current.owner.processIdentity, {
        probe: inspectProcess,
      });
      if (!canReclaim(ownership, current.owner, null)) throw Error(reason);
      const currentAfter = await readOwner(path, reason);
      if (!currentAfter || !sameFile(observed, currentAfter)) throw Error(reason);
      try {
        await unlink(path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    try {
      return await claim(path, owner);
    } catch (error) {
      if (error.code === 'EEXIST') throw Error(reason);
      throw error;
    }
  } finally {
    await safeUnlink(fence, owner, fenceFile, reason).catch(() => {});
  }
}

/** Inspect lock ownership status without modifying or unlinking any lock file. */
export async function inspectCheckpointLock(path, { inspectProcess } = {}) {
  const lock = path + '.lock';
  let observed;
  try {
    observed = await readOwner(lock, 'invalid_lock');
  } catch {
    return {
      status: 'unverified',
      locked: true,
      pidAlive: false,
      ownerVerified: false,
      pidReused: false,
      owner: null,
      reason: 'invalid_lock_file',
    };
  }
  if (!observed) {
    return {
      status: 'unlocked',
      locked: false,
      pidAlive: false,
      ownerVerified: false,
      pidReused: false,
      owner: null,
      reason: null,
    };
  }
  const ownership = await verifyProcessOwnership(observed.owner.pid, observed.owner.processIdentity, {
    probe: inspectProcess,
  });
  return {
    status: ownership.status,
    locked: true,
    pidAlive: ownership.alive,
    ownerVerified: ownership.status === 'verified_alive',
    pidReused: ownership.status === 'pid_reused',
    owner: observed.owner,
    fileIdentity: observed.fileIdentity,
    reason: ownership.reason,
    ownership,
  };
}

/** Explicitly reconcile an unverified/stale checkpoint lock matching exact (pid, nonce). */
export async function reconcileCheckpointLock(
  path,
  { expectedPid, expectedNonce, operatorConfirmed = false, allowAmbiguousOwnership = false, inspectProcess } = {},
) {
  if (operatorConfirmed !== true || allowAmbiguousOwnership !== true) {
    throw Error(
      'Explicit operator confirmation and ambiguous-ownership opt-in are required to reconcile a checkpoint lock.',
    );
  }
  if (
    !Number.isSafeInteger(expectedPid) ||
    expectedPid < 1 ||
    expectedPid > MAX_PID ||
    typeof expectedNonce !== 'string' ||
    !expectedNonce
  ) {
    throw Error('Valid expectedPid and expectedNonce are required to reconcile a checkpoint lock.');
  }
  const before = await inspectCheckpointLock(path, { inspectProcess });
  if (before.status === 'unlocked') return { reconciled: false, status: 'unlocked' };
  if (before.status === 'verified_alive') {
    throw Error('Checkpoint is already owned by a verified running controller.');
  }
  if (!before.owner || before.owner.pid !== expectedPid || before.owner.nonce !== expectedNonce) {
    throw Error('Checkpoint lock owner does not match expected PID and nonce.');
  }
  const release = await ownCheckpoint(path, {
    inspectProcess,
    reconcileUnverifiedOwner: { expectedPid, expectedNonce },
  });
  await release();
  return {
    reconciled: true,
    previousStatus: before.status,
    previousReason: before.reason,
    expectedPid,
    expectedNonce,
  };
}

/** Acquire exclusive ownership over a checkpoint path and return an idempotent release callback. */
export async function ownCheckpoint(
  path,
  { onStaleOwner = async () => {}, inspectProcess, reconcileUnverifiedOwner } = {},
) {
  if (typeof onStaleOwner !== 'function') throw TypeError('Invalid ownership observer');
  await mkdir(dirname(path), { recursive: true });
  const lock = path + '.lock';
  const recovery = lock + '.recovery';
  const selfIdentity = await currentProcessIdentity({ probe: inspectProcess }).catch(() => null);
  const owner = {
    pid: process.pid,
    nonce: randomUUID(),
    ...(selfIdentity ? { processIdentity: selfIdentity } : {}),
  };
  const readLock = () => readOwner(lock, 'Checkpoint is already owned; inspect its lock file.');
  let claimedFile;
  try {
    claimedFile = await claim(lock, owner);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const observed = await readLock();
    if (observed) {
      const obsOwnership = await verifyProcessOwnership(observed.owner.pid, observed.owner.processIdentity, {
        probe: inspectProcess,
      });
      if (!canReclaim(obsOwnership, observed.owner, reconcileUnverifiedOwner)) {
        throw ownedError(obsOwnership);
      }
      // Observation is not ownership. The recovery guard serializes the reread,
      // unlink and replacement; a second observer must inspect the new owner.
      await onStaleOwner({ pid: observed.owner.pid, nonce: observed.owner.nonce });
    }
    const recoveryReason = 'Checkpoint is already owned or recovery was interrupted; inspect its recovery guard.';
    const recFile = await claimRecovery(recovery, owner, { inspectProcess });
    try {
      const current = await readLock();
      if (current) {
        if (!observed || !sameFile(observed, current)) {
          throw Error('Checkpoint is already owned by a running controller.');
        }
        const curOwnership = await verifyProcessOwnership(current.owner.pid, current.owner.processIdentity, {
          probe: inspectProcess,
        });
        if (!canReclaim(curOwnership, current.owner, reconcileUnverifiedOwner)) {
          throw ownedError(curOwnership);
        }
        const currentAfter = await readLock();
        if (!currentAfter || !sameFile(observed, currentAfter)) {
          throw Error('Checkpoint is already owned by a running controller.');
        }
        try {
          await unlink(lock);
        } catch (unlinkErr) {
          if (unlinkErr.code !== 'ENOENT') throw unlinkErr;
        }
      }
      try {
        claimedFile = await claim(lock, owner);
      } catch (claimErr) {
        if (claimErr.code === 'EEXIST') throw Error('Checkpoint is already owned by a running controller.');
        throw claimErr;
      }
    } finally {
      await safeUnlink(recovery, owner, recFile, recoveryReason).catch(() => {});
    }
  }
  let releasing;
  return () =>
    (releasing ??= (async () => {
      await safeUnlink(lock, owner, claimedFile, 'Checkpoint is already owned; inspect its lock file.');
    })().catch(error => {
      releasing = null;
      throw error;
    }));
}
