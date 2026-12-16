import { mkdir, mkdtemp, readFile, writeFile, open, lstat, copyFile, realpath } from 'node:fs/promises';
import { replaceFile, isTransientReplaceError } from '../../src/platform/atomic-replace.mjs';
import { join, resolve, relative, sep, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash } from './evidence.mjs';
import { readOwnerRecord, updateOwnerRecord } from './owner-records.mjs';
import { interruptionUnresolved, supervisorRecoveryBlock } from './process-recovery.mjs';
import { API_THROTTLE_BACKOFF_MS } from './api-agent.mjs';
import { protectedValidationFiles } from '../../src/project/protection.mjs';
import { validationHashes } from '../../src/project/dependency-files.mjs';
import { readAccepted } from './accept.mjs';
import { initializeUsage } from './usage.mjs';
import { snapshotDigest } from './regression-evidence.mjs';
import { createTaskTimeline, recordTaskPhase } from './task-timeline.mjs';
import { restoreLegacyQuotaProfiles } from './quota-profile.mjs';
import { privateDirectory } from './state-directory.mjs';
import { discover, isolatedRegression } from './discovery.mjs';
import { resolveExecutionOptions } from './execution-options.mjs';
import { event } from './task-events.mjs';
import { noteUnknownUsage } from './task-budget.mjs';
import {
  CHECKPOINT_DIRS,
  MAX_TASK_BYTES,
  within,
  stateLogRoot,
  skill,
  planReviewJobs,
  assertTaskPolicy,
  recordInterruptedRepair,
} from './harness-policy.mjs';
import { QUOTA_RECHECK_MS, QUOTA_ROLES } from './harness-quota.mjs';
import { validLog, inspectSavedProcessLogs } from './harness-seals.mjs';
import { additiveJourney } from './harness-repair-prompt.mjs';

export function checkedOptions(raw) {
  return resolveExecutionOptions(raw, { requireModel: true });
}
/** A live process (normal end, Ctrl+C) is charged until now. A checkpoint left by a process that died is charged only for time it can
 * have run: until its last save, or, while a call was in flight, until that call's recorded time limit ran out. Charging until now
 * also charged every hour the process was dead, and the resume stopped at once on its wall-time budget.
 * A record without a usable save time or call limit (older checkpoints) keeps charging until now. The gap left uncharged is recorded. */
export function accountExecution(state, { recovered = false, now = Date.now() } = {}) {
  if (!state.execution) return;
  if (
    !Number.isFinite(Date.parse(state.execution.startedAt)) ||
    !Number.isFinite(state.execution.remainingMs) ||
    state.execution.remainingMs < 0 ||
    !Number.isFinite(state.execution.initialActiveMs) ||
    state.execution.initialActiveMs < 0
  )
    throw Error('Invalid execution budget checkpoint');
  const started = Date.parse(state.execution.startedAt);
  let end = now,
    bound = 'now';
  const saved = Date.parse(state.updatedAt);
  if (recovered && Number.isFinite(saved) && saved >= started && saved <= now) {
    const flights = Object.values(state.inFlight ?? {}),
      limits = flights.map(f => {
        const at = Date.parse(f?.startedAt);
        return Number.isFinite(at) && Number.isSafeInteger(f?.timeoutMs) && f.timeoutMs > 0 ? at + f.timeoutMs : null;
      });
    // checkAll saves before a check and again only after it, and the check runs for at most the base process limit.
    const checkLimit = state.options?.timeoutMs;
    if (!limits.length && state.active?.kind === 'check' && Number.isSafeInteger(checkLimit) && checkLimit > 0) {
      end = Math.min(now, saved + checkLimit);
      bound = 'running-check-limit';
    } else if (!limits.length) {
      end = saved;
      bound = 'last-checkpoint';
    } else if (limits.every(Number.isFinite)) {
      end = Math.min(now, Math.max(saved, ...limits));
      bound = 'in-flight-call-limit';
    }
  }
  const spent = Math.min(state.execution.remainingMs, Math.max(0, end - started));
  if (bound !== 'now') {
    state.events ??= [];
    event(state, 'execution-recovered', {
      executionId: state.execution.id ?? null,
      chargedMs: spent,
      unaccountedMs: Math.max(0, now - end),
      bound,
    });
  }
  state.activeMs = state.execution.initialActiveMs + spent;
  state.execution = null;
}
const saves = new WeakMap();
export function saveTask(state) {
  recordTaskPhase(state, Date.now());
  const snapshot = JSON.parse(JSON.stringify(state));
  const operation = (saves.get(state) || Promise.resolve()).then(() => persistTask(snapshot));
  saves.set(
    state,
    operation.catch(() => {}),
  );
  return operation;
}
async function persistTask(state) {
  const folder = join(state.root, '.chalko');
  await privateDirectory(folder);
  await writeFile(join(folder, '.gitignore'), '*\n', { mode: 0o600 });
  state.updatedAt = new Date().toISOString();
  const target = join(folder, 'task.json'),
    temp = target + '.tmp';
  const content = JSON.stringify(state, null, 2);
  if (Buffer.byteLength(content) > MAX_TASK_BYTES)
    throw Object.assign(Error('CHALKO checkpoint exceeds its 32 MiB limit'), { code: 'CHALKO_TASK_SIZE' });
  const file = await open(temp, 'w', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
  // A lock that outlasts the bounded retry is reported as a typed failure. The previous checkpoint stays whole and the work that produced
  // this record is not rerun here. Nothing recovers task.json.tmp: the next save overwrites it, and resume reads only task.json.
  try {
    await replaceFile(temp, target);
  } catch (error) {
    if (!isTransientReplaceError(error)) throw error;
    throw Object.assign(
      Error(
        'CHALKO checkpoint could not be saved: task.json stayed locked (' +
          error.code +
          ') past the bounded retry; the previous checkpoint is unchanged. Close readers of .chalko/task.json and resume.',
        { cause: error },
      ),
      { code: 'CHALKO_CHECKPOINT_REPLACE', checkpointPreserved: true },
    );
  }
}
async function inspectTaskCheckpoint(folder) {
  const directory = await lstat(folder);
  if (directory.isSymbolicLink() || !directory.isDirectory()) throw Error('Invalid or symbolic-link state directory');
  const target = join(folder, 'task.json'),
    stat = await lstat(target);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_TASK_BYTES)
    throw Error('Invalid or oversized CHALKO checkpoint');
  return target;
}
/** Resolves `.chalko/task.json` first, falling back cleanly to legacy `.vyrun/task.json` on ENOENT. */
export async function checkpointLocation(root) {
  const canonical = await realpath(resolve(root));
  let primaryMissing = null;
  for (const dir of CHECKPOINT_DIRS) {
    try {
      return await inspectTaskCheckpoint(join(canonical, dir));
    } catch (error) {
      if (error.code === 'ENOENT') {
        primaryMissing ??= error;
        continue;
      }
      throw error;
    }
  }
  throw primaryMissing;
}
/** Read-only inspection: never creates a state directory or recovers running work. */
export async function readTaskSnapshot(root) {
  const canonical = await realpath(resolve(root));
  const target = await checkpointLocation(canonical);
  const content = await readFile(target, 'utf8');
  if (Buffer.byteLength(content) > MAX_TASK_BYTES) throw Error('Oversized CHALKO checkpoint');
  const state = JSON.parse(content);
  if (
    state.schema !== 1 ||
    state.root !== canonical ||
    !Array.isArray(state.findings) ||
    !Array.isArray(state.evidence) ||
    !Array.isArray(state.reviews) ||
    !Array.isArray(state.reviewJobs) ||
    !state.options
  )
    throw Error('Invalid or incompatible CHALKO checkpoint');
  state.options = checkedOptions(state.options);
  if (
    state.apiThrottleRetries !== undefined &&
    (!Number.isInteger(state.apiThrottleRetries) ||
      state.apiThrottleRetries < 0 ||
      state.apiThrottleRetries > API_THROTTLE_BACKOFF_MS.length)
  )
    throw Error('Invalid API throttle retry checkpoint');
  if (
    (state.quotaRechecks !== undefined &&
      (!Number.isInteger(state.quotaRechecks) ||
        state.quotaRechecks < 0 ||
        state.quotaRechecks > QUOTA_RECHECK_MS.length)) ||
    (state.retryAtSource !== undefined && !['provider', 'recheck'].includes(state.retryAtSource))
  )
    throw Error('Invalid quota access-check checkpoint');
  if (
    (state.waitingQuotaRole !== undefined && !QUOTA_ROLES.includes(state.waitingQuotaRole)) ||
    (state.waitingQuotaAdapter !== undefined &&
      (typeof state.waitingQuotaAdapter !== 'string' ||
        !state.waitingQuotaAdapter ||
        state.waitingQuotaAdapter.length > 64))
  )
    throw Error('Invalid quota role checkpoint');
  if (
    state.quotaWaits !== undefined &&
    (!state.quotaWaits ||
      typeof state.quotaWaits !== 'object' ||
      Array.isArray(state.quotaWaits) ||
      Object.entries(state.quotaWaits).some(
        ([role, slot]) =>
          !QUOTA_ROLES.includes(role) ||
          !slot ||
          typeof slot !== 'object' ||
          Array.isArray(slot) ||
          (slot.role !== undefined && slot.role !== role) ||
          (slot.adapter !== undefined &&
            (typeof slot.adapter !== 'string' || !slot.adapter || slot.adapter.length > 64)) ||
          (slot.retryAt !== undefined &&
            slot.retryAt !== null &&
            (typeof slot.retryAt !== 'string' || slot.retryAt.length > 100)) ||
          (slot.retryAtSource !== undefined && !['provider', 'recheck'].includes(slot.retryAtSource)) ||
          (slot.resumeAfterQuota !== undefined && typeof slot.resumeAfterQuota !== 'boolean') ||
          (slot.quotaRechecks !== undefined &&
            (!Number.isInteger(slot.quotaRechecks) ||
              slot.quotaRechecks < 0 ||
              slot.quotaRechecks > QUOTA_RECHECK_MS.length)) ||
          (slot.reason !== undefined &&
            slot.reason !== null &&
            (typeof slot.reason !== 'string' || slot.reason.length > 2000)),
      ))
  )
    throw Error('Invalid per-role quota wait checkpoint');
  if (
    state.inFlight !== undefined &&
    (!state.inFlight ||
      typeof state.inFlight !== 'object' ||
      Array.isArray(state.inFlight) ||
      Object.keys(state.inFlight).length > 200 ||
      Object.values(state.inFlight).some(
        c => !c || typeof c.jobId !== 'string' || c.jobId.length > 200 || !Number.isFinite(Date.parse(c.startedAt)),
      ))
  )
    throw Error('Invalid in-flight usage checkpoint');
  initializeUsage(state.usage, { adapter: state.options.adapter });
  await restoreOwnerAuthority(state);
  return state;
}
/** The checkpoint is a cache. Authority to launch checks or enter repair belongs to the controller that created or resumed it. */
async function restoreOwnerAuthority(state) {
  const [authority, gate] = await Promise.all([
    readOwnerRecord(state.root, 'task-authority'),
    readOwnerRecord(state.root, 'gate'),
  ]);
  const verified = taskAuthorityFor(authority, state.id);
  const cycle = gate?.taskId === state.id ? gate : null;
  const gateTask = verified ? verified.origin === 'gate' : !!cycle || state.origin === 'gate';
  if (gateTask) {
    state.origin = 'gate';
    state.mode = 'audit';
    state.options.trustChecks = verified?.trustChecks === true;
    state.options.improveUX = verified?.improveUX === true;
    state.accepted = Array.isArray(cycle?.acceptedPin) ? cycle.acceptedPin : [];
    const receipt = cycle?.inProgress ? null : cycle?.verification;
    state.gateRequirements = { regressionTests: receipt?.regressionTests !== false };
    state.gateRegression = receipt?.regression ?? null;
    state.gateValidators = receipt?.validators ?? null;
    mergeDeferredInterruption(state, cycle);
  } else {
    delete state.origin;
    for (const field of ['gateRequirements', 'gateRegression', 'gateValidators']) delete state[field];
    state.mode = verified?.mode === 'fix' ? 'fix' : 'audit';
    state.options.repairStrategy = ['auto', 'proposal', 'native'].includes(verified?.repairStrategy)
      ? verified.repairStrategy
      : 'proposal';
    state.options.trustChecks = verified?.trustChecks === true;
    state.options.improveUX = verified?.improveUX === true;
    // The owner record decides the second review of a CLI task; a checkpoint without a record keeps what it saved (older tasks).
    if (verified?.secondReview) {
      state.options.secondReviewAdapter = verified.secondReview.adapter;
      state.options.secondReviewModels = structuredClone(verified.secondReview.models);
    } else if (verified) {
      delete state.options.secondReviewAdapter;
      delete state.options.secondReviewModels;
    }
    state.accepted = await readAccepted(state.root);
  }
}
/** A gate stop whose checkpoint save was deferred by a Windows lock exists only in the gate owner record; task.json still holds the
 * pre-stop state. Every load restores that interruption before any unresolved-termination check, so unconfirmed termination stays
 * blocked. It applies only while the checkpoint predates the stop (a later successful save is authoritative) or holds the same stop
 * unreconciled. The caller's next successful save persists it. */
function mergeDeferredInterruption(state, cycle) {
  const deferred = cycle?.interruption;
  if (!deferred || typeof deferred !== 'object' || Array.isArray(deferred) || deferred.checkpointSaveDeferred !== true)
    return;
  const stopAt = Date.parse(deferred.stopRequestedAt),
    savedAt = Date.parse(state.updatedAt),
    current = state.interruption;
  if (!Number.isFinite(stopAt)) return;
  const same = e => e && typeof e === 'object' && e.stopRequestedAt === deferred.stopRequestedAt,
    sameStop = same(current);
  if (
    [current, ...(Array.isArray(state.interruptionHistory) ? state.interruptionHistory : [])].some(
      e => same(e) && Number.isFinite(Date.parse(e.reconciledAt)),
    )
  )
    return;
  if (!sameStop && Number.isFinite(savedAt) && savedAt >= stopAt) return;
  // A different unresolved stop already in the checkpoint keeps blocking on its own; it is not replaced.
  if (!sameStop && interruptionUnresolved(current)) return;
  state.interruption = JSON.parse(JSON.stringify(deferred));
  state.resumeAfterQuota ||= state.status === 'waiting_limit';
  if (state.status !== 'blocked') state.status = 'paused';
  state.stopReason =
    'CHALKO gate stop interrupted this task; its checkpoint save was deferred and has been restored from the gate record';
}
function taskAuthorityFor(record, id) {
  return record?.schema === 1 ? ([record.current, record.previous].find(entry => entry?.taskId === id) ?? null) : null;
}
export async function recordTaskAuthority(state, { priorId = state.id } = {}) {
  const current = {
    taskId: state.id,
    origin: state.origin === 'gate' ? 'gate' : 'cli',
    mode: state.mode,
    trustChecks: state.options.trustChecks === true,
    improveUX: state.options.improveUX === true,
    repairStrategy: state.options.repairStrategy,
    // The owner-requested second review is authority too: task.json is agent-writable, so it is restored from this record on load.
    ...(state.options.secondReviewAdapter
      ? {
          secondReview: {
            adapter: state.options.secondReviewAdapter,
            models: structuredClone(state.options.secondReviewModels ?? {}),
          },
        }
      : {}),
  };
  await updateOwnerRecord(state.root, 'task-authority', record => {
    const previous =
      priorId === state.id
        ? (record?.previous ?? null)
        : (taskAuthorityFor(record, priorId) ??
          (record?.current && record.current.taskId !== state.id ? record.current : (record?.previous ?? null)));
    return { schema: 1, current, previous };
  });
}
export function repairIntent(state, method, batch) {
  state.mutationAttempt = {
    id: randomUUID(),
    method,
    revision: state.revision,
    findings: batch.map(f => f.id),
    at: new Date().toISOString(),
    recorded: false,
  };
}
export async function loadTask(root) {
  const state = await readTaskSnapshot(root);
  accountExecution(state, { recovered: true });
  const uncertain =
    Object.keys(state.inFlight ?? {}).length ||
    (!Object.hasOwn(state, 'inFlight') && state.active?.kind === 'review' && state.calls > 0 ? 1 : 0);
  if (uncertain) {
    state.usage.unknownCalls += uncertain;
    state.usage.lastUnknownReason = 'Interrupted provider invocation has no final usage telemetry';
    // A dispatch saved its stage with its in-flight record; an older record stays unattributed.
    const flights = Object.values(state.inFlight ?? {});
    if (flights.length)
      for (const c of flights)
        noteUnknownUsage(state, typeof c.stage === 'string' && c.stage.length <= 40 ? c.stage : 'unattributed');
    else noteUnknownUsage(state, 'unattributed', uncertain);
  }
  state.inFlight = {};
  if (
    !uncertain &&
    (state.status === 'waiting_limit' ||
      [
        ...state.reviewJobs,
        ...(state.visualJob ? [state.visualJob] : []),
        ...Object.values(state.visualGroupProgress?.jobs ?? {}),
        ...(state.visualDiagnosisJob ? [state.visualDiagnosisJob] : []),
      ].some(j => j.quotaProfileUnavailable))
  )
    await restoreLegacyQuotaProfiles(state, {
      readEvidence: async record => {
        try {
          if (typeof record.log !== 'string') return null;
          const path = resolve(state.root, record.log),
            logRoot = stateLogRoot(state.root, record.log);
          if (!logRoot || !within(logRoot, path)) return null;
          const info = await lstat(path);
          // Legacy quota-profile restoration reads failure logs written before evidence sealing; it only chooses a resume route and never
          // counts as check or review evidence, so it keeps the unkeyed hash check.
          if (
            !info.isFile() ||
            info.isSymbolicLink() ||
            info.nlink !== 1 ||
            info.size > 1048576 ||
            !(await validLog(state, record, { requireSeal: false }))
          )
            return null;
          return JSON.parse(await readFile(path, 'utf8'));
        } catch {
          return null;
        }
      },
    });
  if (state.active?.kind === 'repair') {
    state.pendingMutation = true;
    state.status = 'blocked';
    state.stopReason = 'Repair process interrupted; inspect working tree before resuming with --reconcile';
    recordInterruptedRepair(state);
  } else if (state.active && state.status !== 'paused') {
    state.status = 'pending';
    state.stopReason = 'Interrupted read-only work will be requeued';
  }
  state.active = null;
  return state;
}
export async function createTask(root, mode = 'audit', options = {}, { origin } = {}) {
  const recovery = await supervisorRecoveryBlock(root);
  if (recovery) throw Error(recovery.reason);
  let prior;
  try {
    prior = await readTaskSnapshot(root);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (prior) await inspectSavedProcessLogs(prior);
  if (interruptionUnresolved(prior?.interruption))
    throw Error('Prior process termination is unconfirmed; inspect and reconcile the task before replacing it.');
  const manifest = await discover(root),
    instructions = await skill(root);
  const merged = checkedOptions(options);
  assertTaskPolicy(mode, merged, manifest);
  const state = {
    schema: 1,
    id: randomUUID(),
    root: manifest.root,
    mode,
    createdAt: new Date().toISOString(),
    status: 'pending',
    activeMs: 0,
    revision: manifest.revision,
    manifest,
    options: merged,
    skillHash: hash(instructions),
    reviewJobs: planReviewJobs(merged, manifest, hash(instructions)),
    reviews: [],
    evidence: [],
    findings: [],
    repairs: [],
    calls: 0,
    iterations: 0,
    inFlight: {},
    usage: { inputTokens: 0, outputTokens: 0, unknownCalls: 0 },
    active: null,
    pendingMutation: false,
    checkpoint: null,
    stopReason: null,
    events: [],
  };
  // Protected-file content at task start, for the contract reviewer's host-verified facts (contract.mjs contractFacts).
  // Not for Stop-gate tasks: they start after the agent has already edited files, so their start is no baseline (the gate has its own).
  if (origin !== 'gate')
    try {
      const hashes = validationHashes(manifest);
      state.protectedBaseline = {
        at: state.createdAt,
        files: Object.fromEntries(
          (await protectedValidationFiles(manifest))
            .filter(f => Object.hasOwn(hashes, f))
            .sort()
            .map(f => [f, hashes[f]]),
        ),
        // Every checks/added test present at the start, guarded or not (above MAX_ISOLATED_REGRESSIONS none is a check target): never released as the task's own.
        addedTests: manifest.files.filter(f => isolatedRegression(f) || additiveJourney(f)).sort(),
      };
    } catch {}
  if (origin === 'gate') state.origin = origin;
  else {
    const ownerAccepted = await readAccepted(state.root);
    if (ownerAccepted.length) state.accepted = ownerAccepted;
  }
  state.taskTimeline = createTaskTimeline(state.id, Date.parse(state.createdAt));
  await recordTaskAuthority(state, { priorId: prior?.id ?? null });
  await saveTask(state);
  return state;
}
export async function log(state, label, result) {
  const folder = join(state.root, '.chalko', 'logs');
  await privateDirectory(folder);
  const name = Date.now() + '-' + randomUUID().slice(0, 8) + '-' + label.replace(/[^a-z0-9-]/gi, '_') + '.json';
  const text = JSON.stringify(result, null, 2);
  await writeFile(join(folder, name), text, { mode: 0o600, flag: 'wx' });
  return { log: '.chalko/logs/' + name, logHash: hash(text) };
}
export async function snapshot(state) {
  const folder = join(state.root, '.chalko', 'checkpoints');
  await privateDirectory(folder);
  const target = await mkdtemp(join(folder, state.revision + '-'));
  const filesRoot = join(target, 'files');
  await privateDirectory(filesRoot);
  for (const path of state.manifest.files) {
    const source = join(state.root, path),
      dest = join(filesRoot, path);
    if (!within(state.root, source) || !within(filesRoot, dest)) throw Error('Snapshot path escaped');
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(source, dest);
  }
  const checkpoint = {
    revision: state.revision,
    gitHead: state.manifest.gitHead,
    path: relative(state.root, target).split(sep).join('/'),
    at: new Date().toISOString(),
  };
  await writeFile(join(target, 'checkpoint.json'), JSON.stringify(checkpoint), { mode: 0o600 });
  state.checkpoint = checkpoint;
  // The task's first snapshot is the code before any of its repairs: red before green runs added tests against it.
  if (!state.firstCheckpoint) state.firstCheckpoint = { ...checkpoint, filesDigest: await snapshotDigest(filesRoot) };
}
