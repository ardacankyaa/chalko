import { createHash } from 'node:crypto';
import { parseCriterionCheck } from './visual-apply.mjs';
const text = (value, max = 4000) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
export const UIUX_AREAS = Object.freeze([
  'task-clarity',
  'information-architecture',
  'navigation',
  'feedback',
  'consistency',
  'efficiency',
  'accessibility',
  'visual-design',
]);
const methods = ['render-check', 'interaction-test', 'user-study'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Static observations and testable hypotheses; never attest measured usability or applied improvements. */
export function parseVisualOpportunities(data, receipts, { required = false } = {}) {
  const byId = new Map(receipts.map(r => [r.id, r])),
    reviews = new Map(),
    supplied = data.improvementReviews !== undefined || data.opportunities !== undefined;
  if (supplied) {
    if (
      !Array.isArray(data.improvementReviews) ||
      data.improvementReviews.length > receipts.length ||
      !Array.isArray(data.opportunities) ||
      data.opportunities.length > 30
    )
      throw Error('Invalid improvement review coverage or opportunities array');
    for (const r of data.improvementReviews) {
      if (!r || !byId.has(r.imageId) || !['reviewed', 'unreviewed'].includes(r.status) || !text(r.observation))
        throw Error('Invalid improvement image review');
      if (reviews.has(r.imageId)) throw Error('Duplicate improvement review coverage');
      reviews.set(r.imageId, { imageId: r.imageId, status: r.status, observation: r.observation });
    }
  }
  const unreviewedImages = receipts.filter(r => reviews.get(r.id)?.status !== 'reviewed').map(r => r.id);
  const opportunities = [],
    seen = new Set();
  for (const o of data.opportunities ?? []) {
    if (
      !o ||
      !byId.has(o.imageId) ||
      reviews.get(o.imageId)?.status !== 'reviewed' ||
      !UIUX_AREAS.includes(o.area) ||
      !['low', 'medium', 'high'].includes(o.priority) ||
      !text(o.title, 300) ||
      !text(o.observation) ||
      !text(o.userImpact) ||
      !text(o.proposal) ||
      !text(o.tradeoff, 2000) ||
      !o.verification ||
      !methods.includes(o.verification.method) ||
      !text(o.verification.criterion, 2000)
    )
      throw Error('Invalid or unanchored improvement opportunity or verification');
    const id =
      'uiux:' +
      digest([
        o.imageId,
        o.area,
        o.title,
        o.observation,
        o.proposal,
        o.verification.method,
        o.verification.criterion,
      ]).slice(0, 24);
    if (seen.has(id)) throw Error('Duplicate improvement opportunity');
    seen.add(id);
    if (o.taste !== undefined && typeof o.taste !== 'boolean') throw Error('Invalid opportunity taste flag');
    // Optional fields stay absent when not supplied, so older saved reports reparse identically.
    const check = o.verification.check === undefined ? {} : { check: parseCriterionCheck(o.verification.check) };
    opportunities.push({
      id,
      imageId: o.imageId,
      imageHash: byId.get(o.imageId).sha256,
      area: o.area,
      priority: o.priority,
      title: o.title,
      observation: o.observation,
      userImpact: o.userImpact,
      proposal: o.proposal,
      verification: { method: o.verification.method, criterion: o.verification.criterion, ...check },
      tradeoff: o.tradeoff,
      ...(o.taste === true ? { taste: true } : {}),
      status: 'proposed',
      evidenceMethod: 'static-model-observation',
      verifiedBenefit: false,
    });
  }
  const normalized =
    required || supplied
      ? receipts.map(
          r =>
            reviews.get(r.id) ?? {
              imageId: r.id,
              status: 'unreviewed',
              observation: 'No structured improvement-review evidence supplied.',
            },
        )
      : [];
  return {
    improvementReview: {
      status: !required && !supplied ? 'not_requested' : unreviewedImages.length ? 'incomplete' : 'complete',
      reviews: normalized,
      unreviewedImages,
      liveInteraction: 'unreviewed',
      userStudy: 'unreviewed',
    },
    opportunities,
  };
}
