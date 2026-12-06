import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { isValidProcessIdentity, verifyProcessOwnership } from '../lib/process-identity.mjs';

const MAX_JOURNAL_BYTES = 262144;
const MAX_PID = 2147483647;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const stamp = v => typeof v === 'string' && v.length <= 100 && Number.isFinite(Date.parse(v));
const pid = v => Number.isSafeInteger(v) && v >= 1 && v <= MAX_PID;
const phases = new Set([
  'starting',
  'running',
  'waiting_limit',
  'recovering',
  'stopped',
  'complete',
  'needs_review',
  'blocked',
  'failed',
]);
const activePhases = new Set(['starting', 'running', 'waiting_limit', 'recovering']);

/** An inspection receipt acknowledges an operator decision, not OS termination.
 * Unknown or contradictory process evidence stays unresolved until inspection. */
export function interruptionUnresolved(record) {
  if (record === undefined || record === null) return false;
  if (!object(record)) return true;
  if (stamp(record.reconciledAt)) return false;
  if (record.termination !== 'confirmed' || !stamp(record.terminationConfirmedAt)) return true;
  if (
    record.terminationUnconfirmed !== undefined &&
    record.terminationUnconfirmed !== null &&
    (!Array.isArray(record.terminationUnconfirmed) || record.terminationUnconfirmed.length)
  )
    return true;
  return (
    record.processes !== undefined &&
    record.processes !== null &&
    (!Array.isArray(record.processes) || record.processes.some(p => !object(p) || p.confirmed !== true))
  );
}

const block = reason => ({
  kind: 'supervisor_recovery_unresolved',
  reason: 'CHALKO supervisor recovery blocked: ' + reason,
});
const inspect =
  'Inspect the owned processes and descendants, then use chalko supervisor reconcile from a trusted interactive terminal. A missing PID is not proof of process-tree cleanup.';

/** Read-only recovery guard shared by CLI, gate and programmatic execution.
 * It never signals a saved PID, rewrites the journal, or upgrades confirmed:false.
 * taskId constrains an active supervisor invocation, not a prior inspected task. */
export async function supervisorRecoveryBlock(
  root,
  { taskId, processId = process.pid, parentProcessId = process.ppid, inspectProcess } = {},
) {
  let canonical, path, record;
  try {
    canonical = await realpath(resolve(root));
    path = join(canonical, '.chalko', 'supervisor', 'state.json');
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size > MAX_JOURNAL_BYTES ||
      (await realpath(path)) !== path
    ) {
      return block('The saved journal is not a bounded regular file in this project; inspect it before starting work.');
    }
    // A fixed read bound also covers a journal growing after its metadata read.
    const handle = await open(path, 'r');
    let text;
    try {
      const buffer = Buffer.alloc(MAX_JOURNAL_BYTES + 1);
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        total += bytesRead;
        if (total > MAX_JOURNAL_BYTES)
          return block('The saved journal exceeds its read bound; inspect it before starting work.');
        if (!bytesRead) break;
      }
      text = buffer.subarray(0, total).toString('utf8');
    } finally {
      await handle.close();
    }
    record = JSON.parse(text);
  } catch {
    return block('The saved journal is unreadable or malformed; inspect it before starting work.');
  }
  if (
    !object(record) ||
    record.schema !== 1 ||
    typeof record.root !== 'string' ||
    !isAbsolute(record.root) ||
    record.root !== canonical ||
    typeof record.nonce !== 'string' ||
    !record.nonce.length ||
    record.nonce.length > 200 ||
    typeof record.taskId !== 'string' ||
    !record.taskId.length ||
    record.taskId.length > 200 ||
    !phases.has(record.phase) ||
    (record.pid !== undefined && !pid(record.pid)) ||
    (record.processIdentity !== undefined &&
      record.processIdentity !== null &&
      (!pid(record.pid) || !isValidProcessIdentity(record.processIdentity, record.pid))) ||
    (record.childPid !== undefined && record.childPid !== null && !pid(record.childPid)) ||
    (record.childProcessIdentity !== undefined &&
      record.childProcessIdentity !== null &&
      (!pid(record.childPid) || !isValidProcessIdentity(record.childProcessIdentity, record.childPid))) ||
    (record.childLaunchPending !== undefined && typeof record.childLaunchPending !== 'boolean') ||
    (record.childExitUnconfirmed !== undefined && typeof record.childExitUnconfirmed !== 'boolean') ||
    (record.childTermination !== undefined &&
      (!object(record.childTermination) || typeof record.childTermination.confirmed !== 'boolean')) ||
    (record.childExit !== undefined &&
      (!object(record.childExit) || !pid(record.childExit.pid) || !stamp(record.childExit.observedAt)))
  ) {
    return block('The saved journal has invalid project, task or process evidence; inspect it before starting work.');
  }

  const receipt = record.terminationReconciliation;
  const validOptionalAckPid = value => value === undefined || value === null || pid(value);
  const reconciled =
    object(receipt) &&
    receipt.kind === 'operator-inspection' &&
    receipt.nonce === record.nonce &&
    receipt.taskId === record.taskId &&
    stamp(receipt.inspectedAt) &&
    (receipt.unverifiedPidAcknowledged === undefined || typeof receipt.unverifiedPidAcknowledged === 'boolean') &&
    validOptionalAckPid(receipt.acknowledgedSupervisorPid) &&
    validOptionalAckPid(receipt.acknowledgedChildPid);
  if (receipt !== undefined && !reconciled) {
    return block('The supervisor inspection receipt does not match this task and stop episode. ' + inspect);
  }

  const abnormalExit =
    record.childExit &&
    (record.childExit.signal || ![0, 2, 3].includes(record.childExit.code)) &&
    record.childTermination?.confirmed !== true;
  const unresolved =
    record.childLaunchPending === true ||
    pid(record.childPid) ||
    record.childExitUnconfirmed === true ||
    record.childTermination?.confirmed === false ||
    abnormalExit;
  // The current CLI belongs to the running supervisor, including the short
  // spawn-to-PID-receipt window. It may not bypass an earlier unresolved stop.
  const earlierStop =
    !!record.stopRequestedAt ||
    record.childExitUnconfirmed === true ||
    record.childTermination?.confirmed === false ||
    abnormalExit;
  const ownsTask = taskId === undefined || taskId === record.taskId;

  const ownerOwnership =
    record.pid !== undefined
      ? await verifyProcessOwnership(record.pid, record.processIdentity ?? undefined, { probe: inspectProcess })
      : null;
  const childOwnership = pid(record.childPid)
    ? await verifyProcessOwnership(record.childPid, record.childProcessIdentity ?? undefined, { probe: inspectProcess })
    : null;

  const hasRecordedOwnerId = record.processIdentity !== undefined && record.processIdentity !== null;
  const hasRecordedChildId = record.childProcessIdentity !== undefined && record.childProcessIdentity !== null;
  const ownerVerifiedForSelf =
    ownerOwnership?.status === 'verified_alive' ||
    (!hasRecordedOwnerId &&
      ownerOwnership?.status === 'unverified' &&
      ownerOwnership.reason === 'missing_recorded_identity');
  const childVerifiedForSelf =
    !pid(record.childPid) ||
    childOwnership?.status === 'verified_alive' ||
    (!hasRecordedChildId &&
      childOwnership?.status === 'unverified' &&
      childOwnership.reason === 'missing_recorded_identity');

  const nativeInvocation =
    parentProcessId === record.pid &&
    (record.childPid === processId || (record.childPid == null && record.childLaunchPending === true)) &&
    ownerVerifiedForSelf &&
    childVerifiedForSelf;
  const embeddedInvocation = record.processLifetimeOwned === false && record.pid === processId && ownerVerifiedForSelf;
  if (record.phase === 'running' && !earlierStop && ownsTask && (nativeInvocation || embeddedInvocation)) {
    return null;
  }

  const ownerReconciled = Boolean(
    reconciled && receipt.unverifiedPidAcknowledged === true && receipt.acknowledgedSupervisorPid === record.pid,
  );
  const childReconciled = Boolean(
    reconciled && receipt.unverifiedPidAcknowledged === true && receipt.acknowledgedChildPid === record.childPid,
  );

  if (childOwnership?.status === 'verified_alive') {
    return block(
      'Previous supervisor child exit is unresolved and its recorded process is still alive; inspect and stop it before starting work.',
    );
  }
  if (childOwnership?.status === 'unverified' && !childReconciled) {
    return block(
      'A prior supervisor child process ownership is unverified (' + childOwnership.reason + '). ' + inspect,
    );
  }

  if (activePhases.has(record.phase)) {
    if (ownerOwnership?.status === 'verified_alive') {
      return block('A live supervisor owns this task; stop that supervisor before starting separate work.');
    }
    if (ownerOwnership?.status === 'unverified' && !ownerReconciled) {
      return block(
        'A supervisor process PID is present with unverified ownership (' + ownerOwnership.reason + '). ' + inspect,
      );
    }
    if (!record.childExit && record.childTermination?.confirmed !== true && !reconciled) {
      return block('The previous supervisor exited without durable child-start or exit evidence. ' + inspect);
    }
  } else if (
    ownerOwnership?.status === 'unverified' &&
    !ownerReconciled &&
    (ownerOwnership.reason !== 'missing_recorded_identity' || record.processLifetimeOwned !== false)
  ) {
    return block(
      'A supervisor process PID is present with unverified ownership (' + ownerOwnership.reason + '). ' + inspect,
    );
  }

  if (unresolved && !reconciled) {
    return block('A prior child launch, exit or process-tree termination remains unconfirmed. ' + inspect);
  }
  return null;
}
