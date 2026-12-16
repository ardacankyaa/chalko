import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectRepository, unrunTestScripts } from '../../src/project/repository.mjs';
import { hash, checkCwdMatches, checkJourneysMatch, verificationGate, coversReviewJob } from './evidence.mjs';
import { loadEvidenceKey, cachedEvidenceKey, SEAL_LIMIT } from './evidence-seal.mjs';
import { inspectValidationProtection, protectedValidationFiles } from '../../src/project/protection.mjs';
import {
  currentRouteFor,
  jobReviewerOptions,
  reviewerOptions,
  routeIsCurrent,
  routeMatchesCurrent,
  routingPreview,
  secondReviewerOptions,
  secondReviewerDistinctness,
} from './execution-options.mjs';
import { SECOND_OPINION_SUFFIX } from './review-planner.mjs';
import { scopeRecheckSupport } from './scope-recheck.mjs';
import { summarizeContract } from './contract.mjs';
import { checkContractEvidenceVerdicts } from './contract-evidence.mjs';
import { currentBaselineRecord, RED_ACCEPTED } from './regression-evidence.mjs';
import { taskMetrics, workflowTiming } from './metrics.mjs';
import { readBoundUiEvidence, visualEvidence, visualSummary } from './visual-phase.mjs';
import { readVisualDiagnosis, canResolveVisualFinding } from './visual-diagnosis.mjs';
import { uiuxGateReasons, uiuxApplicationSummary } from './visual-apply.mjs';
import { discover, isolatedRegression, REGRESSION_INVENTORY_CHECK } from './discovery.mjs';
import { interruptionUnresolved } from './process-recovery.mjs';
import { initializeUsage } from './usage.mjs';
import { loopPhase } from './improvement-policy.mjs';
import { stopHandoff } from './handoff.mjs';
import { stalledFindings } from './repair-loop.mjs';
import { skill, planReviewJobs, uxPolicyError } from './harness-policy.mjs';
import { lifecycleReport, quotaRole } from './harness-quota.mjs';
import {
  adoptLegacyKeys,
  evidenceSeal,
  inspectSavedProcessLogs,
  isCurrentSourceResolution,
  processRecoveryGate,
  sealedOpenFindingGaps,
  validCurrentSourceResolution,
  validLog,
} from './harness-seals.mjs';
import { ownAddedRegressions, taskBudgetPlan } from './harness-repair-prompt.mjs';
import { evaluateObserveRules } from './observe-rules.mjs';
import { readOwnerRecord } from './owner-records.mjs';

export async function redGateReasons(state, manifest) {
  const reasons = [];
  for (const path of ownAddedRegressions(state, manifest.files.filter(isolatedRegression))) {
    const record = await currentBaselineRecord(state, path, manifest, evidenceSeal);
    if (!record || (record.status === 'failed_before' && !(await validLog(state, record))))
      reasons.push(
        "Added regression test not checked against the code before this task's repairs (never checked, changed since, or its record is not sealed): " +
          path,
      );
    else if (record.status === 'passed_before')
      reasons.push('Added regression test passes on the code before its repair, so it does not show the fix: ' + path);
    else if (!RED_ACCEPTED.includes(record.status))
      reasons.push(
        "Added regression test could not be checked against the code before this task's repairs (" +
          record.status +
          (record.reason ? ': ' + record.reason : '') +
          '): ' +
          path,
      );
  }
  return reasons;
}

export async function evaluationContext(state, current) {
  const skillHash = hash(await skill(state.root)),
    jobs = planReviewJobs(state.options, current, skillHash, { reviewSupport: scopeRecheckSupport(state) }),
    logs = new Map();
  // Read-only: a missing or possibly exposed key is not created or rotated here; every record then reads as unsigned.
  await loadEvidenceKey(state.root, { refresh: true }).catch(() => null);
  adoptLegacyKeys(state, jobs);
  const isValidLog = record => {
    if (!logs.has(record)) logs.set(record, validLog(state, record));
    return logs.get(record);
  };
  return { skillHash, jobs, isValidLog, sourceVerdicts: new Map() };
}

export function currentReviewRoute(options, job, record) {
  if (job.secondOpinion === true) {
    if (record.reviewAdapter !== options.adapter) return false;
  } else if (options.reviewAdapter && record.reviewAdapter !== options.reviewAdapter) return false;
  if (!job.contractItems?.length) return routeIsCurrent(options, record.route);
  return record.contractAdapter === options.adapter && routeMatchesCurrent(options, record.route);
}

export async function currentContract(state, manifest, context) {
  if (!manifest.contract) return null;
  const records = [];
  for (const job of context.jobs) {
    if (!job.contractItems?.length) continue;
    const record = state.reviews.filter(r => r.jobId === job.id && r.scopeHash === job.scopeHash).at(-1);
    if (
      record?.revision === manifest.revision &&
      coversReviewJob(job, record) &&
      currentReviewRoute(jobReviewerOptions(state.options, job), job, record) &&
      (await context.isValidLog(record))
    ) {
      const contractVerdicts = await checkContractEvidenceVerdicts(
        state,
        manifest,
        record.contractVerdicts,
        record.reviewedFiles,
        { sealStatus: evidenceSeal, isValidLog: context.isValidLog },
      );
      records.push({ ...record, contractVerdicts });
    }
  }
  const limits = (state.reviewFailures ?? [])
    .filter(f => f.contractCoverageLimit && context.jobs.some(j => j.id === f.jobId && j.scopeHash === f.scopeHash))
    .map(f => f.contractCoverageLimit);
  return summarizeContract(manifest.contract, records, limits);
}

export async function checkedGate(state, revision, currentManifest, provided) {
  const current = currentManifest || (await discover(state.root)),
    context = provided || (await evaluationContext(state, current));
  const gate = verificationGate({ ...state, manifest: current, reviewJobs: context.jobs }, revision);
  context.contract = await currentContract(state, current, context);
  if (context.contract && (context.contract.open.length || context.contract.coverageLimits.length)) {
    const { counts, coverageLimits } = context.contract;
    gate.reasons.push(
      'Contract verification incomplete: ' +
        counts.not_met +
        ' not met, ' +
        counts.unverified +
        ' unverified' +
        (coverageLimits.length ? ', ' + coverageLimits.length + ' coverage limit(s)' : ''),
    );
  }
  processRecoveryGate(state, gate);
  gate.contextHash = hash({
    revision: current.revision,
    policyHash: current.policyHash,
    skillHash: context.skillHash,
    jobs: context.jobs.map(j => [j.id, j.scopeHash]),
    checks: current.checks
      .filter(c => c.required !== false)
      .map(c => [
        c.id,
        c.command,
        c.cwd,
        c.blockedReason ?? null,
        ...(c.journeys === true ? [c.journeysHash ?? null] : []),
      ]),
  });
  for (const check of current.checks.filter(c => c.required !== false && c.blockedReason)) {
    if (check.id === REGRESSION_INVENTORY_CHECK) {
      gate.reasons.push(check.blockedReason);
      gate.status = 'Blocked';
    } else gate.reasons.push('Validation command requires review: ' + check.id);
  }
  if (current.policyHash !== state.manifest.policyHash) gate.reasons.push('Quality policy changed since execution');
  if (context.skillHash !== state.skillHash) gate.reasons.push('Review skill changed since execution');
  const uxError = uxPolicyError(state.mode, state.options, current);
  if (uxError) gate.reasons.push(uxError);
  const visual = await visualEvidence(state, current, r => context.isValidLog(r));
  if (current.visualReview && visual.status !== 'passed')
    gate.reasons.push(
      'Visual review ' +
        visual.status +
        ': ' +
        (visual.reason || 'declared static views require a clean current review'),
    );
  gate.reasons.push(...uiuxGateReasons(state, current.revision));
  gate.reasons.push(...(await redGateReasons(state, current)));
  const records = [
    ...current.checks.map(c => state.evidence.filter(e => e.checkId === c.id).at(-1)),
    ...context.jobs.map(j => state.reviews.filter(r => r.jobId === j.id && r.scopeHash === j.scopeHash).at(-1)),
  ].filter(Boolean);
  for (const record of records)
    if (!(await context.isValidLog(record))) {
      const seal = await evidenceSeal(state, record),
        id = record.checkId || record.jobId;
      gate.reasons.push(
        seal === 'unsigned'
          ? 'Execution evidence unsigned (no owner-key seal; legacy or externally added record): ' + id
          : seal === 'invalid'
            ? 'Execution evidence seal invalid (record or log changed after the harness wrote it): ' + id
            : 'Execution evidence missing or altered: ' + id,
      );
    }
  const gaps = await sealedOpenFindingGaps(state);
  if (gaps.length)
    gate.reasons.push(
      'Sealed open finding(s) missing or changed, or resolved without a sealed verdict: ' +
        gaps.slice(0, 6).join(', ') +
        (gaps.length > 6 ? ', …' : ''),
    );
  for (const finding of state.findings.filter(isCurrentSourceResolution)) {
    if (
      !(await validCurrentSourceResolution(
        state,
        finding,
        current,
        context.jobs,
        context.isValidLog,
        context.sourceVerdicts,
      ))
    )
      gate.reasons.push('Current source resolution needs fresh evidence: ' + finding.path);
  }
  if (state.options?.partialAudit === true || state.auditScope === 'partial')
    gate.reasons.push(
      'Explicitly authorized partial audit (--partial-audit); full audit verification requires running without --partial-audit',
    );
  processRecoveryGate(state, gate);
  if (gate.reasons.length && gate.status === 'Verified') gate.status = 'Needs review';
  return gate;
}

export async function currentChecks(state, current, context) {
  return Promise.all(
    current.checks.map(async check => {
      const e = state.evidence.filter(e => e.checkId === check.id).at(-1) || null;
      const fresh =
        !!e &&
        (!check.blockedReason || e.status === 'blocked') &&
        state.manifest.policyHash === current.policyHash &&
        e.revision === current.revision &&
        e.endRevision === current.revision &&
        checkJourneysMatch(check, e) &&
        checkCwdMatches(check, e, current.root) &&
        !!e.startedAt &&
        !!e.finishedAt &&
        JSON.stringify(e.command) === JSON.stringify(check.command) &&
        (await context.isValidLog(e));
      return { id: check.id, required: check.required !== false, current: fresh, evidence: e };
    }),
  );
}

export async function verifiedResolutions(state, current, context, checks) {
  if (
    interruptionUnresolved(state.interruption) ||
    state.pendingMutation ||
    state.revision !== current.revision ||
    state.manifest.policyHash !== current.policyHash ||
    context.skillHash !== state.skillHash
  )
    return [];
  const required = checks.filter(c => c.required);
  if (!required.length || required.some(c => !c.current || c.evidence.status !== 'passed' || c.evidence.exitCode !== 0))
    return [];
  const verified = [];
  for (const finding of state.findings.filter(f => f.status === 'resolved')) {
    if (finding.origin === 'visual') {
      const visual = await visualEvidence(state, current, r => context.isValidLog(r));
      if (
        !canResolveVisualFinding(visual, finding) ||
        finding.visualPolicyHash !== hash(current.visualReview) ||
        !(await context.isValidLog({ log: finding.diagnosisLog, logHash: finding.diagnosisLogHash })) ||
        !(await context.isValidLog({ log: finding.visualLog, logHash: finding.visualLogHash }))
      )
        continue;
    }
    if (finding.id.startsWith('check:')) {
      if (required.some(c => finding.id === 'check:' + c.id)) verified.push(finding.id);
      continue;
    }
    if (isCurrentSourceResolution(finding)) {
      if (
        await validCurrentSourceResolution(
          state,
          finding,
          current,
          context.jobs,
          context.isValidLog,
          context.sourceVerdicts,
        )
      )
        verified.push(finding.id);
      continue;
    }
    const scopes = context.jobs.filter(j => j.id === finding.jobId || j.files.includes(finding.path));
    if (!scopes.length) continue;
    let clean = true;
    for (const job of scopes) {
      const r = state.reviews.filter(r => r.jobId === job.id && r.scopeHash === job.scopeHash).at(-1);
      if (
        !coversReviewJob(job, r) ||
        !r.reviewedFiles?.includes(finding.path) ||
        r.findings?.includes(finding.id) ||
        !(await context.isValidLog(r)) ||
        (!['visual', 'uiux'].includes(finding.origin) && r.priorVerdicts?.[finding.id] !== 'resolved')
      ) {
        clean = false;
        break;
      }
    }
    if (clean) verified.push(finding.id);
  }
  return verified;
}

export async function discoveryBlockedReport(state, error) {
  const inventory = await inspectRepository(state.root);
  // A recorded Stop explains the same validation error and task; no saved check is made current.
  const lastStop =
    state.origin === 'gate' &&
    ['needs_review', 'blocked'].includes(state.status) &&
    !state.pendingMutation &&
    !interruptionUnresolved(state.interruption)
      ? await readOwnerRecord(state.root, 'gate').catch(() => null)
      : null;
  const journey =
    lastStop?.taskId === state.id && lastStop.journeyStop?.fingerprint === hash([error.path, error.message])
      ? lastStop.journeyStop
      : null;
  const reason = journey?.reason ?? 'Validation discovery blocked: ' + error.message;
  const gate = {
    status: journey?.status ?? 'Blocked',
    ...(journey
      ? { decision: lastStop.lastDecision, kind: lastStop.lastKind, round: lastStop.rounds, at: lastStop.lastAt }
      : {}),
    revision: inventory.revision,
    reasons: [reason, 'Current validation and review coverage are unavailable; saved evidence is historical.'],
    contextHash: hash({
      protocol: 'invalid-journey-v1',
      revision: inventory.revision,
      path: error.path,
      reason: error.message,
    }),
    scope: 'Source inventory only; invalid declared validation input prevents current quality verification.',
  };
  const visual = visualSummary({ status: 'unavailable', reason }, state.manifest);
  return {
    name: 'CHALKO',
    taskId: state.id,
    root: state.root,
    mode: state.mode,
    status: state.status === 'paused' ? 'paused' : gate.status === 'Needs review' ? 'needs_review' : 'blocked',
    gate,
    ...lifecycleReport(state),
    discoveryFailure: { code: error.code, path: error.path, reason: error.message },
    files: inventory.files.length,
    stack: inventory.stack,
    criteriaFiles: state.manifest.criteriaFiles,
    reviewContext: { policy: state.options.reviewContext ?? 'tools', completed: [], pendingContextRequests: [] },
    checks: state.manifest.checks.map(c => ({
      id: c.id,
      required: c.required !== false,
      current: false,
      evidence: state.evidence.filter(e => e.checkId === c.id).at(-1) || null,
    })),
    visualReview: visual,
    visualDiagnosis: { status: 'unavailable', mapped: 0, unmapped: [], reason },
    reviewedScopes: 0,
    totalScopes: state.reviewJobs.length,
    scopeCountSource: 'last-successful-discovery',
    findings: state.findings,
    repairs: state.repairs.length,
    metrics: taskMetrics(state, { verifiedFindingIds: [] }),
    timing: workflowTiming(state, { verified: false }),
    reviewFailures: state.reviewFailures || [],
    coverageLimits: [
      {
        jobId: 'discovery',
        limit: 'All saved scopes and command evidence remain unverified until declared input validation succeeds.',
      },
    ],
    usage: state.usage,
    pendingUsageCalls: Object.keys(state.inFlight ?? {}).length,
    agentCalls: state.calls,
    checkpoint: state.checkpoint,
    stopReason: reason,
    pendingMutation: state.pendingMutation === true,
    retryAt: state.retryAt || null,
  };
}

const ledgerOptions = (state, e) =>
  (e.role ?? (['repair', 'repair-plan', 'visual-diagnosis'].includes(e.stage) ? 'agent' : 'reviewer')) === 'reviewer'
    ? e.secondOpinion === true
      ? secondReviewerOptions(state.options)
      : reviewerOptions(state.options)
    : state.options;

export function mismatchedCalls(state) {
  return (state.callLedger ?? [])
    .filter(e => !routeMatchesCurrent(ledgerOptions(state, e), e.route))
    .slice(-20)
    .map(e => {
      const current = currentRouteFor(ledgerOptions(state, e), e.route);
      return {
        at: e.at,
        job: e.job,
        stage: e.stage,
        route: { model: e.route?.model ?? null, effort: e.route?.effort ?? null, tier: e.route?.tier ?? null },
        current: { model: current.model ?? null, effort: current.effort ?? null, tier: current.tier },
      };
    });
}

/** A stopped task's report says what is verified, what is open (path:line; a resolved finding not verified on the current revision
 * counts as open) and the exact next command (handoff.mjs). A running task has no handoff yet. */
export function withHandoff(state, report, verifiedFindingIds) {
  report.handoff = report.status === 'running' ? null : stopHandoff(state, report, { verifiedFindingIds });
  return report;
}

export async function statusReport(state) {
  await inspectSavedProcessLogs(state);
  initializeUsage(state.usage, { adapter: state.options.adapter });
  let manifest;
  try {
    manifest = await discover(state.root);
  } catch (error) {
    if (error.code !== 'invalid_product_journey') throw error;
    return discoveryBlockedReport(state, error);
  }
  const revision = manifest.revision,
    context = await evaluationContext(state, manifest);
  const gate = await checkedGate(state, revision, manifest, context),
    checks = await currentChecks(state, manifest, context);
  const verifiedFindingIds = await verifiedResolutions(state, manifest, context, checks);
  const visualResult = await visualEvidence(state, manifest, r => context.isValidLog(r)),
    visual = visualSummary(visualResult, manifest, { repairs: state.repairs.length });
  let visualDiagnosis = {
    status: 'not_needed',
    mapped: 0,
    unmapped: [],
    scope: 'Source-grounded repair candidates; final visual evidence remains required.',
  };
  if (visualResult.status === 'findings') {
    try {
      const protectedPaths = await protectedValidationFiles(manifest),
        record = await readVisualDiagnosis({ ...state, manifest }, visualResult, protectedPaths, r =>
          context.isValidLog(r),
        );
      visualDiagnosis = record
        ? {
            ...visualDiagnosis,
            status: 'completed',
            mapped: record.parsed.findings.length,
            unmapped: record.parsed.unmapped,
          }
        : { ...visualDiagnosis, status: 'pending' };
    } catch (error) {
      visualDiagnosis = { ...visualDiagnosis, status: 'unavailable', reason: error.message };
    }
  }
  let reviewedScopes = 0;
  const reviewTransports = [],
    reviewedJobs = [],
    unreviewedScopes = [];
  for (const job of context.jobs) {
    const r = state.reviews.filter(r => r.jobId === job.id && r.scopeHash === job.scopeHash).at(-1);
    if (coversReviewJob(job, r) && (await context.isValidLog(r))) {
      reviewedScopes++;
      reviewedJobs.push(r);
      reviewTransports.push({ jobId: job.id, ...(r.transport ?? { mode: 'unknown', reason: 'legacy-record' }) });
    } else
      unreviewedScopes.push({
        id: job.id,
        kind: job.kind,
        fileCount: job.files.length,
        ...(job.secondOpinion === true
          ? { secondOpinion: true, primary: job.id.slice(0, -SECOND_OPINION_SUFFIX.length) }
          : {}),
      });
  }
  const skippedTestScripts = await unrunTestScripts(
    state.root,
    manifest.checks.filter(c => c.required !== false),
  );
  let uiRuntimeLimits = [],
    uiBlockedRequests = [],
    uiRenderedViews = [],
    uiInteractionChecks = [],
    uiUnloadedImages = 0,
    uiIncompleteImages = null,
    uiBrokenImages = 0,
    hasRawIncomplete = false,
    hasRawBroken = false;
  const uiCheck = checks.find(c => c.id === 'runtime-ui') ?? checks.find(c => c.id === 'chalko:ui');
  if (uiCheck?.current) {
    const boundUi = await readBoundUiEvidence(state.root, manifest, uiCheck);
    uiRenderedViews = boundUi.renderedViews;
    uiInteractionChecks = boundUi.interactionChecks;
    try {
      const rawUi = JSON.parse(await readFile(join(state.root, '.chalko/ui/ui-check.json'), 'utf8'));
      if (Array.isArray(rawUi?.coverageLimits))
        uiRuntimeLimits = rawUi.coverageLimits.filter(x => typeof x === 'string');
      if (Array.isArray(rawUi?.blockedRequests))
        uiBlockedRequests = rawUi.blockedRequests.filter(x => typeof x === 'string');
      if (Number.isSafeInteger(rawUi?.incompleteImages) && rawUi.incompleteImages >= 0) {
        uiIncompleteImages = rawUi.incompleteImages;
        hasRawIncomplete = true;
      }
      if (Number.isSafeInteger(rawUi?.unloadedImages) && rawUi.unloadedImages >= 0) {
        uiUnloadedImages = rawUi.unloadedImages;
        hasRawIncomplete = true;
      }
      if (Number.isSafeInteger(rawUi?.brokenImages) && rawUi.brokenImages >= 0) {
        uiBrokenImages = rawUi.brokenImages;
        hasRawBroken = true;
      }
    } catch {
      /* Optional built-in ui-check.json metadata */
    }
  }
  if (!uiRuntimeLimits.length && visualResult.capture?.uiCoverageLimits?.length)
    uiRuntimeLimits = [...visualResult.capture.uiCoverageLimits];
  if (!uiBlockedRequests.length && visualResult.capture?.blockedRequests?.length)
    uiBlockedRequests = [...visualResult.capture.blockedRequests];
  if (!hasRawIncomplete) {
    if (Number.isSafeInteger(visualResult.capture?.incompleteImages) && visualResult.capture.incompleteImages >= 0)
      uiIncompleteImages = visualResult.capture.incompleteImages;
    if (Number.isSafeInteger(visualResult.capture?.unloadedImages) && visualResult.capture.unloadedImages >= 0)
      uiUnloadedImages = visualResult.capture.unloadedImages;
  }
  if (
    !hasRawBroken &&
    Number.isSafeInteger(visualResult.capture?.brokenImages) &&
    visualResult.capture.brokenImages >= 0
  )
    uiBrokenImages = visualResult.capture.brokenImages;
  const effectiveIncomplete = uiIncompleteImages ?? uiUnloadedImages;
  const partialAudit = state.options.partialAudit === true || state.auditScope === 'partial';
  const extraScopeNotes = [];
  if (partialAudit)
    extraScopeNotes.push(
      'Explicitly authorized partial audit (' +
        reviewedScopes +
        '/' +
        context.jobs.length +
        ' source/arch scopes covered; incomplete coverage cannot certify Verified).',
    );
  if (skippedTestScripts.length)
    extraScopeNotes.push(
      'Unconfigured package.json test script(s) outside gate: ' + skippedTestScripts.join(', ') + '.',
    );
  if (uiBlockedRequests.length)
    extraScopeNotes.push(
      'UI check blocked non-allowed request(s) (' +
        uiBlockedRequests.slice(0, 2).join(', ') +
        (uiBlockedRequests.length > 2 ? ', …' : '') +
        '); dependent auth/API flows remain unverified.',
    );
  if (effectiveIncomplete > 0)
    extraScopeNotes.push(
      'UI check saw ' +
        effectiveIncomplete +
        (uiIncompleteImages !== null
          ? ' incomplete <img> element(s) (still loading or lazy); media rendering coverage is incomplete.'
          : ' unloaded <img> element(s); media rendering coverage is incomplete.'),
    );
  if (extraScopeNotes.length) gate.scope = gate.scope + ' ' + extraScopeNotes.join(' ');
  let protection = { protectedFiles: [], checkTargets: [], roles: {}, ambiguous: [] };
  try {
    protection = await inspectValidationProtection(manifest);
  } catch (error) {
    protection = { protectedFiles: [], checkTargets: [], roles: {}, ambiguous: [], error: error.message };
  }
  const budgetPlan = taskBudgetPlan(state, manifest, {
    jobs: context.jobs,
    existingReviews: reviewedJobs,
    visualReviewed: ['passed', 'findings', 'incomplete'].includes(visualResult.status) && !!visualResult.record,
    visual: state.mode === 'fix' && !state.options.checksOnly && visualResult.record ? visualResult : null,
  });
  // F1: current-looking evidence whose seal is missing or wrong is named, so a re-run's cause is visible and not mistaken for coverage.
  const integrity = [];
  if (!cachedEvidenceKey(state.root))
    integrity.push({
      jobId: 'evidence-integrity',
      limit:
        'The owner evidence key is missing, unreadable or possibly exposed (extra hard link or changed key file); no saved evidence is verified until a run re-creates or rotates it.',
    });
  if (state.evidenceKeyRotation)
    integrity.push({
      jobId: 'evidence-integrity',
      limit:
        'The owner evidence key was rotated at ' +
        state.evidenceKeyRotation.at +
        ' because ' +
        state.evidenceKeyRotation.reason +
        '; evidence sealed with the earlier key was re-run.',
    });
  for (const record of [
    ...manifest.checks.map(c => state.evidence.filter(e => e.checkId === c.id).at(-1)),
    ...context.jobs.map(j => state.reviews.filter(r => r.jobId === j.id && r.scopeHash === j.scopeHash).at(-1)),
    ...(manifest.visualReview ? [state.visualReviews?.at(-1)] : []),
  ].filter(Boolean)) {
    const seal = await evidenceSeal(state, record);
    if (seal !== 'valid')
      integrity.push({
        jobId: 'evidence-integrity',
        limit: (record.checkId ? 'check ' + record.checkId : record.jobId) + ': ' + SEAL_LIMIT[seal],
      });
  }
  const coverageLimits = [
    ...integrity,
    ...(context.contract?.coverageLimits ?? []).map(limit => ({ jobId: 'contract', limit })),
    ...state.reviews
      .filter(r => context.jobs.some(j => j.id === r.jobId && r.scopeHash === j.scopeHash))
      .flatMap(r => (r.coverageLimits || []).map(limit => ({ jobId: r.jobId, limit }))),
    ...(skippedTestScripts.length
      ? [
          {
            jobId: 'checks',
            limit: 'Unconfigured test script(s) not executed by gate: ' + skippedTestScripts.join(', '),
          },
        ]
      : []),
    ...(manifest.uiDisabled === true
      ? [{ jobId: 'ui-check', limit: 'Rendered UI checks disabled by owner (ui: false in chalko.config.json)' }]
      : []),
    ...(manifest.stack.includes('Web frontend')
      ? [
          {
            jobId: 'scope-coverage',
            limit:
              'Review cache follows detected module and local web asset references. Inline scripts, base URL overrides, framework routes, and runtime template or selector relationships may need an explicit scope recheck.',
          },
        ]
      : []),
    ...(manifest.computedImportFiles?.length
      ? [
          {
            jobId: 'scope-coverage',
            limit:
              'Computed imports detected in ' +
              manifest.computedImportFiles.length +
              ' file(s). Affected review scopes are refreshed when inventory content changes.',
          },
        ]
      : []),
    ...uiRuntimeLimits.map(limit => ({ jobId: 'ui-check', limit })),
    ...(unreviewedScopes.length && ['needs_review', 'blocked', 'waiting_limit', 'paused'].includes(state.status)
      ? [
          {
            jobId: 'scope-coverage',
            limit:
              'Unreviewed scope(s) (' +
              unreviewedScopes.length +
              '/' +
              context.jobs.length +
              '): ' +
              unreviewedScopes.map(s => s.id).join(', '),
          },
        ]
      : []),
    ...(protection.error
      ? [{ jobId: 'protection', limit: 'Validation protection inspection error: ' + protection.error }]
      : []),
    ...protection.ambiguous.slice(0, 25).map(item => ({
      jobId: 'protection',
      limit:
        'Ambiguous co-located role for ' +
        item.path +
        ' (imported by ' +
        item.importedBy.join(', ') +
        '): ' +
        item.reason,
    })),
    ...(protection.ambiguous.length > 25
      ? [
          {
            jobId: 'protection',
            limit:
              protection.ambiguous.length -
              25 +
              ' additional ambiguous co-located file(s); inspect validationProtection.ambiguous.',
          },
        ]
      : []),
  ];
  processRecoveryGate(state, gate);
  if (interruptionUnresolved(state.interruption)) verifiedFindingIds.length = 0;
  const status =
    state.status === 'verified' && gate.status !== 'Verified'
      ? gate.status === 'Blocked'
        ? 'blocked'
        : 'needs_review'
      : state.status;
  const report = withHandoff(
    state,
    {
      name: 'CHALKO',
      taskId: state.id,
      root: state.root,
      mode: state.mode,
      status,
      auditScope: partialAudit ? 'partial' : 'full',
      partialAudit,
      gate,
      ...lifecycleReport(state),
      budgetPlan,
      routing: {
        ...routingPreview(state.options),
        reviewer: {
          adapter: reviewerOptions(state.options).adapter,
          separate: !!state.options.reviewAdapter,
          tiers: routingPreview(reviewerOptions(state.options)),
        },
        ...(state.options.secondReviewAdapter
          ? {
              secondReviewer: {
                adapter: state.options.secondReviewAdapter,
                quotaRole: quotaRole(state, { secondOpinion: true }, true),
                independentSession: true,
                profileRelation: secondReviewerDistinctness(state.options),
                scopes: context.jobs.filter(j => j.secondOpinion === true).map(j => j.id),
                tiers: routingPreview(secondReviewerOptions(state.options)),
              },
            }
          : {}),
        mismatchedCalls: mismatchedCalls(state),
      },
      usageByStage: state.usageByStage ?? {},
      calls: state.callLedger ?? [],
      loop: {
        phase: loopPhase(state),
        iterations: state.iterations,
        maxIterations: state.options.maxIterations,
        rounds: state.loopRounds ?? [],
        stalled: stalledFindings(state).map(f => ({ id: f.id, title: f.title })),
        strategySwitches: Object.entries(state.strategySwitches ?? {}).map(([key, s]) => ({
          key,
          strategy: 'focused-retry',
          ...s,
        })),
      },
      files: manifest.files.length,
      stack: manifest.stack,
      criteriaFiles: manifest.criteriaFiles,
      ...(context.contract ? { contract: context.contract } : {}),
      unrunTestScripts: skippedTestScripts,
      reviewContext: {
        policy: state.options.reviewContext ?? 'tools',
        completed: reviewTransports,
        pendingContextRequests: state.reviewJobs
          .filter(
            j =>
              j.nativeReviewRequired &&
              context.jobs.some(c => c.id === j.id && c.scopeHash === j.scopeHash) &&
              !reviewTransports.some(r => r.jobId === j.id),
          )
          .map(j => ({ jobId: j.id, reason: j.contextRequestReason ?? null })),
      },
      checks,
      visualReview: visual,
      visualDiagnosis,
      uiuxApplication: uiuxApplicationSummary(state, visualResult, manifest.uiuxApply, revision),
      reviewedScopes,
      totalScopes: context.jobs.length,
      scopeCoverage: {
        totalScopes: context.jobs.length,
        reviewedScopes,
        unreviewedScopes,
        secondOpinionScopes: context.jobs.filter(j => j.secondOpinion === true).length,
        unrunTestScripts: skippedTestScripts,
        visualConfigured: !!manifest.visualReview,
        visualStatus: visual.status,
        visualVerificationStage: visual.verificationStage,
        uiBlockedRequests,
        uiRenderedViews,
        uiInteractionChecks,
        uiUnloadedImages: effectiveIncomplete,
        uiIncompleteImages: effectiveIncomplete,
        uiBrokenImages,
      },
      validationProtection: {
        protectedFiles: protection.protectedFiles,
        ambiguous: protection.ambiguous,
        ...(protection.error ? { error: protection.error } : {}),
      },
      findings: state.findings,
      repairs: state.repairs.length,
      metrics: taskMetrics(state, { verifiedFindingIds }),
      timing: workflowTiming(state, { verified: gate.status === 'Verified', contextHash: gate.contextHash }),
      reviewFailures: state.reviewFailures || [],
      coverageLimits,
      usage: state.usage,
      pendingUsageCalls: Object.keys(state.inFlight ?? {}).length,
      agentCalls: state.calls,
      checkpoint: state.checkpoint,
      stopReason: state.stopReason,
      accepted: (state.accepted ?? []).map(a => a.id),
      pendingMutation: state.pendingMutation === true,
      retryAt: state.retryAt || null,
    },
    verifiedFindingIds,
  );
  if (manifest.observeRules?.length) {
    const observe = evaluateObserveRules(manifest.observeRules, {
      inventoryFiles: manifest.files,
      report: { ...report, gateRegression: state.gateRegression ?? null },
      manifest,
    });
    if (observe) report.observe = observe;
  }
  return report;
}
