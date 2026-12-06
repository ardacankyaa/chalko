import { performance } from 'node:perf_hooks';
import { FINAL_GRADE_POLICY, FINAL_GRADE_POLICY_V2, finalGradeRegistration } from './final-grade.mjs';
import { PRODUCT_ID } from './product-fixture.mjs';
import { writeFile, readFile, lstat } from 'node:fs/promises';
import { saveState } from '../../scripts/runner.mjs';
import { join } from 'node:path';
import { fingerprint } from '../../scripts/chalko/repository.mjs';
import { accumulateUsage, initializeUsage } from '../../scripts/chalko/usage.mjs';
import { digest, fixtureFor } from './fixture.mjs';
import { evaluateArm, evaluationProtocol } from './score.mjs';
import { tokenComponents } from './token-components.mjs';
import { inspectTaskPrompts } from './prompt-parity.mjs';
export const MODEL_PROFILES = {
  sonnet: { adapter: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' },
  astra: {
    adapter: 'codex',
    model: 'gpt-6-astra',
    effort: 'medium',
    documentation: 'https://developers.openai.com/api/docs/models/gpt-6-astra',
    verifiedOn: '2026-10-21',
  },
  opus: {
    adapter: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    documentation: 'https://platform.claude.com/docs/en/models/overview',
    verifiedOn: '2026-10-21',
  },
  'astra-6.2': { adapter: 'codex', model: 'gpt-6.2-astra', effort: 'medium', verifiedOn: '2026-11-20', advisory: true },
  'sol-6.2': { adapter: 'codex', model: 'gpt-6.2-sol', effort: 'medium', verifiedOn: '2026-11-20', advisory: true },
  fable: { adapter: 'claude', model: 'claude-fable-5-2', effort: 'medium', verifiedOn: '2026-11-20', advisory: true },
  haiku: { adapter: 'claude', model: 'claude-haiku-5-5', effort: 'medium', verifiedOn: '2026-11-20', advisory: true },
};
const LIMITS = { maxAgentCalls: 8, maxMinutes: 5, maxTokens: 200000, timeoutMs: 300000, concurrency: 1 };
const PERMISSIONS =
  'repository-read-write; no external systems, secrets, deployment, dependency install or quality-criteria changes';
async function protocolFor(
  pair,
  profile,
  rawLimits,
  requireTaskPromptEvidence = false,
  requireIndependentFinalGrade = false,
  finalGradePolicy = FINAL_GRADE_POLICY,
  finalGradeVisualReview,
) {
  if (
    typeof requireIndependentFinalGrade !== 'boolean' ||
    (requireIndependentFinalGrade && pair.fixtureId !== PRODUCT_ID)
  )
    throw Error('Independent final grading requires the product fixture');
  if (
    !profile ||
    !['codex', 'claude'].includes(profile.adapter) ||
    typeof profile.model !== 'string' ||
    !/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(profile.model) ||
    !['low', 'medium', 'high', 'xhigh', 'max'].includes(profile.effort)
  )
    throw Error('An explicit valid adapter/model/effort profile is required');
  const limits = { ...LIMITS, ...rawLimits };
  for (const [key, max] of [
    ['maxAgentCalls', 200],
    ['maxMinutes', 240],
    ['maxTokens', 10000000],
    ['timeoutMs', 3600000],
    ['concurrency', 3],
  ])
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > max)
      throw Error('Invalid benchmark budget: ' + key);
  if (Object.keys(limits).some(key => !Object.hasOwn(LIMITS, key))) throw Error('Unknown benchmark budget');

  if (
    ![FINAL_GRADE_POLICY, FINAL_GRADE_POLICY_V2].includes(finalGradePolicy) ||
    (!requireIndependentFinalGrade && finalGradePolicy !== FINAL_GRADE_POLICY)
  )
    throw Error('Invalid independent final grading policy');
  const originalVisualReview = JSON.parse(
    fixtureFor(pair.fixtureId).sources['chalko.config.json'] ?? '{}',
  ).visualReview;
  const selectedVisualReview =
    finalGradePolicy === FINAL_GRADE_POLICY_V2 ? finalGradeVisualReview : originalVisualReview;
  if (finalGradePolicy === FINAL_GRADE_POLICY_V2 && selectedVisualReview?.criteria !== originalVisualReview?.criteria)
    throw Error('Original final grading criteria must remain unchanged');
  const finalGradeBinding =
    requireIndependentFinalGrade && finalGradePolicy === FINAL_GRADE_POLICY_V2
      ? await finalGradeRegistration({
          policy: finalGradePolicy,
          task: pair.task,
          visualReview: selectedVisualReview,
          profile,
        })
      : null;
  return {
    requireTaskPromptEvidence,
    ...(requireIndependentFinalGrade
      ? {
          requireIndependentFinalGrade: true,
          finalGradePolicy,
          finalGradeCriteriaHash: digest(selectedVisualReview),
          ...(finalGradeBinding ? { finalGradeBinding, finalGradeVisualReview: selectedVisualReview } : {}),
        }
      : {}),
    fixtureId: pair.fixtureId,
    taskHash: pair.taskHash,
    initialRevision: pair.initialRevision,
    profile: { adapter: profile.adapter, model: profile.model, effort: profile.effort },
    limits,
    permissions: PERMISSIONS,
    claudePerCallBudgetUsd: 1,
  };
}
function usageFor(result, adapter) {
  const usage = { inputTokens: 0, outputTokens: 0, unknownCalls: 0 };
  initializeUsage(usage, { adapter });
  if (Array.isArray(result?.providerResults)) {
    const invoked = result.providerResults.filter(r => r.providerInvoked !== false);
    for (const r of invoked) accumulateUsage(usage, r, { adapter, sessionId: r.sessionId });
    const actual = result.agentCalls ?? invoked.length;
    if (!Number.isSafeInteger(actual) || actual < invoked.length) usage.unknownCalls++;
    else usage.unknownCalls += actual - invoked.length;
  } else if (result?.usage) {
    try {
      const u = structuredClone(result.usage);
      if (
        !u ||
        typeof u !== 'object' ||
        !['inputTokens', 'outputTokens', 'unknownCalls'].every(k => Object.hasOwn(u, k))
      )
        throw Error('Incomplete aggregate usage');
      const legacyCache = u.accountingVersion === undefined && u.inputTokens > 0;
      initializeUsage(u, { adapter });
      // Legacy totals can establish processed input, not missing cache history.
      if (legacyCache) u.cacheTelemetryMissingCalls = Math.max(1, u.cacheTelemetryMissingCalls ?? 0);
      Object.assign(usage, u);
    } catch {
      usage.unknownCalls++;
    }
  } else usage.unknownCalls++;
  const complete = usage.unknownCalls === 0 && Number.isSafeInteger(usage.totalBudgetTokens);
  return {
    complete,
    processedTokens: complete ? usage.totalBudgetTokens : null,
    knownProcessedTokens: usage.totalBudgetTokens,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    cacheWriteInputTokens: usage.cacheWriteInputTokens,
    unknownCalls: usage.unknownCalls,
    tokenComponents: tokenComponents(usage),
    scope: 'Provider-reported processed tokens; cache subsets are not added twice. No invoice cost estimate.',
  };
}
/** No built-in model execution. The caller supplies a native baseline executor
 * or real CHALKO executor. Both receive the same task, profile and total budgets.
 * The independent oracle is withheld until execution ends; it is not feedback.
 */
export async function prepareMatchedContext(
  pair,
  name,
  {
    profile,
    limits,
    requireTaskPromptEvidence = false,
    verifyInitial = true,
    requireIndependentFinalGrade = false,
    finalGradePolicy = FINAL_GRADE_POLICY,
    finalGradeVisualReview,
  } = {},
) {
  if (!['baseline', 'harness'].includes(name) || !pair.arms?.[name])
    throw Error('A benchmark arm and explicit executor are required');
  const arm = pair.arms[name];
  if ((arm.fixtureId ?? 'cross-module-commerce-v1') !== pair.fixtureId)
    throw Error('Arm fixture differs from the matched protocol');
  if (typeof requireTaskPromptEvidence !== 'boolean' || typeof verifyInitial !== 'boolean')
    throw Error('Invalid task prompt evidence policy');
  const protocol = await protocolFor(
      pair,
      profile,
      limits,
      requireTaskPromptEvidence,
      requireIndependentFinalGrade,
      finalGradePolicy,
      finalGradeVisualReview,
    ),
    evaluator = await evaluationProtocol(pair.fixtureId);
  if (!pair.evaluationProtocolHash || pair.evaluationProtocolHash !== evaluator)
    throw Error('Pre-registered evaluator version is missing or changed');
  protocol.evaluationProtocolHash = evaluator;
  if (digest(pair.task) !== pair.taskHash || (verifyInitial && (await fingerprint(arm.root)) !== pair.initialRevision))
    throw Error('Task or initial repository changed before the matched run');
  const sameModel = { model: profile.model, effort: profile.effort };
  const context = {
    ...(protocol.finalGradeBinding
      ? {
          finalGradePolicy: protocol.finalGradePolicy,
          finalGradeBinding: protocol.finalGradeBinding,
          finalGradeVisualReview: protocol.finalGradeVisualReview,
        }
      : {}),
    arm: name,
    root: arm.root,
    task: pair.task,
    profile: protocol.profile,
    limits: protocol.limits,
    permissions: protocol.permissions,
    agentOptions: {
      ...(pair.fixtureId === PRODUCT_ID ? { registeredProductChecks: true } : {}),
      adapter: profile.adapter,
      root: arm.root,
      model: profile.model,
      effort: profile.effort,
      readOnly: false,
      timeoutMs: protocol.limits.timeoutMs,
      ...(profile.adapter === 'claude' ? { maxBudgetUsd: protocol.claudePerCallBudgetUsd } : {}),
    },
    harnessOptions: {
      adapter: profile.adapter,
      trustChecks: true,
      maxBudgetUsd: protocol.claudePerCallBudgetUsd,
      ...protocol.limits,
      models: { fast: { ...sameModel }, standard: { ...sameModel }, deep: { ...sameModel } },
    },
  };
  return { context, protocol, evaluator };
}
async function immutableEvidence(path, raw) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (await readFile(path, 'utf8')) !== raw)
      throw Error('Existing benchmark evidence changed');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    await writeFile(path, raw, { flag: 'wx', mode: 0o600 });
  }
}
/** Terminal execution and independent final scoring are separate phases.
 * A scoring retry may recheck code; it never invokes a coding agent. */
export async function finalizeMatchedArmResult(
  pair,
  name,
  {
    profile,
    limits,
    requireTaskPromptEvidence = false,
    result,
    error = null,
    startedAt,
    executionFinishedAt,
    executionElapsedMs,
    timingAccounting = null,
    executionSnapshotHash = null,
    requireIndependentFinalGrade = false,
    finalGradePolicy = FINAL_GRADE_POLICY,
    finalGradeVisualReview,
  } = {},
) {
  const { protocol, evaluator } = await prepareMatchedContext(pair, name, {
      profile,
      limits,
      requireTaskPromptEvidence,
      verifyInitial: false,
      requireIndependentFinalGrade,
      finalGradePolicy,
      finalGradeVisualReview,
    }),
    arm = pair.arms[name];
  if (
    ['waiting_human', 'waiting_limit', 'paused', 'interrupted', 'pending', 'running'].includes(
      result?.reportedStatus ?? result?.status,
    )
  )
    throw Error('Nonterminal execution cannot be finalized');
  if (
    !Number.isFinite(Date.parse(startedAt)) ||
    !Number.isFinite(Date.parse(executionFinishedAt)) ||
    Date.parse(executionFinishedAt) < Date.parse(startedAt) ||
    !Number.isSafeInteger(executionElapsedMs) ||
    executionElapsedMs < 0
  )
    throw Error('Invalid execution timing');
  const promptInspection = inspectTaskPrompts(pair.task, result?.submittedPrompts),
    taskPromptEvidence = promptInspection.evidence;
  if (promptInspection.capture) {
    const nameFile = name + '-submitted-prompts.json',
      raw = JSON.stringify({ taskHash: pair.taskHash, prompts: promptInspection.capture }, null, 2) + '\n';
    await immutableEvidence(join(pair.directory, nameFile), raw);
    taskPromptEvidence.log = nameFile;
    taskPromptEvidence.logHash = digest(raw);
  }
  const quality = await evaluateArm(arm),
    finishedAt = new Date().toISOString();
  quality.evaluatorMatched = quality.oracle.protocolHash === evaluator && quality.oracle.protocolStable;
  if (!quality.evaluatorMatched) quality.qualityPassed = false;
  const finalRevision = await fingerprint(arm.root);
  const independentFinalGrade = result?.independentFinalGrade ?? null;
  const finalGradePassed =
    independentFinalGrade?.policy === protocol.finalGradePolicy &&
    independentFinalGrade?.criteriaHash === protocol.finalGradeCriteriaHash &&
    independentFinalGrade?.sourceRevision === finalRevision &&
    independentFinalGrade?.passed === true &&
    independentFinalGrade?.usageComplete === true &&
    (!protocol.finalGradeBinding || independentFinalGrade?.bindingHash === digest(protocol.finalGradeBinding));
  if (requireIndependentFinalGrade && !finalGradePassed) quality.qualityPassed = false;
  const report = {
    schema: 1,
    independentFinalGrade,
    executionSnapshotHash,
    finalRevision,
    auxiliaryModelTokens:
      Number.isSafeInteger(result?.auxiliaryModelTokens) && result.auxiliaryModelTokens >= 0
        ? result.auxiliaryModelTokens
        : null,
    pairId: pair.id,
    arm: name,
    fixtureId: pair.fixtureId,
    taskHash: pair.taskHash,
    initialRevision: pair.initialRevision,
    protocol,
    protocolHash: digest(protocol),
    startedAt,
    finishedAt,
    executionFinishedAt,
    timingAccounting,
    executionElapsedMs,
    evaluationElapsedMs: quality.elapsedMs,
    elapsedMs: Math.max(executionElapsedMs + quality.elapsedMs, Date.parse(finishedAt) - Date.parse(startedAt)),
    reportedStatus: result?.reportedStatus ?? result?.status ?? null,
    reportedGate: result?.gate ?? null,
    taskPromptEvidence,
    executionPolicy: result?.executionPolicy ?? null,
    executionError: error,
    agentCalls: result?.agentCalls ?? (Array.isArray(result?.providerResults) ? result.providerResults.length : null),
    usage: usageFor(result, profile.adapter),
    quality,
    effectiveModelAttestation: result?.effectiveModelAttestation ?? null,
    limits:
      'Identical declared total budgets; the supplied executor must enforce them. In-flight calls may overshoot token thresholds. Native inner-turn caps and tool parity must be recorded separately.',
  };
  await saveArmReport(pair, report);
  return report;
}

export async function runMatchedArm(pair, name, options = {}) {
  if (typeof options.execute !== 'function') throw Error('A benchmark arm and explicit executor are required');
  const { context } = await prepareMatchedContext(pair, name, options);
  const startedAt = new Date().toISOString(),
    started = performance.now();
  let result,
    error = null;
  try {
    result = await options.execute(context);
  } catch (cause) {
    error = String(cause?.message || cause).slice(0, 500);
  }
  return finalizeMatchedArmResult(pair, name, {
    ...options,
    result,
    error,
    startedAt,
    executionFinishedAt: new Date().toISOString(),
    executionElapsedMs: Math.round(performance.now() - started),
  });
}
export async function saveArmReport(pair, report) {
  if (report.pairId !== pair.id || !['baseline', 'harness'].includes(report.arm))
    throw Error('Arm report does not belong to this pair');
  await saveState(join(pair.directory, report.arm + '-result.json'), report);
  return report;
}
export function compareMatchedPair(pair, baseline, harness) {
  if (
    baseline.pairId !== pair.id ||
    harness.pairId !== pair.id ||
    baseline.arm !== 'baseline' ||
    harness.arm !== 'harness' ||
    baseline.protocolHash !== harness.protocolHash ||
    [baseline, harness].some(
      r =>
        digest(r.protocol) !== r.protocolHash ||
        r.fixtureId !== pair.fixtureId ||
        r.protocol.fixtureId !== pair.fixtureId ||
        r.taskHash !== pair.taskHash ||
        r.initialRevision !== pair.initialRevision,
    )
  )
    throw Error('Cannot compare unmatched task, model, effort, permissions or declared budgets');
  if ([baseline, harness].some(r => ![undefined, 'native-one-shot'].includes(r.protocol.baselineMode)))
    throw Error('Unsupported baseline mode');
  if (
    pair.evaluationProtocolHash &&
    [baseline, harness].some(
      r =>
        r.protocol.evaluationProtocolHash !== pair.evaluationProtocolHash ||
        r.quality.oracle.protocolHash !== pair.evaluationProtocolHash ||
        !r.quality.oracle.protocolStable ||
        !r.quality.evaluatorMatched,
    )
  )
    throw Error('Cannot compare unmatched evaluator versions');
  const bothQualityPassed = baseline.quality.qualityPassed && harness.quality.qualityPassed;
  const finalGradesPassed =
    !baseline.protocol.requireIndependentFinalGrade ||
    [baseline, harness].every(
      r =>
        r.independentFinalGrade?.passed === true &&
        r.independentFinalGrade?.policy === r.protocol.finalGradePolicy &&
        r.independentFinalGrade?.criteriaHash === r.protocol.finalGradeCriteriaHash &&
        r.independentFinalGrade?.sourceRevision === r.finalRevision &&
        (!r.protocol.finalGradeBinding ||
          r.independentFinalGrade?.bindingHash === digest(r.protocol.finalGradeBinding)),
    );
  const finalGradesKnown =
    !baseline.protocol.requireIndependentFinalGrade ||
    [baseline, harness].every(
      r =>
        r.independentFinalGrade?.usageComplete === true &&
        r.independentFinalGrade?.usage?.accountingStatus === 'complete',
    );
  const workflowCompleted = {
    baseline: baseline.reportedStatus === 'completed',
    harness: harness.reportedGate?.status === 'Verified',
  };
  const promptRequired = baseline.protocol.requireTaskPromptEvidence === true;
  const promptVerified = [baseline, harness].every(
    r =>
      r.taskPromptEvidence?.verified === true &&
      r.taskPromptEvidence.userTaskHash === pair.taskHash &&
      r.taskPromptEvidence.userTaskBytes === Buffer.byteLength(pair.task) &&
      r.taskPromptEvidence.submissions.length > 0,
  );
  const samePromptEvidence = {
    required: promptRequired,
    verified: promptVerified,
    taskHash: pair.taskHash,
    scope:
      'Exact user-task bytes at the adapter-input boundary; harness internal instructions may differ and remain counted.',
  };
  const withinRegisteredBudget =
    !baseline.protocol.requireIndependentFinalGrade ||
    [baseline, harness].every(r => {
      const aux = r.auxiliaryModelTokens,
        active = r.independentFinalGrade?.activeMs;
      return (
        Number.isSafeInteger(aux) &&
        aux >= 0 &&
        r.usage.complete &&
        r.usage.processedTokens + aux <= r.protocol.limits.maxTokens &&
        Number.isSafeInteger(r.agentCalls) &&
        r.agentCalls <= r.protocol.limits.maxAgentCalls &&
        Number.isFinite(active) &&
        active >= 0 &&
        active + r.quality.elapsedMs <= r.protocol.limits.maxMinutes * 60000
      );
    });
  const eligible =
    bothQualityPassed &&
    finalGradesPassed &&
    withinRegisteredBudget &&
    workflowCompleted.baseline &&
    workflowCompleted.harness &&
    (!promptRequired || promptVerified);
  const known = baseline.usage.complete && harness.usage.complete && finalGradesKnown;
  const bTokens = baseline.usage.processedTokens,
    hTokens = harness.usage.processedTokens;
  const elapsedTimingEligible = [baseline, harness].every(r => r.timingAccounting?.unobservedIntervals !== true);
  const eligibilityReasons = [
    ...(!withinRegisteredBudget ? ['Registered total budget not verified'] : []),
    ...(!finalGradesPassed ? ['Independent final grading incomplete'] : []),
    ...(!bothQualityPassed ? ['Quality scope did not pass in both arms'] : []),
    ...(!workflowCompleted.baseline || !workflowCompleted.harness ? ['Both workflows did not complete'] : []),
    ...(promptRequired && !promptVerified ? ['Matched task dispatch evidence incomplete'] : []),
    ...(!known ? ['Incomplete provider or reviewer accounting'] : []),
  ];
  return {
    schema: 1,
    pairId: pair.id,
    fixtureId: pair.fixtureId,
    samePromptEvidence,
    requestedProfile: baseline.protocol.profile,
    workflowCompleted,
    withinRegisteredBudget,
    accountingComplete: known,
    eligibleCompletedPair: eligible && known,
    eligibilityReasons,
    qualityOutcome: bothQualityPassed
      ? 'both_pass'
      : baseline.quality.qualityPassed
        ? 'baseline_only'
        : harness.quality.qualityPassed
          ? 'harness_only'
          : 'neither_pass',
    baseline: {
      qualityPassed: baseline.quality.qualityPassed,
      resolvedDefects: baseline.quality.resolvedDefects,
      regressions: baseline.quality.regressionFailures.length,
      processedTokens: bTokens,
      elapsedMs: baseline.elapsedMs,
    },
    harness: {
      qualityPassed: harness.quality.qualityPassed,
      resolvedDefects: harness.quality.resolvedDefects,
      regressions: harness.quality.regressionFailures.length,
      processedTokens: hTokens,
      elapsedMs: harness.elapsedMs,
    },
    tokenWinner: eligible && known ? (bTokens < hTokens ? 'baseline' : hTokens < bTokens ? 'harness' : 'tie') : null,
    processedTokenReduction: eligible && known && bTokens > 0 ? 1 - hTokens / bTokens : null,
    elapsedTimingEvidence: {
      eligible: elapsedTimingEligible,
      reason: elapsedTimingEligible ? null : 'Unobserved timing interval',
    },
    elapsedReduction:
      eligible && elapsedTimingEligible && baseline.elapsedMs > 0 ? 1 - harness.elapsedMs / baseline.elapsedMs : null,
    limits:
      'Savings require independent quality and completed workflows, including a Verified CHALKO gate. One matched fixture is not a population result. Failed arms may be cheaper; their raw totals remain visible. The baseline is the native one-shot calibration. Human interventions and human time are not measured. No statistical, invoice-cost or general productivity claim.',
  };
}
