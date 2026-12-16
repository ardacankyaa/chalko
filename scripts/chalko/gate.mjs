import { readFile, writeFile, lstat, copyFile, appendFile, stat, rename, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeReportText } from './scan-sanitize.mjs';
import { chalkoCommand, quoteHintArg } from './command-hint.mjs';
import { atomicWrite as writeAtomic } from '../lib/atomic-write.mjs';
import { ownCheckpoint } from '../lib/checkpoint-lock.mjs';
import { supervisorStatus } from './supervisor.mjs';
import {
  createTask,
  loadTask,
  runTask,
  statusReport,
  saveTask,
  privateDirectory,
  discover,
  inspectSavedProcessLogs,
  recordTaskAuthority,
} from './harness.mjs';
import { validationHashes } from '../../src/project/dependency-files.mjs';
import { regressionCoverage as coverageSince } from '../../src/project/regression.mjs';
import { initializeUsage } from './usage.mjs';
import { hash, REGRESSION_EVIDENCE_REASON, REGRESSION_EVIDENCE_VERSION, VALIDATOR_EDIT_REASON } from './evidence.mjs';
import { readAccepted } from './accept.mjs';
import { isOwnerRecordError, readOwnerRecord, writeOwnerRecord, MAX_REMEMBERED_JOURNEYS } from './owner-records.mjs';
import { selectProviderQuota } from './quota-profile.mjs';
import { git as sessionGit, sessionHead, dirtyHashes, sessionChanges, reachedFiles } from './session-changes.mjs';
import { gateTarget, seedWorktreeState, readWorktreeBaseline } from './worktree.mjs';
import { withProcessSignal } from './process.mjs';
import { interruptionUnresolved, supervisorRecoveryBlock } from './process-recovery.mjs';
import { runAgent } from './agents.mjs';
import { evaluateObserveRules } from './observe-rules.mjs';
import { selectWeakSourceFindings, verifyTargetedFindings } from './finding-verifier.mjs';
import {
  HARNESSES,
  GATE_MARKER,
  GATE_DEFAULTS,
  ADAPTIVE_CALL_CAP,
  STOP_INTERRUPTED,
  MAX_INPUT,
  clip,
  within,
  listed,
  snapshot,
  usesPromptBaseline,
  policyFingerprint,
  gatePolicySnapshot,
  gateRoundLimit,
  normalizeStopEvent,
  formatDecision,
  parseGateArguments,
  toolFingerprint,
  adaptiveCallBudget,
  gatePolicy,
  readBoundedJson,
} from './gate-protocol.mjs';
import {
  actionableItems,
  blocksStop,
  reachedBySession,
  preexisting,
  serious,
  knownFindings,
  gateFailure,
  criterionItem,
  tamperedItems,
  decideGate,
  dataDefect,
} from './gate-verdict.mjs';
import {
  JOURNEY_FILE,
  uiFinding,
  validatorPaths,
  validatorInventory,
  recordInstalledPolicy,
  installHashes,
  snapshotUnchanged,
  editedValidators,
  journeysAtBase,
  sessionAddedJourney,
  readPromptBaseline,
  resolveGateRoot,
  capturePromptBaseline,
  closePromptBaseline,
} from './gate-validators.mjs';
import {
  usageDelta,
  logTail,
  continuationReason,
  allowMessage,
  reportMarkdown,
  logDetail,
  itemLine,
  budgetLine,
} from './gate-report.mjs';
import { preexistingUiFailures } from './ui-baseline.mjs';
import { hostUsageSince, roundBudget } from './host-usage.mjs';

export { exemptPattern, testExemptions } from '../../src/project/regression.mjs';
/** The 1.x rule also leaves out files an earlier session left uncommitted and that are unchanged since (carried hashes). */
export function regressionCoverage(root, { carried = null, hashes = {}, ...rest }, run = sessionGit) {
  const withoutCarried = async (cwd, args) => {
    const out = await run(cwd, args);
    if (!carried || (args[0] !== 'diff' && args[0] !== 'ls-files')) return out;
    return out
      .split('\0')
      .filter(path => !(Object.hasOwn(carried, path) && hashes[path] === carried[path]))
      .join('\0');
  };
  return coverageSince(root, { ...rest, hashes }, withoutCarried);
}
export { sessionHead, dirtyHashes, sessionChanges };
export {
  policyFingerprint,
  HARNESSES,
  GATE_MARKER,
  GATE_DEFAULTS,
  normalizeStopEvent,
  formatDecision,
  parseGateArguments,
  ADAPTIVE_CALL_CAP,
  toolFingerprint,
  adaptiveCallBudget,
  gatePolicy,
  readBoundedJson,
};
export {
  actionableItems,
  blocksStop,
  reachedBySession,
  preexisting,
  serious,
  knownFindings,
  gateFailure,
  criterionItem,
  tamperedItems,
  decideGate,
};
export { validatorPaths, recordInstalledPolicy, snapshotUnchanged };
export { continuationReason, logDetail };

const PRIVATE_WRITE = { mode: 0o600 };
/** Stop handling runs while the session ends; there is no wall-time grace in withProcessSignal, so a checkpoint lock (up to ~5 s of retry)
 * delays it but must not discard the gate's own interruption record. A failed save leaves the previous checkpoint whole; the deferral is
 * recorded on the interruption that the gate record carries. Other save errors still propagate. */
async function saveStopCheckpoint(state, interruption) {
  try {
    await saveTask(state);
    delete interruption.checkpointSaveDeferred;
  } catch (error) {
    if (error?.code !== 'CHALKO_CHECKPOINT_REPLACE') throw error;
    interruption.checkpointSaveDeferred = true;
  }
}
async function readGateState(root) {
  return readOwnerRecord(root, 'gate');
}
export async function gateLog(root, entry) {
  try {
    if (typeof root !== 'string' || !isAbsolute(root)) return;
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    const folder = join(root, '.chalko');
    await privateDirectory(folder);
    const path = join(folder, 'gate.log');
    try {
      if ((await stat(path)).size > 512 * 1024) await rename(path, path + '.1');
    } catch {}
    await appendFile(path, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  } catch {}
}
async function archiveTask(root) {
  await privateDirectory(join(root, '.chalko/history'));
  const name = Date.now() + '-' + randomUUID() + '.json';
  await copyFile(join(root, '.chalko/task.json'), join(root, '.chalko/history', name), constants.COPYFILE_EXCL);
  return '.chalko/history/' + name;
}
function closeCycle(state, prior) {
  if (state.gateCycle || state.calls || state.activeMs || state.iterations)
    state.gateLedger = [
      ...(state.gateLedger ?? []),
      {
        cycleId: state.gateCycle?.id ?? null,
        startedAt: state.gateCycle?.startedAt ?? null,
        endedAt: new Date().toISOString(),
        rounds: prior?.cycleId && prior.cycleId === state.gateCycle?.id ? prior.rounds : null,
        calls: state.calls,
        iterations: state.iterations,
        activeMs: state.activeMs,
        usage: usageDelta(state.gateCycle?.usageStart, snapshot(state.usage)),
      },
    ].slice(-50);
  state.calls = 0;
  state.iterations = 0;
  state.activeMs = 0;
  for (const job of state.reviewJobs ?? []) job.attempts = 0;
}

/** Runs one Stop-hook decision. Audit mode only: the gate never edits source. */
export async function runGate({ harness, input, root, options = {}, deps = {}, signal } = {}) {
  const env = deps.env ?? process.env;
  if (env[GATE_MARKER] === '1')
    return { decision: 'allow', kind: 'nested', output: formatDecision(harness, { decision: 'allow' }) };
  const event = normalizeStopEvent(harness, input),
    skip = message => ({
      decision: 'allow',
      kind: 'skip',
      message,
      output: formatDecision(harness, { decision: 'allow', message }),
    });
  if (signal?.aborted) return skip(STOP_INTERRUPTED);
  if (harness === 'antigravity' && event.idle === false)
    return skip('CHALKO gate skipped: background tasks are still running.');
  // Antigravity CLI 1.4.7 reports NO_TOOL_CALL for an ordinary finish; its docs show model_stop. Errors, step limits and unknown reasons skip.
  if (
    harness === 'antigravity' &&
    event.terminationReason !== null &&
    !['model_stop', 'no_tool_call'].includes(event.terminationReason.toLowerCase())
  )
    return skip('CHALKO gate skipped: the run ended with ' + clip(event.terminationReason, 60) + ', not a model stop.');
  const { installed, movedFrom } = await (deps.resolveGateRoot ?? resolveGateRoot)({
      root,
      eventRoot: event.root,
      harness,
    }),
    policy = gatePolicy(harness, options);
  // A session in another worktree of the installed repository (harness apps create one per session) is gated where it works.
  const { target, origin } =
    root && !movedFrom
      ? await (deps.gateTarget ?? gateTarget)(installed, event.root)
      : { target: installed, origin: null };
  const recovery = await supervisorRecoveryBlock(target);
  if (recovery)
    return {
      decision: 'allow',
      kind: 'human',
      target,
      ...(movedFrom ? { movedFrom } : {}),
      message: recovery.reason,
      reasons: [recovery.reason],
      items: 0,
      deferred: 0,
      output: formatDecision(harness, { decision: 'allow', message: recovery.reason }),
    };
  if ((await (deps.supervisorStatus ?? supervisorStatus)(target)).running)
    return {
      ...skip('CHALKO gate skipped: a live CHALKO supervisor owns this folder.'),
      target,
      ...(movedFrom ? { movedFrom } : {}),
    };
  const folder = join(target, '.chalko');
  await privateDirectory(folder);
  await writeFile(join(folder, '.gitignore'), '*\n', { mode: 0o600 });
  let release;
  try {
    release = await (deps.ownCheckpoint ?? ownCheckpoint)(join(folder, 'task.json'));
  } catch (error) {
    return {
      ...skip(
        'CHALKO gate skipped: the checkpoint is in use by another CHALKO process (' + clip(error.message, 160) + ').',
      ),
      target,
      ...(movedFrom ? { movedFrom } : {}),
    };
  }
  const previous = env[GATE_MARKER];
  env[GATE_MARKER] = '1';
  const lifecycle = { state: null };
  let interruption = null;
  try {
    let seedError = null;
    if (origin)
      try {
        await seedWorktreeState(origin, target);
      } catch (error) {
        seedError = error;
      }
    const result = await withProcessSignal(
      signal,
      () => gateCycle({ harness, event, target, installed, movedFrom, policy, deps, signal, lifecycle, seedError }),
      {
        onStopRequested: async ({ stopRequestedAt }) => {
          const state = lifecycle.state;
          if (!state) return;
          interruption = {
            signal: 'abort',
            executionId: state.execution?.id ?? null,
            gateCycleId: state.gateCycle?.id ?? null,
            stopRequestedAt,
            termination: 'pending',
            terminationConfirmedAt: null,
            terminationUnconfirmed: null,
            processes: null,
          };
          state.interruption = interruption;
          state.resumeAfterQuota ||= state.status === 'waiting_limit';
          state.status = 'paused';
          state.stopReason = STOP_INTERRUPTED;
          await saveStopCheckpoint(state, interruption);
        },
        onStop: async ({ stopRequestedAt, processes }) => {
          const state = lifecycle.state;
          if (!state) return;
          const unconfirmed = processes.filter(p => p.confirmed !== true);
          interruption = {
            signal: 'abort',
            executionId: state.execution?.id ?? null,
            gateCycleId: state.gateCycle?.id ?? null,
            stopRequestedAt,
            termination: unconfirmed.length ? 'unconfirmed' : 'confirmed',
            terminationConfirmedAt: unconfirmed.length ? null : new Date().toISOString(),
            terminationUnconfirmed: unconfirmed,
            processes,
          };
          state.interruption = interruption;
          state.resumeAfterQuota ||= state.status === 'waiting_limit';
          state.status = 'paused';
          state.stopReason = STOP_INTERRUPTED;
          await saveStopCheckpoint(state, interruption);
          const gate = await readGateState(target);
          if (gate?.taskId === state.id && gate.sessionId === event.sessionId) {
            Object.assign(gate, { interruption, suspended: true, lastDecision: 'allow', lastKind: 'human' });
            await writeOwnerRecord(target, 'gate', gate);
            await writeAtomic(join(target, '.chalko/gate.json'), JSON.stringify(gate, null, 2), PRIVATE_WRITE);
            await writeAtomic(
              join(target, '.chalko/gate-report.md'),
              reportMarkdown({
                harness,
                event,
                gate,
                policy,
                state,
                report: null,
                verdict: { decision: 'allow', kind: 'human', items: [] },
                message: STOP_INTERRUPTED,
                notes: [],
              }),
              PRIVATE_WRITE,
            );
          }
        },
      },
    );
    if (!signal?.aborted) return result;
    return {
      ...result,
      decision: 'allow',
      kind: 'human',
      message: STOP_INTERRUPTED,
      reason: null,
      status: 'Needs review',
      reasons: [STOP_INTERRUPTED],
      ...(interruption ? { interruption } : {}),
      output: formatDecision(harness, { decision: 'allow', message: STOP_INTERRUPTED }),
    };
  } finally {
    if (previous === undefined) delete env[GATE_MARKER];
    else env[GATE_MARKER] = previous;
    await release();
  }
}

async function gateCycle({
  harness,
  event,
  target,
  installed,
  movedFrom = null,
  policy,
  deps,
  signal,
  lifecycle,
  seedError = null,
}) {
  const now = deps.now ?? Date.now,
    notes = [];
  const movedWarning = movedFrom
    ? 'Project checkout moved from ' +
      sanitizeReportText(movedFrom) +
      ' to ' +
      sanitizeReportText(target) +
      '. Re-run ' +
      chalkoCommand() +
      ' install-hooks ' +
      quoteHintArg(target) +
      ' --harness ' +
      harness +
      ' (with your desired gate options) from a trusted terminal to update the pinned --root path.'
    : null;
  if (movedWarning) notes.push('Warning (moved checkout): ' + movedWarning);
  let prior = null,
    baseline = null,
    ownerFailure = null;
  try {
    prior = await readGateState(target);
    baseline = usesPromptBaseline(harness) ? await readPromptBaseline(target, event) : null;
  } catch (error) {
    ownerFailure = error;
  }
  const samePriorSession = !!event.sessionId && prior?.harness === harness && prior.sessionId === event.sessionId;
  const sameEarlyCycle =
    samePriorSession &&
    (!baseline || baseline.id === prior.baselineId) &&
    (prior.inProgress === true ||
      prior.lastDecision === 'continue' ||
      prior.suspended === true ||
      prior.lastKind === 'waiting_limit');
  // A later Stop may lack the closed snapshot; keep known protected paths separate from the displayed verdict.
  const protectedJourneys = new Set(samePriorSession ? prior.protectedJourneys : []);
  const newCycle = () => ({
    schema: 1,
    cycleId: randomUUID(),
    harness,
    sessionId: event.sessionId,
    startedAt: new Date(now()).toISOString(),
    rounds: 0,
    lastRevision: null,
    improvementRound: false,
    lowRound: false,
    preexistingRound: false,
    ...(protectedJourneys.size ? { protectedJourneys: [...protectedJourneys] } : {}),
    sentImprovements: prior?.sentImprovements ?? [],
    history: prior?.history ?? [],
  });
  let state = null;
  const conclude = async ({
    verdict,
    report = null,
    reason = null,
    message = null,
    observe = null,
    targetedVerification = null,
    journeyStop = null,
  }) => {
    // A stop decided before the cycle starts (pause, quota wait, interrupted repair) keeps the same session's pins and baselines for its recovery.
    const gate = working ?? (sameEarlyCycle ? { ...prior } : newCycle());
    if (journeyStop) gate.journeyStop = journeyStop;
    else delete gate.journeyStop;
    if (journeyStop?.status === 'Blocked' && journeyStop.path && protectedJourneys.size < MAX_REMEMBERED_JOURNEYS) {
      protectedJourneys.add(journeyStop.path);
      gate.protectedJourneys = [...protectedJourneys];
    }
    const status = report?.gate?.status ?? journeyStop?.status ?? null;
    if (verdict.decision === 'continue') {
      gate.rounds++;
      gate.lastRevision = report?.gate?.revision ?? null;
      gate.lastContextHash = report?.gate?.contextHash ?? null;
      gate.lastTool = verdict.tool ?? null;
      if (verdict.kind === 'low') gate.lowRound = true;
      if (verdict.items.some(i => (i.type === 'check' || dataDefect(i)) && i.preexisting)) gate.preexistingRound = true;
      if (verdict.items.some(i => i.type === 'criterion')) gate.criterionSent = true;
      if (verdict.kind === 'improvement') {
        gate.improvementRound = true;
        gate.sentImprovements = [...gate.sentImprovements, ...verdict.items.map(o => o.id)].slice(-200);
      }
    }
    const suspended =
      state?.status === 'paused' ||
      state?.status === 'waiting_limit' ||
      state?.resumeAfterQuota === true ||
      state?.pendingMutation === true ||
      (!working && sameEarlyCycle && (prior.suspended === true || prior.lastDecision === 'continue'));
    Object.assign(gate, {
      harness,
      sessionId: event.sessionId,
      taskId: state?.id ?? gate.taskId ?? null,
      lastDecision: verdict.decision,
      lastKind: verdict.kind,
      lastAt: new Date(now()).toISOString(),
      suspended,
    });
    gate.history = [
      ...gate.history,
      {
        at: gate.lastAt,
        cycleId: gate.cycleId,
        rounds: gate.rounds,
        decision: verdict.decision,
        kind: verdict.kind,
        status,
        revision: report?.gate?.revision ?? null,
      },
    ].slice(-50);
    // An early stop in another session reports its own decision without replacing the active cycle's baselines.
    if (working && report?.gate?.revision && verdict.kind !== 'no_changes')
      gate.lastEvaluated = {
        revision: report.gate.revision,
        status: report.gate.status,
        ...(report.gate.contextHash ? { contextHash: report.gate.contextHash } : {}),
        ...(state?.manifest?.journeysHash ? { journeysHash: state.manifest.journeysHash } : {}),
      };
    if (working && report?.gate?.revision && verdict.kind !== 'no_changes')
      gate.verification = {
        regressionTests: state.gateRequirements?.regressionTests !== false,
        regression: state.gateRegression ?? null,
        validators: state.gateValidators ?? null,
      };
    if (working) delete gate.inProgress;
    if (!ownerFailure && (working || sameEarlyCycle)) {
      await writeOwnerRecord(target, 'gate', gate);
      await writeAtomic(join(target, '.chalko/gate.json'), JSON.stringify(gate, null, 2), PRIVATE_WRITE);
    }
    await writeAtomic(
      join(target, '.chalko/gate-report.md'),
      reportMarkdown({
        harness,
        event,
        gate,
        policy,
        verdict,
        state,
        report,
        message,
        reason,
        notes,
        coverage,
        observe,
        targetedVerification,
      }),
      PRIVATE_WRITE,
    );
    if (working && verdict.decision === 'allow' && verdict.kind !== 'waiting_limit' && !suspended)
      await closePromptBaseline(target, event, baseline);
    return {
      decision: verdict.decision,
      kind: verdict.kind,
      message,
      reason,
      status,
      round: gate.rounds,
      target,
      ...(observe ? { observe } : {}),
      ...(targetedVerification ? { targetedVerification } : {}),
      ...(movedFrom ? { movedFrom, warning: movedWarning } : {}),
      ...logDetail(verdict, report),
      output: formatDecision(
        harness,
        verdict.decision === 'continue' ? { decision: 'continue', reason } : { decision: 'allow', message },
      ),
    };
  };
  let working = null,
    coverage = null,
    installPin = null;
  const human = why =>
    conclude({
      verdict: { decision: 'allow', kind: 'human', items: [], why },
      message: allowMessage('human', { why, root: target }),
    });
  const pause = () => {
    state.resumeAfterQuota ||= state.status === 'waiting_limit';
    state.status = 'paused';
    state.stopReason = STOP_INTERRUPTED;
  };
  const interrupted = async () => {
    if (working && state?.origin === 'gate' && !state.pendingMutation) {
      pause();
      if (state.interruption && typeof state.interruption === 'object')
        await saveStopCheckpoint(state, state.interruption);
      else
        try {
          await saveTask(state);
        } catch (error) {
          if (error?.code !== 'CHALKO_CHECKPOINT_REPLACE') throw error;
        }
    }
    return human(STOP_INTERRUPTED);
  };
  if (signal?.aborted) return interrupted();
  if (seedError) {
    ownerFailure = seedError;
    return human(
      'Worktree state could not be seeded (' +
        (seedError.kind ? seedError.kind + ': ' : '') +
        clip(seedError.message, 180) +
        '). The gate did not run.',
    );
  }
  if (ownerFailure)
    return human(
      'The CHALKO owner record could not be read (' +
        (ownerFailure.kind ? ownerFailure.kind + ': ' : '') +
        clip(ownerFailure.message, 180) +
        '). The gate did not run.',
    );
  try {
    state = await (deps.loadTask ?? loadTask)(target);
  } catch (error) {
    if (isOwnerRecordError(error)) {
      ownerFailure = error;
      return human(
        'The CHALKO owner record could not be read (' +
          error.kind +
          ': ' +
          clip(error.message, 180) +
          '). The gate did not run.',
      );
    }
    if (error.code !== 'ENOENT')
      return human(
        'Existing CHALKO checkpoint is unreadable (' +
          clip(error.message, 200) +
          '); inspect it or archive it with chalko audit --new. The gate did not run.',
      );
  }
  if (state) await inspectSavedProcessLogs(state);
  if (interruptionUnresolved(state?.interruption)) {
    await saveTask(state);
    return human(
      'A prior CHALKO stop has unconfirmed process termination. Inspect its owned processes, then use chalko resume --reconcile from a trusted terminal before any new checks or reviews. The gate preserved the task and did not dispatch work.',
    );
  }
  if (state?.pendingMutation)
    return human('An interrupted repair needs human inspection (chalko resume --reconcile); the gate did not run.');
  if (state?.status === 'paused')
    return human(
      'The CHALKO task is paused by the user; the gate does not override a pause. Run chalko resume to re-enable it.',
    );
  if (policy.requireInstallPin) {
    let currentPolicyPin = null;
    try {
      installPin = await readOwnerRecord(movedFrom ? target : installed, 'install-policy');
      currentPolicyPin = await policyFingerprint(target);
    } catch (error) {
      ownerFailure = error;
      return human(
        'The installed validation policy could not be read (' +
          clip(error.message, 180) +
          '). Reinstall the CHALKO hooks from a trusted terminal.',
      );
    }
    if (!installPin || installPin.policyPin !== currentPolicyPin)
      return human(
        movedFrom
          ? 'The checkout moved from ' +
              sanitizeReportText(movedFrom) +
              ' to ' +
              sanitizeReportText(target) +
              ', so the installed validation policy for this path is missing or changed. Review the policy and re-run ' +
              chalkoCommand() +
              ' install-hooks ' +
              quoteHintArg(target) +
              ' --harness ' +
              harness +
              ' from a trusted terminal.'
          : 'The installed validation policy is missing or changed. Review the policy and reinstall the CHALKO hooks from a trusted terminal.',
      );
  }
  // A trusted configured reviewer selection also restores that provider's saved deadline.
  if (state?.origin === 'gate' && state.options.adapter !== policy.task.adapter) {
    const previousAdapter = state.options.adapter;
    state.options.adapter = policy.task.adapter;
    try {
      selectProviderQuota(state, previousAdapter, { now: now() });
    } catch (error) {
      return human(
        'The configured reviewer could not be selected (' +
          clip(error.message, 160) +
          '). The checkpoint was preserved and the gate did not run.',
      );
    }
  }
  const quotaPending = state && (state.status === 'waiting_limit' || state.resumeAfterQuota === true),
    retryDeadline = Date.parse(state?.retryAt);
  if (quotaPending && !Number.isFinite(retryDeadline))
    return human(
      'The saved quota wait has no valid reset deadline; inspect provider metadata before resuming. The gate did not dispatch work or reset budgets.',
    );
  // Check quota before replacing another workflow or resetting a gate cycle.
  if (quotaPending && retryDeadline > now()) {
    await saveTask(state);
    const why =
      (state.retryAtSource === 'recheck'
        ? 'Provider quota rejected without a reset time; the next bounded access check (' +
          state.quotaRechecks +
          ') is at ' +
          state.retryAt
        : 'Provider quota wait until ' + state.retryAt) + '; the gate did not dispatch new work.';
    return conclude({
      verdict: { decision: 'allow', kind: 'waiting_limit', items: [], why },
      message: allowMessage('human', { why, root: target }),
    });
  }
  // Skip a new no-edit turn only when a complete matching snapshot proves the current revision is the last evaluated one.
  if (
    state?.origin === 'gate' &&
    state.options.checksOnly === policy.task.checksOnly &&
    (state.options.focusedReview === true) === policy.task.focusedReview &&
    !quotaPending &&
    prior?.taskId === state.id &&
    prior.harness === harness &&
    prior.lastDecision === 'allow' &&
    !prior.suspended &&
    !prior.inProgress &&
    event.continuation !== true &&
    baseline?.validators &&
    baseline.revision &&
    baseline.revision === prior.lastEvaluated?.revision &&
    prior.policyPin === baseline.policyPin &&
    baseline.policyPin === (await policyFingerprint(target).catch(() => null))
  ) {
    state.accepted = Array.isArray(prior.acceptedPin) ? prior.acceptedPin : [];
    const report = await (deps.statusReport ?? statusReport)(state);
    if (
      report.gate.revision === baseline.revision &&
      report.gate.status === prior.lastEvaluated.status &&
      (!prior.lastEvaluated.contextHash || report.gate.contextHash === prior.lastEvaluated.contextHash) &&
      ((!baseline.journeysHash && !prior.lastEvaluated.journeysHash) ||
        baseline.journeysHash === prior.lastEvaluated.journeysHash)
    ) {
      const why =
        'No changes in the captured project scope. Previous gate status: ' +
        prior.lastEvaluated.status +
        '. No new checks or reviews ran.';
      const result = await conclude({
        verdict: { decision: 'allow', kind: 'no_changes', items: [], why },
        report,
        message: allowMessage('no_changes', { why, root: target }),
      });
      await closePromptBaseline(target, event, baseline);
      return result;
    }
  }
  if (state && state.origin !== 'gate') {
    const existing = await (deps.statusReport ?? statusReport)(state);
    if (existing.gate.status !== 'Verified')
      return human(
        'An existing non-gate CHALKO task is incomplete, so this Stop was not checked. Its checkpoint, quota deadline and budgets were preserved. To let the completion gate own this folder, archive that task from a trusted terminal: ' +
          chalkoCommand() +
          ' archive ' +
          quoteHintArg(target) +
          ' (or finish it first with ' +
          chalkoCommand() +
          ' resume ' +
          quoteHintArg(target) +
          ').',
      );
  }
  if (state && state.origin !== 'gate') {
    notes.push('Archived the existing non-gate task to ' + (await archiveTask(target)) + '.');
    state = null;
  }
  // Recovering from a quota wait, a pause or an interrupted repair continues the suspended cycle: same budget, baselines and snapshot.
  const matchingCycle = state?.origin === 'gate' && samePriorSession && prior.taskId === state.id;
  const interruptedCycle = matchingCycle && prior.inProgress === true && state.gateCycle?.id === prior.cycleId;
  const recoveryContinuation =
    matchingCycle &&
    (interruptedCycle ||
      quotaPending ||
      (prior.suspended === true && state.status !== 'verified') ||
      prior.lastKind === 'waiting_limit');
  if (interruptedCycle) notes.push('Resumed an interrupted Stop with the saved checkpoint and budgets.');
  // A new prompt's snapshot starts a new cycle.
  const fresh =
    !prior ||
    !state ||
    (prior.lastDecision !== 'continue' && !recoveryContinuation) ||
    prior.taskId !== state.id ||
    !samePriorSession ||
    (event.continuation === false && !recoveryContinuation) ||
    (!!baseline && baseline.id !== prior.baselineId && !recoveryContinuation);
  // An invalid journey can hold up initial task discovery. Retain the repair round and its budget
  // when the same prompt continues and eventually produces a valid task.
  const continuingBeforeTask =
    !state &&
    sameEarlyCycle &&
    prior.taskId === null &&
    prior.journeyStop &&
    prior.lastDecision === 'continue' &&
    event.continuation !== false;
  working = fresh && !continuingBeforeTask ? newCycle() : { ...prior };
  // A new snapshot must not reset a suspended gate cycle or certify its earlier edits.
  if (!recoveryContinuation) working.baselineId = baseline?.id ?? null;
  const promptSnapshot = baseline && baseline.id === working.baselineId ? baseline : null;
  const sameSession = samePriorSession;
  // Commits made before the first observed Stop cannot be attributed to this session.
  working.baseHead =
    sameSession && Object.hasOwn(prior, 'baseHead') ? prior.baseHead : await (deps.sessionHead ?? sessionHead)(target);
  // Uncommitted files an earlier session left behind belong to that session while their content is unchanged.
  working.carried = sameSession ? (prior.carried ?? null) : (prior?.endHashes ?? null);
  // Pin the policy before dispatch, including stops whose journey prevents task discovery.
  const pinPolicy = async () => {
    const { fingerprint: policyNow, text } = await gatePolicySnapshot(target);
    working.policyPin =
      sameSession && Object.hasOwn(prior, 'policyPin') ? prior.policyPin : (baseline?.policyPin ?? policyNow);
    if (working.policyPin !== policyNow) return false;
    // Use the pinned bytes even when a journey prevents discovery or the checkpoint predates Polish.
    if (text !== undefined)
      policy = { ...policy, maxRounds: gateRoundLimit(policy.maxRounds, JSON.parse(text)?.visualReview) };
    return true;
  };
  const policyChanged = () =>
    human(
      'chalko.config.json changed during this agent session (checks, ui or review policy), so the gate did not run with the edited policy. Review the change: revert it, or accept it by starting a new agent session.',
    );
  const journeyDecision = (error, status, why, budget) => ({
    status,
    path: JOURNEY_FILE.test(error.path ?? '') ? error.path : null,
    fingerprint: hash([error.path, error.message]),
    reason: clip(sanitizeReportText(why + (budget ? ' ' + budgetLine(budget) : '')), 1200),
  });
  const addedJourney = async error => {
    if (error?.code !== 'invalid_product_journey') return null;
    if (
      !promptSnapshot &&
      (Object.hasOwn(installPin?.validators ?? {}, error.path) ||
        protectedJourneys.has(error.path) ||
        protectedJourneys.size >= MAX_REMEMBERED_JOURNEYS)
    )
      return null;
    const baseJourneys = promptSnapshot ? null : await journeysAtBase(target, working.baseHead);
    if (!sessionAddedJourney(error.path, promptSnapshot, baseJourneys)) return null;
    return {
      type: 'journey',
      severity: 'high',
      id: 'journey:' + error.path,
      path: error.path,
      detail: clip(error.message, 400),
    };
  };
  const withHostBudget = async verdict => {
    if (verdict.decision !== 'continue' || !policy.maxAgentTokens) return verdict;
    const measured = await (deps.hostUsageSince ?? hostUsageSince)({
      harness,
      transcriptPath: event.transcriptPath,
      sessionId: event.sessionId,
      since: promptSnapshot?.capturedAt,
    });
    const budget = {
      max: policy.maxAgentTokens,
      ...roundBudget({
        max: policy.maxAgentTokens,
        used: measured.status === 'measured' ? measured.tokens : null,
        previous: working.agentTokens ?? [],
      }),
      ...(measured.status === 'measured' ? { source: measured.source } : { unavailable: measured.reason }),
    };
    if (!budget.fits) return { ...verdict, decision: 'allow', kind: 'budget_exhausted', budget };
    working.agentTokens = budget.stops.slice(-20);
    return verdict;
  };
  if (!state) {
    try {
      state = await (deps.createTask ?? createTask)(target, 'audit', policy.task, { origin: 'gate' });
    } catch (error) {
      if (error?.code !== 'invalid_product_journey') throw error;
      if (!(await pinPolicy())) return policyChanged();
      const journey = await addedJourney(error);
      const items = journey ? [journey] : [];
      const status = journey ? 'Needs review' : 'Blocked';
      const why = journey
        ? itemLine(journey, new Map())
        : 'Protected validation files could not be determined: ' +
          clip(error.message, 300) +
          '. Fix or remove the journey file, then stop again.';
      const unchanged = continuingBeforeTask
        ? prior.journeyStop.fingerprint === hash([error.path, error.message])
        : event.continuation;
      let kind = 'human';
      if (journey) {
        if (working.rounds >= policy.maxRounds) kind = 'rounds_exhausted';
        else if (unchanged || !event.sessionId) kind = 'no_progress';
        else kind = 'findings';
      }
      const verdict = await withHostBudget({
        decision: kind === 'findings' ? 'continue' : 'allow',
        kind,
        items,
        why,
      });
      const journeyStop = journeyDecision(error, status, why, verdict.budget);
      const message =
        verdict.decision === 'allow'
          ? (verdict.kind === 'no_progress'
              ? 'CHALKO gate: stop allowed, not Verified. Journey validation still fails.'
              : allowMessage(verdict.kind, { verdict, why, root: target, max: policy.maxRounds })) +
            (journey ? ' ' + why : '')
          : null;
      return conclude({
        verdict,
        journeyStop,
        message,
        reason:
          verdict.decision === 'continue'
            ? continuationReason({ kind: verdict.kind, items, round: working.rounds + 1, max: policy.maxRounds })
            : null,
      });
    }
    state.origin = 'gate';
    initializeUsage(state.usage, { adapter: state.options.adapter });
  } else {
    state.options = { ...state.options, ...policy.task };
    if (!policy.task.visualReviewAdapter) {
      delete state.options.visualReviewAdapter;
      delete state.options.visualReviewModels;
    }
    if (fresh) closeCycle(state, prior);
  }
  state.mode = 'audit';
  if (fresh || !state.gateCycle)
    state.gateCycle = { id: working.cycleId, startedAt: working.startedAt, usageStart: snapshot(state.usage) };
  working.taskId = state.id;
  delete working.journeyStop;
  // A worktree's first session has no gate state of its own; the main folder's last screenshots are its visual baseline.
  let seeded = null;
  if (!prior || prior.taskId === null) {
    try {
      seeded = (await (deps.readWorktreeBaseline ?? readWorktreeBaseline)(target))?.endViews ?? null;
    } catch (error) {
      ownerFailure = error;
      return human(
        'The CHALKO owner record could not be read (' +
          (error.kind ?? 'worktree-baseline') +
          ': ' +
          clip(error.message, 180) +
          '). The gate did not run.',
      );
    }
  }
  working.carriedViews = sameSession ? (prior.carriedViews ?? seeded) : (prior?.endViews ?? seeded);
  if (!working.endViews && (prior?.endViews ?? seeded)) working.endViews = prior?.endViews ?? seeded;
  // A person's accepted findings are pinned at the session's first stop, so an acceptance written during the session waits for the next.
  let acceptedPin = null;
  if (sameSession && Array.isArray(prior.acceptedPin)) acceptedPin = prior.acceptedPin;
  else {
    try {
      acceptedPin = await (deps.readAccepted ?? readAccepted)(target);
    } catch (error) {
      ownerFailure = error;
      return human(
        'The CHALKO owner record could not be read (' +
          (error.kind ?? 'accepted') +
          ': ' +
          clip(error.message, 180) +
          '). The gate did not run.',
      );
    }
  }
  working.acceptedPin = acceptedPin;
  state.accepted = working.acceptedPin;
  // Findings open before the session's first stop predate it, wherever they are; only newer ones in files the edit reaches are its own.
  working.knownFindings = sameSession ? (prior.knownFindings ?? null) : knownFindings(state);
  if (!(await pinPolicy())) return policyChanged();
  // Size the cycle only after applying the current policy's round limit.
  if (policy.adaptiveCalls && state.manifest)
    state.options.maxAgentCalls = adaptiveCallBudget(state.manifest, policy.task, policy.maxRounds);
  state.gateRequirements = { regressionTests: policy.requireTests };
  if (fresh) state.gateRegression = null;
  const validationStop = async ({ revision = state.manifest?.revision ?? null, edited = [], error = null }) => {
    const journey = await addedJourney(error);
    const blocked = !!error && !journey;
    const why = journey
      ? itemLine(journey, new Map())
      : error
        ? 'Protected validation files could not be determined: ' + clip(error.message, 300)
        : VALIDATOR_EDIT_REASON + listed(edited, 4);
    state.gateValidators = { edited, revision };
    state.status = blocked ? 'blocked' : 'needs_review';
    state.stopReason = why;
    state.gate = {
      status: blocked ? 'Blocked' : 'Needs review',
      revision,
      reasons: [why],
      scope: 'Validation integrity check only.',
    };
    await saveTask(state);
    const checks = (state.manifest?.checks ?? []).map(c => ({
      id: c.id,
      required: c.required !== false,
      current: false,
      evidence: null,
    }));
    const report = {
      gate: state.gate,
      checks,
      reviewedScopes: 0,
      totalScopes: state.reviewJobs.length,
      stopReason: why,
    };
    const items = [...tamperedItems(edited), ...(journey ? [journey] : [])];
    const unchanged = journey
      ? !fresh && prior.journeyStop?.fingerprint === hash([error.path, error.message])
      : working.lastRevision === revision;
    const canContinue = items.length && working.rounds < policy.maxRounds && (working.rounds === 0 || !unchanged);
    const kind = canContinue
      ? 'findings'
      : !journey
        ? 'human'
        : working.rounds >= policy.maxRounds
          ? 'rounds_exhausted'
          : 'no_progress';
    const verdict = await withHostBudget({ decision: canContinue ? 'continue' : 'allow', kind, items, why });
    return conclude({
      verdict,
      report,
      journeyStop:
        error?.code === 'invalid_product_journey'
          ? journeyDecision(error, report.gate.status, why, verdict.budget)
          : null,
      message:
        verdict.decision === 'allow'
          ? allowMessage(verdict.kind, { why, root: target, verdict, max: policy.maxRounds })
          : null,
      reason:
        verdict.decision === 'continue'
          ? continuationReason({
              kind,
              items,
              round: working.rounds + 1,
              max: policy.maxRounds,
              protectedPaths: edited,
            })
          : null,
    });
  };
  let initial;
  try {
    if (promptSnapshot?.validatorError) throw Error(promptSnapshot.validatorError);
    const manifest = await discover(target),
      validation = await validatorInventory(manifest);
    const changed = promptSnapshot
      ? null
      : await (deps.sessionChanges ?? sessionChanges)(target, working.baseHead, undefined, {
          carried: working.carried,
          hashes: validationHashes(manifest),
        });
    const installSnapshot =
      installPin && !promptSnapshot
        ? {
            validators: Object.keys(installPin.validators),
            files: installPin.validators,
            ...(installPin.dependencies === 1 ? { dependencies: 1 } : {}),
          }
        : null;
    const edited = editedValidators(
      validation.paths,
      validationHashes(manifest),
      promptSnapshot,
      changed,
      promptSnapshot ? null : await journeysAtBase(target, working.baseHead),
      validation.protectedInputs,
    );
    if (installSnapshot)
      edited.push(
        ...editedValidators(
          validation.paths,
          installHashes(manifest),
          installSnapshot,
          null,
          null,
          validation.protectedInputs,
        ),
      );
    initial = { revision: manifest.revision, edited: [...new Set(edited)].sort() };
  } catch (error) {
    return validationStop({ error });
  }
  if (initial.edited.length) return validationStop(initial);
  if (signal?.aborted) return interrupted();
  state.status = 'pending';
  await recordTaskAuthority(state);
  await saveTask(state);
  // Publish the in-progress cycle before any check or reviewer can spend the budget.
  // A force-killed Stop leaves an unverified report and the owner-bound identity for the next Stop.
  working.inProgress = true;
  await writeAtomic(
    join(target, '.chalko/gate-report.md'),
    reportMarkdown({
      harness,
      event,
      gate: working,
      policy,
      state,
      report: null,
      verdict: { decision: 'pending', kind: 'in_progress' },
      message:
        'No completion verdict. If the Stop was interrupted, the next Stop for this session can continue from the saved checkpoint.',
      notes,
    }),
    PRIVATE_WRITE,
  );
  await writeOwnerRecord(target, 'gate', working);
  // The rendered UI check and the visual review read this to render the screens the session's changes reach (ui-routes.mjs).
  await writeAtomic(
    join(target, '.chalko/session.json'),
    JSON.stringify({ baseHead: working.baseHead ?? null, carried: working.carried ?? null }),
    PRIVATE_WRITE,
  );
  if (signal?.aborted) return interrupted();
  lifecycle.state = state;
  signal?.addEventListener('abort', pause, { once: true });
  try {
    state = await (deps.runTask ?? (s => runTask(s, deps.taskDeps)))(state);
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    lifecycle.state = state;
    signal?.removeEventListener('abort', pause);
  }
  if (signal?.aborted) return interrupted();
  // Only a completed execution supersedes the prior interruption. A pause or
  // failed execution still needs that record for safe recovery.
  if (
    !['paused', 'waiting_limit', 'blocked'].includes(state.status) &&
    !state.resumeAfterQuota &&
    !state.pendingMutation
  ) {
    delete state.interruption;
    if (working) delete working.interruption;
  }
  // runTask records its gate reasons as the stop reason when nothing stopped it; those were computed before the regression evidence below
  // is persisted, so the log repeated a stale "lacks current gate evidence". The final reasons are in the report; a real stop reason stays.
  if (state.stopReason && state.status !== 'blocked' && state.stopReason === (state.gate?.reasons ?? []).join('; '))
    state.stopReason = null;
  const own = { carried: working.carried, hashes: validationHashes(state.manifest) };
  if (policy.requireTests)
    coverage = await (deps.regressionCoverage ?? regressionCoverage)(target, {
      base: working.baseHead,
      checks: state.manifest?.checks ?? [],
      manifest: state.manifest ?? null,
      snapshot: promptSnapshot,
      ...own,
    });
  // The criterion's result is persisted with the revision it was evaluated at, so CLI status and the shared engine see it too.
  state.gateRegression = policy.requireTests
    ? {
        ...coverage,
        version: REGRESSION_EVIDENCE_VERSION,
        revision: state.manifest?.revision ?? null,
        baselineId: promptSnapshot?.id ?? null,
      }
    : null;
  // Git sees no change in two different cases: a turn that edited nothing, and an agent that committed its work before its first stop
  // (the baseline moved past it). Git cannot tell them apart, so both counted every finding as the session's own, and a question-only
  // turn was sent back to fix older findings in files it never touched. A complete pre-prompt snapshot can: when no file differs from
  // it, nothing changed this turn and the set of changed files is empty. Committed work differs from the snapshot and keeps the old rule.
  const changed =
    (await (deps.sessionChanges ?? sessionChanges)(target, working.baseHead, undefined, own)) ??
    (snapshotUnchanged(promptSnapshot, own.hashes) ? new Set() : null);
  // Protected validators the session edited: check targets (also through npm scripts), instruction and criteria files, package and
  // tool configuration. Test files stay editable (adding a regression test is what the criterion asks); chalko.config.json has its own
  // pin. A file whose content still matches the pre-prompt snapshot predates the prompt. Persisted so CLI status is not Verified either.
  let validation;
  try {
    validation = await validatorInventory(state.manifest);
  } catch (error) {
    return validationStop({ error });
  }
  const edited = editedValidators(
    validation.paths,
    own.hashes,
    promptSnapshot,
    changed,
    promptSnapshot ? null : await journeysAtBase(target, working.baseHead),
    validation.protectedInputs,
  );
  state.gateValidators = { edited, revision: state.manifest?.revision ?? null };
  await saveTask(state);
  const report = await (deps.statusReport ?? statusReport)(state);
  // An injected status report (synthetic test fixture) carries its own revision, unrelated to the inspected one.
  if (policy.requireTests && !deps.statusReport && state.gateRegression.revision !== report.gate.revision) {
    coverage = {
      status: 'unknown',
      reason: 'the source revision changed after regression evidence was collected',
      source: coverage?.source,
      behavior: [],
      tests: [],
    };
    state.gateRegression = {
      ...coverage,
      version: REGRESSION_EVIDENCE_VERSION,
      revision: report.gate.revision,
      baselineId: promptSnapshot?.id ?? null,
    };
    await saveTask(state);
  }
  working.endHashes = await (deps.dirtyHashes ?? dirtyHashes)(target, working.baseHead, own.hashes);
  // Screenshot hashes play the same role for visual findings: views whose pixels the session did not change are pre-existing.
  const receipts = report.visualReview?.imageReceipts ?? [];
  const unchangedViews = working.carriedViews
    ? new Set(receipts.filter(r => working.carriedViews[r.id] === r.sha256).map(r => r.id))
    : null;
  if (receipts.length) working.endViews = Object.fromEntries(receipts.map(r => [r.id, r.sha256]));
  // With a known-findings baseline, follow transitive imports and importers to distinguish new findings from existing ones.
  // Without a known-findings baseline (a first gate run) known is null: there, medium-or-higher findings in those files count as the session's.
  const known = Array.isArray(working.knownFindings) ? new Set(working.knownFindings) : null;
  const reach = changed
    ? { files: reachedFiles(state.manifest?.fileImports, changed, { transitive: known !== null }), known }
    : null;
  const tool = await (deps.toolFingerprint ?? toolFingerprint)();
  // A built-in UI check that fails only on problems measured before this request (first-round evidence) is pre-existing: reported, not
  // sent back. Without that measurement nothing is known to predate the request.
  const uiBaseline = await preexistingUiFailures(target, report, promptSnapshot?.ui, {
    touchedSent: working.uiTouchedSent === true,
  });
  if (signal?.aborted) return interrupted();
  let verdict = {
    ...decideGate({
      report,
      state,
      gate: working,
      policy,
      coverage,
      changed,
      unchangedViews,
      reach,
      tool,
      tampered: tamperedItems(edited),
      preexistingChecks: uiBaseline.ids,
    }),
    ...(uiBaseline.comparison ? { uiComparison: uiBaseline.comparison } : {}),
    changed,
    unchangedViews,
    reach,
    tool,
  };
  let targetedVerification = null;
  if (
    verdict.decision === 'continue' &&
    verdict.kind === 'findings' &&
    (policy.verifyFindings || state.manifest?.verifyFindings) &&
    !state.options.checksOnly
  ) {
    const candidates = selectWeakSourceFindings(verdict.items, state);
    if (candidates.length) {
      const remainingTaskMs = Number.isFinite(state.options?.maxMinutes)
        ? Math.max(0, state.options.maxMinutes * 60000 - (state.activeMs || 0))
        : (state.options?.timeoutMs ?? 180000);
      targetedVerification = await (deps.verifyTargetedFindings ?? verifyTargetedFindings)({
        state,
        candidates,
        invokeAgent: deps.taskDeps?.invokeAgent ?? runAgent,
        deadline: now() + remainingTaskMs,
        now,
      });
      if (targetedVerification.checked > 0) await saveTask(state);
      if (targetedVerification.rejected?.length) {
        const rejectedIds = new Set(targetedVerification.rejected);
        verdict = {
          ...verdict,
          items: verdict.items.filter(i => !rejectedIds.has(i.id)),
          deferred: (verdict.deferred ?? 0) + targetedVerification.rejected.length,
        };
        if (!verdict.items.length) {
          verdict = {
            ...verdict,
            decision: 'allow',
            kind: 'filtered_findings',
            rejectedCount: targetedVerification.rejected.length,
          };
        }
      }
    }
  }
  verdict = await withHostBudget(verdict);
  // Elements the agent changed but that still fail go back once per cycle; afterwards they count as pre-existing.
  // That round sends the whole chalko:ui failure, pre-existing elements included, so it is also this cycle's pre-existing round.
  if (verdict.decision === 'continue' && uiBaseline.comparison?.touched?.length)
    working.uiTouchedSent = working.preexistingRound = true;
  const observe = state.manifest?.observeRules?.length
    ? evaluateObserveRules(state.manifest.observeRules, {
        changedFiles: changed ?? state.manifest.files,
        inventoryFiles: state.manifest.files,
        report: { ...report, gateRegression: state.gateRegression ?? null },
        manifest: state.manifest,
      })
    : null;
  // An injected status report does not read gateValidators; the report still must not say Verified after a validator edit.
  const tamperReason = edited.length ? VALIDATOR_EDIT_REASON + listed(edited, 4) : null;
  if (tamperReason && !report.gate.reasons.includes(tamperReason))
    report.gate = {
      ...report.gate,
      status: report.gate.status === 'Verified' ? 'Needs review' : report.gate.status,
      reasons: [...report.gate.reasons, tamperReason],
    };
  // A gate-only required criterion must also constrain the persisted report and returned status.
  if (report.gate.status === 'Verified' && ['human', 'waiting_limit'].includes(verdict.kind))
    report.gate = { ...report.gate, status: 'Needs review', reasons: [...report.gate.reasons, verdict.why] };
  // The report names the criterion's actual result instead of the generic persisted-evidence reason.
  if (
    policy.requireTests &&
    !['covered', 'not_needed'].includes(coverage?.status) &&
    (report.gate.status === 'Verified' || report.gate.reasons.includes(REGRESSION_EVIDENCE_REASON))
  ) {
    const why =
      coverage?.status === 'missing'
        ? (coverage.uncovered ?? coverage.behavior).length
          ? 'Behavior changed without a regression test that imports or names it: ' +
            listed(coverage.uncovered ?? coverage.behavior)
          : 'Behavior changed with regression tests no required check runs: ' + listed(coverage.notRun ?? [])
        : 'Regression-test criterion not evaluated: ' +
          clip(coverage?.reason ?? 'coverage evidence is missing or invalid', 300);
    report.gate = {
      ...report.gate,
      status: report.gate.status === 'Verified' ? 'Needs review' : report.gate.status,
      reasons: [...report.gate.reasons.filter(r => r !== REGRESSION_EVIDENCE_REASON), why],
    };
  }
  // The persisted status follows the gate's final status, including its own criterion and guards.
  state.gate = report.gate;
  if (state.status === 'verified' && report.gate.status !== 'Verified') state.status = 'needs_review';
  else if (state.status === 'needs_review' && report.gate.status === 'Verified') state.status = 'verified';
  await saveTask(state);
  if (verdict.decision === 'continue') {
    const protectedPaths = validatorPaths(
      validation.protectedFiles,
      state.manifest,
      verdict.items,
      validation.checkTargets,
    );
    // A test this session added or changed that no required check runs is not an oracle: the item asks the agent to move it into
    // checks/added/, so listing it as protected would contradict that (seen live: Codex kept a duplicate, unrun root test).
    const knownJourneys = new Set([
      ...Object.keys(promptSnapshot?.files ?? {}),
      ...Object.keys(installPin?.validators ?? {}),
    ]);
    const unrun = new Set(coverage?.unrunTests ?? []);
    const listedProtection = protectedPaths.filter(
      p => !unrun.has(p) && (!JOURNEY_FILE.test(p) || knownJourneys.has(p)),
    );
    const tails = new Map();
    for (const item of verdict.items.filter(i => i.type === 'check'))
      tails.set(item.id, await logTail(target, item.log, item.id));
    const hasUiConsumer = (state.manifest?.checks ?? []).some(c => c.journeys === true);
    const existingPaths = new Set(state.manifest?.files ?? []);
    const existingJourneys = [...existingPaths].filter(f => JOURNEY_FILE.test(f)).length;
    const room = Math.max(0, 8 - existingJourneys);
    const uiRelatedItems =
      verdict.kind === 'findings' && hasUiConsumer && room > 0
        ? verdict.items.filter(
            i =>
              i.type === 'visual' ||
              (i.type === 'check' && (i.id === 'chalko:ui' || i.id === 'runtime-ui')) ||
              (i.type === 'finding' && uiFinding(i)),
          )
        : [];
    let journeyNote = null;
    if (uiRelatedItems.length) {
      const names = [],
        seen = new Set();
      for (const item of uiRelatedItems) {
        const raw = String(item.id ?? item.title ?? 'ui').replace(/[^a-zA-Z0-9_-]/g, '');
        const slug =
          (raw.length > 12 ? raw.slice(0, 8) + '-' + hash(String(item.id ?? item.title ?? 'ui')).slice(0, 4) : raw) ||
          'ui';
        const file = 'checks/added/fix-' + slug + '.journey.json';
        if (!existingPaths.has(file) && !seen.has(file)) {
          seen.add(file);
          names.push(file);
          if (names.length >= Math.min(4, room)) break;
        }
      }
      if (names.length)
        journeyNote =
          'UI interaction journeys (' +
          existingJourneys +
          '/8 used, add at most ' +
          room +
          ' new file(s)): for each fixed defect triggered by interacting in the rendered UI, also add a declarative journey ' +
          JSON.stringify(names) +
          ' ({schema:1,id:filename stem matching the path,criterion,route?:configured UI route,viewport?:[w,h] from configured viewports,steps:[{action:fill|type|select|click|press|reload|assertText|assertContains|assertCount|assertVisible|assertValue,target?,value?,key?,expected?}]} with boolean assertVisible, int assertCount, no expected on actions); do not edit or delete pre-existing journey files.';
    }
    const reason = continuationReason({
      kind: verdict.kind,
      items: verdict.items,
      round: working.rounds + 1,
      max: policy.maxRounds,
      protectedPaths: listedProtection,
      tails,
      note:
        [
          state.status === 'blocked' && state.stopReason
            ? 'Note: part of the review could not run (' +
              clip(state.stopReason, 200) +
              '); fix the listed items anyway.'
            : null,
          journeyNote,
          verdict.deferred
            ? verdict.deferred +
              ' low-severity or pre-existing item(s) (in files this session did not change) are recorded in the report for the human; do not change them unless a listed fix requires it.'
            : null,
        ]
          .filter(Boolean)
          .join('\n') || null,
    });
    return conclude({ verdict, report, reason, observe, targetedVerification });
  }
  return conclude({
    verdict,
    report,
    observe,
    targetedVerification,
    message: allowMessage(verdict.kind, {
      report,
      verdict,
      max: policy.maxRounds,
      checksOnly: state.options.checksOnly,
      coverage,
      why:
        verdict.why ??
        (state.stopReason
          ? 'stop allowed (' + report.gate.status + '): ' + clip(state.stopReason, 400)
          : 'stop allowed'),
      root: target,
    }),
  });
}

/** UserPromptSubmit output for opt-in first-round evidence: measured problems become additional context for the agent's first round
 * (Claude Code and Codex read hookSpecificOutput.additionalContext); a passing or skipped measurement adds nothing to the prompt. */
export function promptEvidenceOutput(evidence) {
  if (evidence?.text)
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: evidence.text } };
  if (evidence?.skipped && !evidence.quiet)
    return { systemMessage: 'CHALKO first-round evidence skipped: ' + clip(evidence.skipped, 240) };
  return {};
}

/** CLI entry: always returns one harness JSON object; internal errors fail open and are logged under .chalko. */
export async function gateCommand(argv, { stdin = process.stdin, deps = {}, readTimeoutMs = 10000, signal } = {}) {
  let harness = null,
    root,
    input = null,
    captureBaseline = false;
  const started = Date.now();
  try {
    const parsed = parseGateArguments(argv);
    harness = parsed.harness;
    root = parsed.root;
    captureBaseline = parsed.captureBaseline === true;
    // A nested CHALKO reviewer that loads the project's prompt hook must not replace the outer task's snapshot.
    if (captureBaseline && (deps.env ?? process.env)[GATE_MARKER] === '1') return {};
    input = await readBoundedJson(stdin, { timeoutMs: readTimeoutMs, signal });
    if (captureBaseline) {
      const { evidence } = await capturePromptBaseline(harness, root, input, deps, {
        evidence: parsed.promptEvidence === true,
      });
      return promptEvidenceOutput(evidence);
    }
    const result = await runGate({ harness, input, root, options: parsed.options, deps, signal });
    if (result.kind !== 'nested')
      await gateLog(result.target ?? root ?? normalizeStopEvent(harness, input).root, {
        harness,
        decision: result.decision,
        kind: result.kind,
        ...(result.kind === 'skip' ? { message: result.message } : {}),
        status: result.status ?? null,
        round: result.round ?? null,
        ...(result.reasons ? { reasons: result.reasons, items: result.items, deferred: result.deferred } : {}),
        ...(result.failed ? { failed: true } : {}),
        ...(result.flaky?.length ? { flaky: result.flaky } : {}),
        ...(result.movedFrom ? { movedFrom: result.movedFrom, warning: result.warning } : {}),
        ...(result.observe?.triggered?.length ? { observeTriggered: result.observe.triggered.length } : {}),
        ...(result.targetedVerification?.checked
          ? {
              targetedVerification: {
                checked: result.targetedVerification.checked,
                rejected: result.targetedVerification.rejected.length,
              },
            }
          : {}),
        ...(result.interruption ? { interruption: result.interruption } : {}),
        durationMs: Date.now() - started,
      });
    return result.output;
  } catch (error) {
    if (signal?.aborted) return formatDecision(harness, { decision: 'allow', message: STOP_INTERRUPTED });
    if (captureBaseline) return { systemMessage: 'CHALKO prompt baseline unavailable: ' + clip(error.message, 300) };
    await gateLog(
      root ??
        (typeof input?.cwd === 'string'
          ? input.cwd
          : Array.isArray(input?.workspacePaths) && typeof input.workspacePaths[0] === 'string'
            ? input.workspacePaths[0]
            : undefined),
      { harness, decision: 'allow', kind: 'error', error: clip(error?.message, 500), durationMs: Date.now() - started },
    );
    return formatDecision(harness, {
      decision: 'allow',
      message:
        'CHALKO gate could not verify this work: an internal error, so it failed open (stop allowed, nothing verified): ' +
        clip(error?.message, 300),
    });
  }
}
