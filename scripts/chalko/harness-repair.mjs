import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fingerprint } from '../../src/project/repository.mjs';
import { hash } from './evidence.mjs';
import { parseRepairPlan } from './repair-plan.mjs';
import { readScopeContext, formatScopeContext, readReviewCriteria, formatReviewCriteria } from './context.mjs';
import { MAX_REQUIRED_CHECK_RUNS, MAX_CHECKS } from './required-check-server.mjs';
import { ISOLATED_REGRESSION_LIMITS } from '../../src/project/test-runs.mjs';
import { sameScope, SECOND_OPINION_SUFFIX, SMALL_REPO_MAX_FILES, SMALL_REPO_MAX_BYTES } from './review-planner.mjs';
import { event } from './task-events.mjs';
import { isSourceFinding } from './repair-loop.mjs';
import { budget } from './task-budget.mjs';
import { privateDirectory } from './state-directory.mjs';
import { userStopped, processRecoveryStopped } from './harness-policy.mjs';
import {
  JOURNEY_FORMAT_NOTE,
  journeyBudgetText,
  repairPromptBatch,
  failingCheckNote,
  repairReviewReserve,
} from './harness-repair-prompt.mjs';
import { saveTask, log, repairIntent } from './harness-checkpoint.mjs';

/** The required checks a Claude native repair may run itself (required-check-server.mjs): the trusted, unblocked required checks, as
 * CHALKO runs them. Written under .chalko/; null when the adapter or trust does not allow it. */
export async function writeRepairCheckList(state) {
  if (state.options.adapter !== 'claude' || !state.options.trustChecks) return null;
  const runnable = state.manifest.checks.filter(c => c.required !== false && !c.blockedReason),
    checks = runnable.slice(0, MAX_CHECKS).map(c => ({
      id: c.id,
      command: [...c.command],
      cwd: c.cwd || state.root,
      timeoutMs: Math.min(state.options.timeoutMs, 180000),
    }));
  if (!checks.length) return null;
  const omitted = runnable.slice(MAX_CHECKS).map(c => c.id);
  const folder = join(state.root, '.chalko');
  await privateDirectory(folder);
  const file = join(folder, 'repair-checks.json');
  await writeFile(file, JSON.stringify({ schema: 1, checks, ...(omitted.length ? { omitted } : {}) }), { mode: 0o600 });
  return file;
}
/** A native repair has file tools, and every turn of its session re-reads the whole prompt, so inlining a whole repository makes
 * cache reads dominate its budget and can starve the final review. It gets the files its findings point at inline (the tool-less
 * proposal still gets the whole small
 * repository); it reads anything else with its tools. Falls back to the given context when no finding names a file. */
export async function nativeRepairContext(state, context, paths) {
  if (!paths.length) return context;
  const keep = new Set(paths),
    files = context.files.filter(f => keep.has(f.path));
  return files.length ? { ...context, files, omitted: context.omitted.filter(o => keep.has(o.path ?? o)) } : context;
}
export async function requestRepair(
  state,
  batch,
  protectedBefore,
  instructions,
  invokeAgent,
  deadline,
  applyEdits,
  retryNote = '',
  now = Date.now,
  ownTests = [],
  { evidenceRound = false, invoke, timeoutRetry } = {},
) {
  const paths = [...new Set(batch.filter(f => !f.id.startsWith('check:')).map(f => f.path))];
  // Keep small-repository helpers and executable contracts visible to a tool-less
  // planner. The exact serialized context is still capped by readScopeContext;
  // these supporting files never join the allowed write list.
  const small =
    state.manifest.files.length <= SMALL_REPO_MAX_FILES &&
    state.manifest.files.every(f => Number.isSafeInteger(state.manifest.fileSizes?.[f])) &&
    state.manifest.files.reduce((n, f) => n + state.manifest.fileSizes[f], 0) <= SMALL_REPO_MAX_BYTES;
  const contextFiles = small ? [...paths, ...state.manifest.files.filter(f => !paths.includes(f))] : paths;
  const criteria = await readReviewCriteria(state),
    criteriaText = formatReviewCriteria(criteria, { reportCoverage: false });
  const context = await readScopeContext(state, {
    files: contextFiles.filter(p => !criteria.files.some(f => f.path === p)),
  });
  const journeyWork = batch.filter(f => f.improvementVerification?.method === 'interaction-test');
  const consumesJourneys = state.manifest.checks.some(c => c.journeys === true);
  const journeyInstructions =
    journeyWork.length || consumesJourneys
      ? (evidenceRound
          ? '\nUse only the journey paths listed for this evidence round.'
          : journeyBudgetText(state, journeyWork, batch) +
            '\nFor each interaction improvement, add its separate checks/added/<improvementCheckId>.journey.json.') +
        JOURNEY_FORMAT_NOTE
      : '';
  const eligible =
    journeyWork.length === 0 &&
    criteria.omitted.length === 0 &&
    context.omitted.length === 0 &&
    paths.length > 0 &&
    paths.every(p => context.files.some(f => f.path === p)) &&
    paths.every(p => !Object.hasOwn(protectedBefore, p));
  if (state.options.repairStrategy === 'proposal' && !eligible)
    return {
      stage: 'proposal',
      result: {
        status: 'blocked',
        providerInvoked: false,
        reason: criteria.omitted.length
          ? 'Required criteria are missing from the bounded proposal context'
          : 'Repair exceeds bounded proposal scope',
      },
    };
  if (state.options.repairStrategy !== 'native' && eligible) {
    const scopeHash = hash({ revision: state.revision, findings: batch.map(f => f.id), paths, protectedBefore });
    const prior = state.repairPlanJob,
      modelsHash = hash(state.options.models ?? {});
    const policyAdapter = ['opencode', 'antigravity'].includes(state.options.adapter),
      priorOpenCodePolicyMatches =
        (prior?.adapter === state.options.adapter && prior.modelsHash === modelsHash) ||
        (prior?.adapter === undefined &&
          prior?.quotaRoute?.adapter === state.options.adapter &&
          prior.quotaRoute.modelsHash === modelsHash);
    const reusable = prior?.scopeHash === scopeHash && (!policyAdapter || priorOpenCodePolicyMatches);
    const job = reusable
      ? prior
      : {
          id: 'repair-plan-' + state.iterations,
          kind: 'repair-plan',
          purpose: 'edit-proposal',
          files: paths,
          scopeHash,
          ...(policyAdapter ? { adapter: state.options.adapter, modelsHash } : {}),
        };
    if (policyAdapter && job.modelsHash === undefined) {
      job.adapter = state.options.adapter;
      job.modelsHash = modelsHash;
    }
    state.repairPlanJob = job;
    state.active = job;
    state.pendingMutation = false;
    await saveTask(state);
    const planPrompt =
      instructions +
      criteriaText +
      '\nProduce a read-only edit proposal for these ' +
      (batch.every(f => f.origin === 'uiux')
        ? 'opt-in UI/UX improvement candidates; apply only each stated proposal and change nothing else: '
        : 'demonstrated findings: ') +
      JSON.stringify(repairPromptBatch(batch)) +
      failingCheckNote(batch) +
      retryNote +
      '\nAllowed edit paths: ' +
      JSON.stringify(paths) +
      '\nReturn complete replacement contents and exact supplied expectedHash. Preserve tests, instructions, public contracts and acceptance criteria. The host applies edits and runs all final checks separately.' +
      formatScopeContext(context);
    let result = await invoke(state, job, planPrompt, invokeAgent, true, deadline, undefined, undefined, now);
    // A timed-out plan stopped the run although the defect it was planning to fix was known. A plan whose usage is known is
    // asked once more with a longer limit when the repair and its final review still fit the budget; the source is unchanged (read-only).
    if (!repairReviewReserve(state) && timeoutRetry(state, job, result, deadline, now))
      result = await invoke(state, job, planPrompt, invokeAgent, true, deadline, undefined, undefined, now);
    if (processRecoveryStopped(state)) return { stage: 'proposal', result };
    if (userStopped(state)) return { stage: 'proposal', result: { ...result, status: 'cancelled' } };
    if (result.status !== 'completed') return { stage: 'proposal', result };
    if ((await fingerprint(state.root)) !== state.revision)
      throw Error('Source changed during read-only repair planning');
    const scope = {
        root: state.root,
        manifest: state.manifest,
        allowedPaths: paths,
        protectedPaths: Object.keys(protectedBefore),
      },
      plan = parseRepairPlan(result.text, scope);
    if (!plan.needsNative) {
      const application = await applyEdits(scope, plan, {
        beforeWrite: async () => {
          if (userStopped(state)) throw Error('User stopped before repair application');
          repairIntent(state, 'proposal', batch);
          state.active = { kind: 'repair', id: 'apply-plan-' + state.iterations };
          state.pendingMutation = true;
          state.repairApplication = { status: 'applying', revision: state.revision, written: [] };
          await saveTask(state);
        },
        shouldStop: () => userStopped(state),
        onWrite: async receipt => {
          state.repairApplication.written.push(receipt);
          await saveTask(state);
        },
      });
      if (state.repairApplication) state.repairApplication.status = 'applied_unverified';
      const { log: applicationLog, logHash: applicationLogHash } = await log(state, 'applied-plan', application);
      state.repairPlanJob = null;
      return { stage: 'proposal', result, application, applicationLog, applicationLogHash };
    }
    if (state.options.repairStrategy === 'proposal')
      return {
        stage: 'proposal',
        result: {
          ...result,
          status: 'blocked',
          reason: 'Native repair requested but disabled by proposal-only policy',
        },
      };
    event(state, 'native-repair-requested', { reason: plan.reason, findings: batch.map(f => f.id) });
  }
  const reserve = repairReviewReserve(state, 'native', 0, { batch });
  if (reserve) return { stage: 'budget', result: { status: 'blocked', providerInvoked: false, reason: reserve } };
  const stop = budget(state, deadline, 0, state, now);
  if (stop) return { stage: 'native', result: { status: 'blocked', providerInvoked: false, reason: stop } };
  if (userStopped(state))
    return {
      stage: 'native',
      result: { status: 'cancelled', providerInvoked: false, reason: 'User stopped before native repair' },
    };
  const requiredChecksFile = await writeRepairCheckList(state);
  repairIntent(state, 'native', batch);
  state.active = {
    kind: 'repair',
    id: 'repair-' + state.iterations,
    files: paths,
    protectedPaths: Object.keys(protectedBefore),
    ...(requiredChecksFile ? { requiredChecksFile } : {}),
  };
  state.pendingMutation = true;
  state.repairApplication = null;
  await saveTask(state);
  const result = await invoke(
    state,
    state.active,
    instructions +
      criteriaText +
      journeyInstructions +
      '\nCHALKO authorized bounded repair. ' +
      (batch.every(f => f.origin === 'uiux')
        ? 'Apply only these opt-in UI/UX improvement proposals: '
        : 'Fix only these findings: ') +
      JSON.stringify(repairPromptBatch(batch)) +
      failingCheckNote(batch) +
      retryNote +
      (requiredChecksFile
        ? "\nRun the project's required checks with the run_required_checks tool after your edits. It runs them exactly as CHALKO will and shows each failing part with its criterion and expected result. Keep fixing until they pass, or report the blocker; it allows " +
          MAX_REQUIRED_CHECK_RUNS +
          ' runs. Every turn of this session re-reads the whole prompt and counts against the task budget: make independent edits in the same turn and avoid turns that only re-read what is already supplied.'
        : '') +
      '\nProtected paths (read-only): ' +
      JSON.stringify(Object.keys(protectedBefore)) +
      (ownTests.length
        ? '\nRegression tests this task added in earlier rounds (editable: fix them so they test the defect correctly and can pass; never delete them or weaken what they assert): ' +
          JSON.stringify(ownTests)
        : '') +
      '\nThe harness automatically discovers isolated checks/added/*.test.mjs regression tests. For each behavior defect you fix, add a focused regression test there that fails on the old behavior and passes on your fix, unless a required check already covers that case; never register them by modifying package.json, existing test scripts or configuration. Existing protected files must remain byte-identical, even for additive changes; add any missing regression cases in a new checks/added/<name>.test.mjs file rather than editing existing protected test files. If a fix requires one of these paths, report the blocker rather than editing it. ' +
      ISOLATED_REGRESSION_LIMITS +
      '\nPreserve tests, validation scripts, instructions and acceptance criteria. Do not deploy, access secrets, delete data, install dependencies or send external data. No unrelated edits. The harness runs all validation after your edits; do not claim completion from your own output.' +
      '\nThe files the findings point at are supplied below; read any other repository file with your file tools when you need it.' +
      formatScopeContext(await nativeRepairContext(state, context, paths)),
    invokeAgent,
    false,
    deadline,
    undefined,
    undefined,
    now,
  );
  return { stage: 'native', result };
}
export function markStaleFindings(state, priorJobs = [], { priorManifest = null, repairedBatch = [] } = {}) {
  const changed = state.reviewJobs.filter(j => !priorJobs.some(p => p.id === j.id && sameScope(p.scopeHash, j)));
  const batchIds = new Set(repairedBatch.map(f => f.id));
  const batchSourceFiles = new Set(
    repairedBatch
      .filter(isSourceFinding)
      .map(f => f.path)
      .filter(Boolean),
  );
  const overlapJobIds = state.reviewJobs.filter(j => j.files?.some(p => batchSourceFiles.has(p))).map(j => j.id);
  const reviewFindingJobIds = (state.reviews ?? [])
    .filter(r => r.findings?.some(id => batchIds.has(id)))
    .map(r => r.jobId);
  const batchJobIds = new Set([
    ...repairedBatch
      .filter(isSourceFinding)
      .flatMap(f => [f.jobId, f.sourceTransition?.jobId])
      .filter(Boolean),
    ...overlapJobIds,
    ...reviewFindingJobIds,
  ]);
  const pairedBatchJobs = new Set(batchJobIds);
  for (const id of batchJobIds) {
    if (id.endsWith(SECOND_OPINION_SUFFIX)) pairedBatchJobs.add(id.slice(0, -SECOND_OPINION_SUFFIX.length));
    else pairedBatchJobs.add(id + SECOND_OPINION_SUFFIX);
  }
  // The architecture pass's core files sit in source scopes too; its change re-verifies only the findings it reported.
  const affectedJobIds = new Set([...changed.map(j => j.id), ...pairedBatchJobs]);
  const changedFiles = new Set(changed.filter(j => j.kind !== 'architecture').flatMap(j => j.files));
  if (priorManifest) {
    const beforeH = priorManifest.fileReviewHashes ?? priorManifest.fileHashes ?? {},
      afterH = state.manifest?.fileReviewHashes ?? state.manifest?.fileHashes ?? {};
    for (const path of new Set([...Object.keys(beforeH), ...Object.keys(afterH)])) {
      if (beforeH[path] !== afterH[path]) changedFiles.add(path);
    }
  }
  for (const f of state.findings.filter(f => f.status !== 'resolved')) {
    if (
      !isSourceFinding(f) ||
      batchIds.has(f.id) ||
      affectedJobIds.has(f.jobId) ||
      affectedJobIds.has(f.sourceTransition?.jobId) ||
      changedFiles.has(f.path)
    )
      f.status = 'pending_verification';
  }
  return { affectedJobIds, changedFiles };
}
export function prunePostRepairReviews(state, affectedJobIds = new Set()) {
  const pendingSource = state.findings.filter(f => isSourceFinding(f) && f.status === 'pending_verification');
  const pendingSourceIds = new Set(pendingSource.map(f => f.id));
  return (state.reviews ?? []).filter(r => {
    if (affectedJobIds.has(r.jobId) || r.findings?.some(id => pendingSourceIds.has(id))) return false;
    const job = state.reviewJobs.find(j => j.id === r.jobId && sameScope(r.scopeHash, j));
    return Boolean(
      job &&
      !pendingSource.some(
        f => f.jobId === r.jobId || f.sourceTransition?.jobId === r.jobId || job.files?.includes(f.path),
      ),
    );
  });
}
