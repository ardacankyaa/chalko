import { MAX_PRODUCT_JOURNEYS } from './product-journeys.mjs';
import { isolatedRegression } from './discovery.mjs';
import {
  severity,
  isSourceFinding,
  isCheckFinding,
  failureKey,
  stalledFindings,
  selectRepairBatch,
} from './repair-loop.mjs';
import {
  repairCallReserve,
  reviewBudgetPlan,
  targetedRepairJobs,
  visualCallCountForPolicy,
} from './review-planner.mjs';
import { improvementRepairEvidence } from './improvement-policy.mjs';
import { usedTokens, expectedCallTokens } from './task-budget.mjs';
import { isFlakyCheckFinding } from './harness-policy.mjs';

export const additiveJourney = p => /^checks\/added\/[a-zA-Z0-9_-]{1,80}\.journey\.json$/.test(p);
export const journeyPath = id => 'checks/added/' + id + '.journey.json';
export const JOURNEY_FORMAT_NOTE =
  '\nEvery journey file uses JSON only: {schema:1,id:filename stem,criterion:expected behavior,route?:optional app route from configured/planned UI routes,viewport?:optional [width,height] from configured UI viewports,steps:[{action:fill|type|select|press|reload|click|assertText|assertContains|assertValue|assertCount|assertVisible,target?:{selector:CSS selector} OR {role:button|textbox|combobox|checkbox|link,name:exact accessible name},value?:string for fill/type/select,key?:key name for press,expected?:string|number|boolean for assertions}]}. ' +
  'Every assertion requires expected: assertVisible requires a boolean, assertCount requires an integer from 0 to 100, and assertText/assertContains/assertValue require a string. Press takes a supported key such as Enter, Tab or Escape, with no expected. Reload takes no target or expected. ' +
  'Use type for text a user types (up to 40 characters) to exercise intermediate values. Include at least one meaningful behavioral assertion, at most 20 steps and eight journey files in total. Every action target must identify exactly one element. The runner plays the journey on a fresh local product. No script, URL, shell or external data. Never edit or delete a journey that existed at task start.';
export const defectJourneyPath = f => 'checks/added/fix-' + String(f.id).slice(0, 12) + '.journey.json';

export function journeyBudgetText(state, journeyWork, batch = []) {
  const files = state.manifest.files ?? [],
    existing = files.filter(f => /^checks\/added\/[^/]+\.journey\.json$/.test(f)).length;
  const required = journeyWork.map(f => journeyPath(f.improvementCheckId)).filter(p => !files.includes(p));
  const consumed = (state.manifest.checks ?? []).some(c => c.journeys === true),
    room = Math.max(0, MAX_PRODUCT_JOURNEYS - existing - required.length);
  const defects =
    consumed && room
      ? batch.filter(
          f =>
            !isCheckFinding(f) &&
            f.origin !== 'uiux' &&
            f.origin !== 'uiux-journey' &&
            !f.improvementId &&
            /^[a-f0-9]{12,}$/.test(String(f.id)),
        )
      : [];
  const head =
    '\nJourney files: ' + existing + ' of at most ' + MAX_PRODUCT_JOURNEYS + ' exist; more stop validation. ';
  if (!defects.length)
    return (
      head +
      (required.length
        ? 'Required journey files: ' + JSON.stringify(required) + '. Add every one of them and no other journey file.'
        : 'No journey file is required in this repair; add none.') +
      ' Render-checked improvements and defect fixes need no journey.'
    );
  // A defect journey that an earlier round of this task already added keeps its name and may be corrected (ownAddedRegressions).
  const names = defects.map(defectJourneyPath);
  return (
    head +
    (required.length
      ? 'Required journey files: ' + JSON.stringify(required) + '. Add every one of them.'
      : 'No improvement journey is required in this repair.') +
    ' For each defect in this batch that a user triggers by interacting with the rendered UI (typing, clicking, choosing) and whose result shows on screen, also add its journey that performs that interaction from the start page and asserts the visible result; the built-in UI check plays it in the running app, so a fix that does not work there stays failing. Use only these names: ' +
    JSON.stringify(names) +
    ', at most ' +
    room +
    ' new file(s) in all; in each file, id is the file name without .journey.json and criterion states the behaviour the finding expects, in one sentence. A defect that does not show in the rendered UI gets no journey. Add no other journey file. Render-checked improvements need no journey.'
  );
}

/** An interaction improvement an earlier repair applied without its journey file cannot be verified, and once the follow-up review
 * passes no new diagnosis carries it back. It returns to repair, under its own ID, to add that journey. */
export function missingJourneyWork(state) {
  return state.findings
    .filter(
      f =>
        f.origin === 'visual' &&
        f.improvementId &&
        f.status === 'pending_verification' &&
        f.revision !== state.revision &&
        f.improvementVerification?.method === 'interaction-test' &&
        typeof f.improvementCheckId === 'string' &&
        state.manifest.files.includes(f.path) &&
        !state.manifest.files.includes(journeyPath(f.improvementCheckId)),
    )
    .map(f => ({
      ...f,
      origin: 'uiux-journey',
      revision: state.revision,
      actual:
        'An earlier repair applied this improvement but did not add ' +
        journeyPath(f.improvementCheckId) +
        ', so it cannot be verified. Check the current source still meets the criterion and add that journey.',
    }));
}

/** The findings the loop chooses its next repair batch from: no visual-origin finding (those return through a visual diagnosis), no
 * accepted one, no source finding whose file is gone, plus interaction improvements still missing their journey file, less
 * stalled findings. The loop and the budget plan both use it, so a finding that cannot be repaired never asks for a repair reserve. */
export function repairableFindings(
  state,
  acceptedIds = new Set((state.accepted ?? []).map(a => a.id)),
  stalled = new Set(stalledFindings(state).map(f => f.id)),
) {
  return [
    ...state.findings.filter(
      f =>
        f.origin !== 'visual' &&
        !acceptedIds.has(f.id) &&
        !isFlakyCheckFinding(state, f) &&
        (!isSourceFinding(f) || state.manifest.files.includes(f.path)),
    ),
    ...missingJourneyWork(state),
  ].filter(f => !stalled.has(f.id));
}

/** A visual repair starts with a read-only diagnosis when the batch has no source finding (a failed command cannot ground a visual
 * repair) or the visual evidence is an authorized improvement experiment. Shared by the loop and the budget plan. */
export const visualDiagnosisFirst = (visual, batch) =>
  visual?.status === 'findings' && (batch.every(isCheckFinding) || visual.improvementExperiment === true);

export function selectFocusedRepairBatch(state, repairable, { revision } = {}) {
  const live = new Map();
  for (const [key, entry] of Object.entries(state.strategySwitches ?? {}).filter(([, s]) => s.status === 'pending')) {
    const own = repairable.filter(
      f => f.status !== 'resolved' && entry.findings.includes(f.id) && failureKey(f) === key,
    );
    if (own.length) live.set(key, own);
  }
  const focusSources = [...live.values()].flat().filter(f => !isCheckFinding(f));
  let batch = selectRepairBatch(
    focusSources.length ? [...focusSources, ...repairable.filter(isCheckFinding)] : repairable,
    { revision },
  );
  const focusKeys = [...live].filter(([, own]) => own.some(f => batch.includes(f))).map(([key]) => key);
  if (focusSources.length) {
    const batchSources = batch.filter(f => !isCheckFinding(f)),
      batchIds = new Set(batch.map(f => f.id)),
      focusKeySet = new Set(focusKeys);
    const colocated = repairable
      .filter(
        f => f.status !== 'resolved' && !isCheckFinding(f) && !batchIds.has(f.id) && focusKeySet.has(failureKey(f)),
      )
      .sort((a, b) => severity[a.severity] - severity[b.severity])
      .slice(0, Math.max(0, 12 - batchSources.length));
    if (colocated.length) batch = [...batchSources, ...colocated, ...batch.filter(isCheckFinding)];
  }
  return { batch, focusKeys, live, narrowed: focusSources.length > 0 };
}

export function taskBudgetPlan(state, manifest, { jobs, existingReviews, visualReviewed, visual = null }) {
  const acceptedIds = new Set((state.accepted ?? []).map(a => a.id)),
    planState = { ...state, manifest };
  // Like the loop, no repair (and so no repair reserve) once the repair iteration budget is spent. Pending_verification findings are
  // judged by the pending reviews first (they reopen or resolve), so only open findings and missing journey work count before them.
  const fixing =
    state.mode === 'fix' && !state.options.checksOnly && !(state.iterations >= state.options.maxIterations);
  const open = fixing
    ? state.findings.filter(f => f.status === 'open' && !acceptedIds.has(f.id) && !isFlakyCheckFinding(planState, f))
    : [];
  const repairable = fixing ? repairableFindings(planState, acceptedIds) : [];
  const pendingBatch = repairable.filter(f => f.status === 'open' || f.origin === 'uiux-journey');
  const evidence =
    fixing && visual?.record
      ? improvementRepairEvidence(
          { ...planState, improvementScope: state.improvementScope && structuredClone(state.improvementScope) },
          visual,
        )
      : null;
  const visualRepairPending = evidence?.status === 'findings',
    visualDiagnosis = visualRepairPending && visualDiagnosisFirst(evidence, pendingBatch);
  const { batch: repairBatch } = fixing
    ? selectFocusedRepairBatch(planState, pendingBatch, { revision: manifest.revision })
    : { batch: [] };
  const targeted =
    fixing && !visualDiagnosis && repairBatch.length
      ? targetedRepairJobs(manifest, jobs, repairBatch, { native: state.options?.repairStrategy === 'native' })
      : jobs;
  return reviewBudgetPlan(manifest, {
    mode: state.mode,
    reviewStrategy: state.options.reviewStrategy,
    reviewContext: state.options.reviewContext,
    maxAgentCalls: state.options.maxAgentCalls,
    callsSpent: state.calls,
    improveUX: state.options.improveUX,
    smokeCalls: state.options.smokeCalls ?? 0,
    deductSmokeFromMax: (state.options.smokeCalls ?? 0) > 0,
    maxRounds: state.options.maxIterations,
    jobs,
    existingReviews,
    visualReviewed,
    hasOpenFindings: state.findings.some(f => f.status !== 'resolved' && !acceptedIds.has(f.id)),
    hasPendingRepair: open.length > 0 || pendingBatch.length > 0,
    visualRepairPending,
    visualDiagnosis,
    repairDispatchable: pendingBatch.length > 0 || visualRepairPending,
    repairScopes: targeted.length,
  });
}

export function repairPromptBatch(batch) {
  // Failing required checks first: the work cannot be Verified while one fails, and at the end of a long batch a native
  // repair can leave the failing product check unfixed.
  const ordered = [
    ...batch.filter(f => String(f.id).startsWith('check:')),
    ...batch.filter(f => !String(f.id).startsWith('check:')),
  ];
  // Only what a repairer acts on. Ledger fields (log paths, hashes, revisions, status, job ids, source-location proofs) are left out:
  // a native session re-reads its prompt on every call, so each extra byte is paid for repeatedly. Long text is clipped; ids stay
  // exact because journey files and proposals refer to them.
  const clip = (v, n) => (typeof v === 'string' && v.length > n ? v.slice(0, n - 1) + '…' : v),
    list = (v, k, n) => (Array.isArray(v) ? v.slice(0, k).map(x => clip(x, n)) : v);
  return ordered.map(f =>
    Object.fromEntries(
      Object.entries(
        String(f.id).startsWith('check:')
          ? {
              id: f.id,
              title: f.title,
              severity: f.severity,
              expected: f.expected,
              actual: f.actual,
              detail: f.detail,
              reproduction: f.reproduction,
            }
          : {
              id: f.id,
              origin: f.origin,
              opportunityId: f.opportunityId,
              area: f.area,
              title: clip(f.title, 240),
              severity: f.severity,
              path: f.path,
              line: f.line,
              sourceAnchor: clip(f.sourceAnchor, 200),
              viewId: f.viewId,
              dimension: f.dimension,
              region: clip(f.region, 240),
              criterion: clip(f.criterion, 240),
              userImpact: clip(f.userImpact, 400),
              structuralRevision: clip(f.structuralRevision, 600),
              expected: clip(f.expected, 700),
              actual: clip(f.actual, 500),
              unresolvedEvidence: clip(f.unresolvedEvidence, 500),
              reproduction: list(f.reproduction, 4, 200),
              evidence: list(f.evidence, 3, 240),
              improvementId: f.improvementId,
              improvementCheckId: f.improvementCheckId,
              improvementVerification: f.improvementVerification,
              proposal: clip(f.proposal, 400),
            },
      ).filter(([, v]) => v !== undefined && v !== null),
    ),
  );
}

/** The instruction that goes with failing required checks in a repair batch. */
export function failingCheckNote(batch) {
  return batch.some(f => String(f.id).startsWith('check:') && f.status !== 'resolved')
    ? '\nThe first items are failing required checks. Fix them first: the work cannot be verified while one fails. Their detail names each failing part and its criterion; change the product until it meets that criterion as written, including the visible wording the criterion uses. Output that seems right while the check still fails is not a fix.'
    : '';
}

export const visualCallCount = state =>
  visualCallCountForPolicy(state.manifest.visualReview, { mode: state.mode, improveUX: state.options?.improveUX });

export function estimatedRepairReviewJobs(
  state,
  manifest = state.manifest,
  jobs = state.reviewJobs,
  batch = null,
  { stage = null } = {},
) {
  const isNative = stage === 'native' || state.options?.repairStrategy === 'native';
  if (!Array.isArray(jobs) || !jobs.length || !Array.isArray(state?.findings) || isNative) return jobs ?? [];
  if (Array.isArray(batch)) return targetedRepairJobs(manifest, jobs, batch, { native: isNative });
  const acceptedIds = new Set((state.accepted ?? []).map(a => a.id)),
    planState = { ...state, manifest };
  const stalled = new Set(stalledFindings(planState).map(f => f.id));
  const repairable = repairableFindings(planState, acceptedIds, stalled).filter(
    f => f.status === 'open' || f.origin === 'uiux-journey',
  );
  const { batch: derived } = selectFocusedRepairBatch(planState, repairable, { revision: planState.revision });
  if (!derived.length) return jobs;
  const latestVisual = planState.manifest?.visualReview ? (state.visualReviews?.at(-1) ?? null) : null;
  const evidence = latestVisual
    ? improvementRepairEvidence(
        { ...planState, improvementScope: state.improvementScope && structuredClone(state.improvementScope) },
        { status: latestVisual.visualReview?.status === 'findings' ? 'findings' : 'passed', record: latestVisual },
      )
    : null;
  if (evidence?.status === 'findings' && visualDiagnosisFirst(evidence, derived)) return jobs;
  return targetedRepairJobs(manifest, jobs, derived, { native: isNative });
}

export function repairReviewReserve(
  state,
  stage = state.options.repairStrategy === 'native' ? 'native' : 'plan',
  before = 0,
  { batch = null } = {},
) {
  const visualCalls = visualCallCount(state);
  const reserveJobs =
    before > 0
      ? state.reviewJobs
      : estimatedRepairReviewJobs(state, state.manifest, state.reviewJobs, batch, { stage });
  const scopedCount = reserveJobs.length,
    allCount = state.reviewJobs.length,
    isTargeted = scopedCount > 0 && scopedCount < allCount;
  const needed = repairCallReserve({ scopes: scopedCount, visualCalls }),
    remaining = state.options.maxAgentCalls - state.calls;
  if (remaining < needed)
    return (
      'Agent call budget reserved for final source review: repair plus ' +
      (isTargeted
        ? scopedCount + ' targeted review call(s) (of ' + allCount + ' scopes)'
        : allCount + ' review calls') +
      (visualCalls ? ' plus ' + visualCalls + ' visual review call(s)' : '') +
      ' needs ' +
      needed +
      ' remaining; available ' +
      remaining
    );
  if (!state.options.maxTokens) return null;
  const native = expectedCallTokens(state, {}, false),
    repair =
      stage === 'native' || Number.isSafeInteger(state.callCostMax?.['native-repair'])
        ? Math.max(native, expectedCallTokens(state, { kind: 'repair-plan' }, true))
        : expectedCallTokens(state, { kind: 'repair-plan' }, true);
  const review =
    reserveJobs.reduce((n, j) => n + expectedCallTokens(state, j, true), 0) +
    visualCalls * expectedCallTokens(state, { kind: 'visual' }, true);
  const left = state.options.maxTokens - usedTokens(state),
    total = before + repair + review;
  const scopeLabel = isTargeted
    ? 'targeted review of ' + scopedCount + ' of ' + allCount + ' scope(s)'
    : 'one final review of all ' + allCount + ' scope(s)';
  return total > left
    ? 'Token budget reserved for final review: ' +
        (before ? 'the diagnosis (about ' + before + ' tokens), ' : '') +
        'a repair (about ' +
        repair +
        ' tokens) and the review that verifies it (about ' +
        review +
        ') need about ' +
        total +
        '; ' +
        Math.max(0, left) +
        ' remain (reserve = ' +
        (before ? 'diagnosis + ' : '') +
        'repair + ' +
        scopeLabel +
        (visualCalls ? ' + ' + visualCalls + ' visual review call(s)' : '') +
        ', each at its expected per-call tokens)'
    : null;
}

/** checks/added tests and journeys this task's own repairs added: absent from the task-start baseline. A repair may edit them (an agent must be able to repair a
 * failing test it wrote) but not remove them. Tests present at the
 * start stay protected; without a baseline (legacy or Stop-gate tasks) nothing is released. */
export const ownAddedRegressions = (state, files) => {
  const base = state.protectedBaseline;
  if (!base?.files || typeof base.files !== 'object') return [];
  // A baseline saved before addedTests existed knows only the guarded files (the only difference: a start with more than 64 added tests).
  const atStart = new Set(Array.isArray(base.addedTests) ? base.addedTests : []);
  return files
    .filter(f => (isolatedRegression(f) || additiveJourney(f)) && !Object.hasOwn(base.files, f) && !atStart.has(f))
    .sort();
};
