import { readFile } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';
import { checkJourneysMatch, hash } from './evidence.mjs';
import { interruptionUnresolved } from './process-recovery.mjs';
import { isCheckFinding } from './repair-loop.mjs';
import { reviewerOptions, secondReviewProfile } from './execution-options.mjs';
import { FOCUSED_SOURCE_REVIEW } from './prompts.mjs';
import { buildReviewJobs, reviewIdentity, withSecondOpinions } from './review-planner.mjs';

export const CHECKPOINT_DIRS = Object.freeze(['.chalko', '.vyrun']);
export const LOG_DIR_PREFIXES = Object.freeze(['.chalko/logs/', '.vyrun/logs/']);
export const MAX_TASK_BYTES = 32 * 1024 * 1024;
export const CAPTURE_CHECKS = ['runtime-ui', 'chalko:ui'];
export const EVIDENCE_KEY_UNAVAILABLE = 'CHALKO evidence key unavailable; saved evidence cannot be verified: ';
export const PROCESS_RECOVERY_REASON =
  'Process termination remains unconfirmed; inspect the owned processes and descendants, then resume with --reconcile from a trusted interactive terminal';

export const within = (root, file) => {
  const r = relative(root, file);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep);
};

export function stateLogRoot(root, log) {
  if (typeof log !== 'string') return null;
  const prefix = LOG_DIR_PREFIXES.find(p => log.startsWith(p));
  return prefix ? join(root, prefix.slice(0, -1)) : null;
}

export const userStopped = state => state.status === 'paused' || state.stopReason === 'User interrupted the CLI';

export async function skill() {
  return (await readFile(new URL('../../skills/harness-review/SKILL.md', import.meta.url), 'utf8')).slice(0, 16000);
}

/** The review plan of a CLI/API task: the declared scopes (buildReviewJobs) and, with the opt-in second review, a second-opinion twin
 * after each high-risk scope (withSecondOpinions). Every place that (re)builds state.reviewJobs uses this, so the twins and their
 * cache identity stay the same across create, resume, repair and status. Stop-gate and hook plans call buildReviewJobs directly. */
export function planReviewJobs(options, manifest, skillHash, { reviewSupport } = {}) {
  const identity = reviewIdentity(reviewerOptions(options));
  return withSecondOpinions(
    buildReviewJobs(manifest, skillHash, {
      strategy: options.reviewStrategy,
      reviewContext: options.reviewContext,
      ...(reviewSupport ? { reviewSupport } : {}),
      reviewIdentity: options.focusedReview ? hash({ identity, focus: FOCUSED_SOURCE_REVIEW }) : identity,
    }),
    secondReviewProfile(options),
  );
}

export function uxPolicyError(mode, options, manifest) {
  if (!options.improveUX) return null;
  if (manifest.visualReview?.polish) return 'Polish keeps suggestions advisory. Choose Polish or --improve-ux.';
  if (manifest.uiuxApply)
    return 'Choose --improve-ux experiments or visualReview.applyOpportunities; both cannot run on the same task';
  if (mode !== 'fix' || options.checksOnly || !manifest.visualReview)
    return '--improve-ux requires a fix task with model review and visualReview configured';
  return null;
}

export function assertTaskPolicy(mode, options, manifest) {
  const uxError = uxPolicyError(mode, options, manifest);
  if (uxError) throw Error(uxError);
  if (
    !['audit', 'fix'].includes(mode) ||
    !['claude', 'codex', 'antigravity', 'antigravity-sdk', 'api', 'opencode'].includes(options.adapter)
  )
    throw Error('Unsupported mode or agent');
  if (
    (options.adapter === 'opencode' || (options.adapter === 'antigravity' && !options.checksOnly)) &&
    manifest.visualReview &&
    !options.visualReviewAdapter
  )
    throw Error(
      (options.adapter === 'antigravity' ? 'Antigravity ACP' : 'OpenCode') +
        ' does not support the declared visualReview criteria; use a visual-capable adapter',
    );
}

export const isCurrentFlakyCheck = (state, checkId) => {
  const check = state.manifest?.checks?.find(c => c.id === checkId && c.required !== false);
  if (!check) return false;
  const e = state.evidence?.filter(ev => ev.checkId === checkId).at(-1);
  return (
    e?.status === 'flaky' &&
    e.revision === state.revision &&
    e.endRevision === state.revision &&
    checkJourneysMatch(check, e)
  );
};

export const isFlakyCheckFinding = (state, f) => isCheckFinding(f) && isCurrentFlakyCheck(state, f.id.slice(6));

export function recordInterruptedRepair(state) {
  const attempt = state.mutationAttempt;
  if (!attempt || attempt.recorded || !state.pendingMutation) return;
  state.iterations++;
  if (state.repairApplication?.status === 'applying') state.repairApplication.status = 'interrupted';
  state.repairs.push({
    attemptId: attempt.id,
    revision: attempt.revision,
    endRevision: null,
    findings: attempt.findings,
    method: attempt.method,
    status: 'interrupted',
    at: attempt.at,
    application: state.repairApplication ? JSON.parse(JSON.stringify(state.repairApplication)) : undefined,
  });
  attempt.recorded = true;
}

export function processRecoveryStopped(state) {
  if (!interruptionUnresolved(state.interruption)) return false;
  if (state.status !== 'paused') {
    state.status = 'blocked';
    state.stopReason = PROCESS_RECOVERY_REASON;
  }
  return true;
}

/** A returned process receipt is independent of the provider/check status. Keep it before any further work:
 * even a completed response cannot authorize another dispatch while its process tree may still be alive.
 * Ordinary synthetic results without a termination receipt retain their existing semantics. */
export function rememberProcessTermination(state, result, detail) {
  if (!result?.termination || result.termination.confirmed === true) return null;
  const at = new Date().toISOString(),
    receipt = { ...result.termination, ...detail, at };
  const prior = interruptionUnresolved(state.interruption) ? state.interruption : null;
  const processes = [...(Array.isArray(prior?.processes) ? prior.processes : []), receipt];
  const legacyPids = (Array.isArray(prior?.terminationUnconfirmed) ? prior.terminationUnconfirmed : [])
    .map(row => (typeof row === 'object' ? row?.pid : row))
    .filter(
      pid => Number.isSafeInteger(pid) && pid > 0 && !processes.some(p => p?.pid === pid && p.confirmed !== true),
    );
  state.interruption = {
    ...(prior ?? { signal: 'process-termination', executionId: state.execution?.id ?? null, stopRequestedAt: at }),
    termination: 'unconfirmed',
    terminationConfirmedAt: null,
    processes,
    // Pids, the same shape the CLI signal record uses, so merged records stay uniform.
    terminationUnconfirmed: [
      ...new Set(legacyPids),
      ...processes.filter(p => p?.confirmed !== true).map(p => p?.pid ?? null),
    ],
  };
  state.stopDetail = { kind: 'process_termination_unconfirmed', reason: 'Process termination remains unconfirmed', at };
  recordInterruptedRepair(state);
  processRecoveryStopped(state);
  return receipt;
}
