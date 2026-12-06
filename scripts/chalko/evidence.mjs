import { improvementScope } from './improvement-policy.mjs';
import { jobReviewerOptions, routeIsCurrent } from './execution-options.mjs';
import { createHash } from 'node:crypto';
export const hash = value =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex');
/** Normalize a repository-relative path supplied by a reviewer, including Windows separators. */
export function reviewPath(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return null;
  const path = value.replaceAll('\\', '/').replace(/^\.\//, '');
  return /^[a-z]:/i.test(path) || path.split('/').some(part => !part || part === '.' || part === '..') ? null : path;
}
const reportsPath = (paths, path) =>
  Array.isArray(paths) && (paths.includes(path) || paths.some(value => reviewPath(value) === path));
export function reviewCoversAssignedPath(job, review, path) {
  return (
    reportsPath(review.reviewedFiles, path) ||
    (/\.(?:md|markdown|txt|rst|adoc)$/i.test(path) &&
      (job.criteriaFiles ?? []).includes(path) &&
      reportsPath(review.reviewedCriteria, path))
  );
}
function coversContract(job, review) {
  return (
    !job.contractItems?.length ||
    (review.contractHash === job.contractHash &&
      Array.isArray(review.contractVerdicts) &&
      review.contractVerdicts.length === job.contractItems.length &&
      job.contractItems.every((item, i) => review.contractVerdicts[i]?.id === item.id))
  );
}
export function coversReviewJob(job, review) {
  return (
    review?.status === 'completed' &&
    coversContract(job, review) &&
    job.files.every(f => reviewCoversAssignedPath(job, review, f)) &&
    (job.criteriaFiles ?? []).every(
      f => reportsPath(review.reviewedCriteria, f) || reportsPath(review.reviewedFiles, f),
    ) &&
    (!job.reviewObjectives ||
      (Array.isArray(review.reviewedObjectives) &&
        job.reviewObjectives.every(o => review.reviewedObjectives.includes(o))))
  );
}
export const REGRESSION_EVIDENCE_VERSION = 2;
export const REGRESSION_EVIDENCE_REASON = 'Regression-test criterion lacks current gate evidence';
export const VALIDATOR_EDIT_REASON = 'Protected validation file(s) changed in this session: ';
const SHA256 = /^[a-f0-9]{64}$/;
export function checkJourneysMatch(check, evidence) {
  if (check?.journeys !== true) return true;
  return (
    typeof check.journeysHash === 'string' &&
    SHA256.test(check.journeysHash) &&
    evidence?.journeysHash === check.journeysHash &&
    evidence?.endJourneysHash === check.journeysHash
  );
}
export function checkCwdMatches(check, evidence, root) {
  const cwd = check.cwd || root;
  return typeof cwd === 'string' && cwd.length > 0 && evidence?.cwdHash === hash(cwd);
}
export function verificationGate(state, revision) {
  const reasons = [];
  if (state.status === 'paused') reasons.push('The task is paused by the user');
  if (state.status === 'waiting_limit' || state.resumeAfterQuota === true)
    reasons.push('Provider quota recovery is pending');
  // A gate task's regression-test criterion is part of its verification: CLI status and the shared engine need the gate's evidence for this revision.
  if (state.origin === 'gate' && state.gateRequirements?.regressionTests !== false) {
    const coverage = state.gateRegression;
    if (
      coverage?.version !== REGRESSION_EVIDENCE_VERSION ||
      coverage.revision !== revision ||
      !['covered', 'not_needed'].includes(coverage?.status)
    )
      reasons.push(REGRESSION_EVIDENCE_REASON);
  }
  // A check that passes after the session edited its validator (or another protected validation file) is not evidence.
  const edited =
    state.origin === 'gate' && state.gateValidators?.revision === revision && Array.isArray(state.gateValidators.edited)
      ? state.gateValidators.edited
      : [];
  if (edited.length)
    reasons.push(VALIDATOR_EDIT_REASON + edited.slice(0, 4).join(', ') + (edited.length > 4 ? ', …' : ''));
  // Findings a person accepted (chalko accept, pinned by the gate per agent session) stay listed but do not block Verified.
  const accepted = new Set((state.accepted ?? []).map(a => a.id));
  if (!Array.isArray(state.manifest.files) || !state.manifest.files.length)
    reasons.push('No reviewable repository files discovered');
  if (state.revision !== revision) reasons.push('Source changed since checkpoint');
  const requiredChecks = state.manifest.checks.filter(c => c.required !== false);
  if (!requiredChecks.length) reasons.push('No required executable quality checks configured');
  for (const check of requiredChecks) {
    const e = state.evidence.filter(e => e.checkId === check.id).at(-1),
      journeysOk = checkJourneysMatch(check, e);
    const bound =
      checkCwdMatches(check, e, state.manifest.root) && JSON.stringify(e.command) === JSON.stringify(check.command);
    // A check that ran and failed at this revision is named as failed, as the report's check line says; incomplete means not run or not finished.
    if (check.blockedReason) reasons.push('Check blocked: ' + check.id);
    else if (e?.status === 'failed' || e?.status === 'flaky') {
      if (e.revision !== revision || e.endRevision !== revision || !journeysOk || !bound)
        reasons.push('Check stale: ' + check.id);
      else if (e.status === 'failed')
        reasons.push(
          'Check failed: ' + check.id + (Number.isSafeInteger(e.exitCode) ? ' (exit ' + e.exitCode + ')' : ''),
        );
      else reasons.push('Check flaky: ' + check.id + ' (failed then passed on rerun; stable pass required)');
    } else if (!e || e.status !== 'passed' || e.exitCode !== 0) reasons.push('Check incomplete: ' + check.id);
    else if (e.revision !== revision || e.endRevision !== revision || !journeysOk)
      reasons.push('Check stale: ' + check.id);
    else if (!e.startedAt || !e.finishedAt || !e.log || !bound)
      reasons.push('Check lacks execution evidence: ' + check.id);
  }
  if (!state.reviewJobs.length) reasons.push('Source review not configured');
  for (const job of state.reviewJobs) {
    const reviewer = jobReviewerOptions(state.options, job);
    const r = state.reviews.filter(r => r.jobId === job.id && r.scopeHash === job.scopeHash).at(-1);
    if (r?.findings?.some(id => !accepted.has(id))) reasons.push('Review reported findings: ' + job.id);
    if (!coversReviewJob(job, r)) reasons.push('Area unreviewed: ' + job.id);
    // A second-opinion twin counts only when the second reviewer made it.
    else if (job.secondOpinion === true && r.reviewAdapter !== reviewer.adapter)
      reasons.push('Area not reviewed by the configured second reviewer (' + reviewer.adapter + '): ' + job.id);
    // With a separate reviewer, only its own reviews are independent evidence.
    else if (
      job.secondOpinion !== true &&
      state.options?.reviewAdapter &&
      r.reviewAdapter !== state.options.reviewAdapter
    )
      reasons.push('Area not reviewed by the configured reviewer (' + state.options.reviewAdapter + '): ' + job.id);
    else if (!routeIsCurrent(reviewer, r.route))
      reasons.push('Area reviewed with a different model/effort than the current routing (pre-fix route): ' + job.id);
  }
  if (
    state.manifest.stack.some(s => /frontend|next|react|vue|svelte/i.test(s)) &&
    state.manifest.uiDisabled !== true &&
    !requiredChecks.some(c => c.id === 'runtime-ui' || c.id === 'chalko:ui')
  )
    reasons.push(
      'UI runtime/visual criteria need a required runtime-ui check; source inspection alone is insufficient',
    );
  if (state.manifest.visualReview) {
    const visual = state.visualReviews?.at(-1);
    if (
      state.mode === 'fix' &&
      state.options.improveUX === true &&
      improvementScope(state, visual?.visualReview).authorized.length
    )
      reasons.push('Authorized UX improvements remain without a clean current follow-up review');
    // A complete review with findings may still pass: checkedGate adds the settled status (visual-phase.mjs), which keeps every finding
    // that is neither contradicted by current measurement nor explicitly accepted.
    if (
      !visual ||
      visual.revision !== revision ||
      visual.policyHash !== hash(state.manifest.visualReview) ||
      !['passed', 'findings'].includes(visual.visualReview?.status) ||
      visual.visualReview?.improvementReview?.status !== 'complete' ||
      !Array.isArray(visual.visualReview?.reviewedImages) ||
      visual.visualReview.reviewedImages.length !== state.manifest.visualReview.views.length ||
      !state.manifest.visualReview.views.every(id => visual.visualReview.reviewedImages.includes(id)) ||
      !visual.log ||
      !visual.logHash
    )
      reasons.push('Declared visual review lacks clean current execution evidence');
  }
  if (state.findings.some(f => f.status !== 'resolved' && !accepted.has(f.id))) reasons.push('Unresolved findings');
  if (state.pendingMutation) reasons.push('Interrupted mutation requires reconciliation');
  if (state.stopReason && state.status === 'blocked') reasons.push(state.stopReason);
  return {
    status: reasons.length ? (state.status === 'blocked' ? 'Blocked' : 'Needs review') : 'Verified',
    reasons: [...new Set(reasons)],
    revision,
    scope:
      'Configured commands and declared source reviews' +
      (state.manifest.visualReview ? ', plus configured static visual views' : '') +
      (state.manifest.uiDisabled === true
        ? '. Rendered UI checks disabled by owner (ui: false in chalko.config.json)'
        : '') +
      '. No zero-defect or overall design guarantee.',
  };
}
