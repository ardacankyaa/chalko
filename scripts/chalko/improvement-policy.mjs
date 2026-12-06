import { createHash } from 'node:crypto';
import { MAX_PRODUCT_JOURNEYS } from './product-journeys.mjs';
const key = o =>
  createHash('sha256')
    .update(JSON.stringify([o.area, o.title]))
    .digest('hex');
/** Proposed improvements remain hypotheses, separate from contract defects.
 * The explicit task policy authorizes bounded source-grounded experiments only. */
export function eligibleImprovements(review) {
  // Under explicit UX repair opt-in, priority orders work; it must not silently
  // defer locally testable low items into repeated later review cycles.
  return (review?.opportunities ?? []).filter(
    o =>
      o.taste !== true &&
      ['high', 'medium', 'low'].includes(o.priority) &&
      ['render-check', 'interaction-test'].includes(o.verification?.method),
  );
}
const needsJourney = o => o.verification?.method === 'interaction-test';
/** Adds proposals to the authorized scope; one that needs a journey file only while the journey limit leaves room. Scopes recorded
 * before the limit was tracked have no capacity field and admit every proposal, as before. */
function admit(scope, list) {
  for (const o of list) {
    const k = key(o);
    if (scope.keys.includes(k)) continue;
    if (needsJourney(o) && Object.hasOwn(scope, 'journeyCapacity')) {
      if (scope.journeys >= scope.journeyCapacity) continue;
      scope.journeys++;
    }
    scope.keys.push(k);
  }
}
const scopePolicy = state =>
  createHash('sha256')
    .update(JSON.stringify(state.manifest?.visualReview ?? null))
    .digest('hex');
/** The repair loop's phase . Without authorized UX improvements every round only repairs. With them:
 * build until the first review sets the authorized scope; polish while the one extra round of new proposals is unused and a round
 * would remain after it (proposals built in the last round can cause defects no round is left to fix); then
 * stabilize, where only defects and already authorized work are repaired. */
export function loopPhase(state) {
  if (state.mode !== 'fix' || state.options?.improveUX !== true) return 'repair';
  const scope = state.improvementScope,
    iterations = state.iterations ?? 0;
  if (!scope || iterations === 0) return 'build';
  return scope.extendedRevision === undefined && iterations < (state.options?.maxIterations ?? Infinity) - 1
    ? 'polish'
    : 'stabilize';
}
/** The first fix-mode visual review sets which improvements are authorized. The first review of a later source revision adds its
 * proposals once (one polish round), since a repair creates UI earlier reviews never saw, and only while a round remains after it to
 * fix defects the new UI introduces. Every further proposal is kept for a person instead of starting a repair, and later rounds fix
 * defects and finish authorized work. An authorized proposal
 * stays authorized until achieved. Without a recorded scope every eligible opportunity counts. */
export function improvementScope(state, review, { record = false } = {}) {
  const eligible = eligibleImprovements(review),
    policy = scopePolicy(state);
  let scope = state.improvementScope?.policy === policy ? state.improvementScope : null;
  if (!scope) {
    if (!record) return { authorized: eligible, later: [] };
    // Each interaction improvement needs its own journey file, and checks/added holds at most MAX_PRODUCT_JOURNEYS
    // (too many authorized interaction improvements would stop validation). Only as many as leave room are authorized.
    const existing = (state.manifest?.files ?? []).filter(f => /^checks\/added\/[^/]+\.journey\.json$/.test(f)).length;
    scope = state.improvementScope = {
      policy,
      keys: [],
      later: [],
      revision: state.revision ?? null,
      journeyCapacity: Math.max(0, MAX_PRODUCT_JOURNEYS - existing),
      journeys: 0,
    };
    admit(scope, eligible);
  }
  const current = state.revision ?? null;
  if (record && loopPhase(state) === 'polish' && Object.hasOwn(scope, 'revision') && current !== scope.revision) {
    admit(scope, eligible);
    scope.extendedRevision = current;
  }
  const keys = new Set(scope.keys),
    later = eligible.filter(o => !keys.has(key(o)));
  if (record)
    scope.later = later.map(o => ({
      id: o.id,
      imageId: o.imageId,
      area: o.area,
      priority: o.priority,
      title: o.title,
      proposal: o.proposal,
    }));
  return { authorized: eligible.filter(o => keys.has(key(o))), later };
}
export function improvementRepairEvidence(state, visual) {
  if (
    state.mode !== 'fix' ||
    state.options.improveUX !== true ||
    !['passed', 'findings'].includes(visual.status) ||
    !visual.record
  )
    return visual;
  const opportunities = improvementScope(state, visual.review, { record: true }).authorized.filter(
    o => o.verification.method === 'render-check' || state.manifest.checks.some(c => c.journeys === true),
  );
  if (!opportunities.length) return visual;
  const improvements = opportunities.map(o => ({
    imageId: o.imageId,
    dimension: o.area === 'visual-design' ? 'layout' : 'interaction-affordance',
    severity: o.priority,
    title: o.title,
    expected: o.verification.criterion,
    actual: o.observation,
    reproduction: ['Inspect declared view ' + o.imageId, o.observation],
    improvementId: o.id,
    improvementKey: key(o),
    improvementCheckId:
      'ux-' +
      createHash('sha256')
        .update(JSON.stringify([o.area, o.title, o.verification.criterion]))
        .digest('hex')
        .slice(0, 24),
    proposal: o.proposal,
    verification: o.verification,
    hypothesis: o.userImpact,
    tradeoff: o.tradeoff,
  }));
  return {
    ...visual,
    status: 'findings',
    improvementExperiment: true,
    review: { ...visual.review, findings: [...(visual.review.findings ?? []), ...improvements] },
  };
}
export function improvementStillProposed(finding, review) {
  return eligibleImprovements(review).some(o => key(o) === finding.improvementKey);
}
