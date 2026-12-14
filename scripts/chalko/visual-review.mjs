import { createHash } from 'node:crypto';
import { MAX_VISUAL_INPUTS } from './vision-input.mjs';
import { runAgent } from './agents.mjs';
import { parseVisualOpportunities } from './visual-opportunities.mjs';
export const VISUAL_REVIEW_PROTOCOL = 'visual-review-v2';
export const MAX_STRUCTURAL_FINDINGS = 2;
export const VISUAL_DIMENSIONS = Object.freeze([
  'layout',
  'hierarchy',
  'typography',
  'readability',
  'interaction-affordance',
]);
const text = (value, max = 4000) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const list = (values, max = 40) => Array.isArray(values) && values.length <= max && values.every(v => text(v));
/** Coverage validation, not an independent assertion that model judgment is correct. */
export function parseVisualReview(
  raw,
  receipts,
  { polish = false, requireImprovementReview = false, structuralContract = false } = {},
) {
  if (polish) {
    requireImprovementReview = true;
    structuralContract = true;
  }
  if (
    !Array.isArray(receipts) ||
    receipts.length < 1 ||
    receipts.length > MAX_VISUAL_INPUTS ||
    receipts.some(
      i =>
        !i ||
        !text(i.id, 80) ||
        !/^[a-zA-Z0-9_-]+$/.test(i.id) ||
        typeof i.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(i.sha256) ||
        !Number.isSafeInteger(i.width) ||
        i.width < 1 ||
        !Number.isSafeInteger(i.height) ||
        i.height < 1,
    )
  )
    throw Error('Missing visual input receipts');
  const ids = new Set(receipts.map(i => i.id));
  if (ids.size !== receipts.length) throw Error('Duplicate visual input receipts');
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 262144) throw Error('Invalid visual review size');
  const data = JSON.parse(
    raw
      .trim()
      .replace(/^\x60{3}(?:json)?\s*/, '')
      .replace(/\s*\x60{3}$/, ''),
  );
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    !Array.isArray(data.reviewedImages) ||
    data.reviewedImages.length !== ids.size ||
    new Set(data.reviewedImages).size !== ids.size ||
    data.reviewedImages.some(i => !ids.has(i)) ||
    !text(data.summary, 8000) ||
    !list(data.limits) ||
    !Array.isArray(data.findings) ||
    data.findings.length > 100 ||
    !Array.isArray(data.assessments) ||
    data.assessments.length !== ids.size * VISUAL_DIMENSIONS.length
  )
    throw Error('Incomplete visual review coverage');
  const coverage = new Map(),
    assessments = [];
  for (const item of data.assessments) {
    if (
      !item ||
      !ids.has(item.imageId) ||
      !VISUAL_DIMENSIONS.includes(item.dimension) ||
      !['pass', 'finding', 'unreviewed'].includes(item.status) ||
      !text(item.observation)
    )
      throw Error('Invalid visual assessment');
    const key = item.imageId + '|' + item.dimension;
    if (coverage.has(key)) throw Error('Duplicate visual assessment');
    coverage.set(key, item.status);
    assessments.push({
      imageId: item.imageId,
      dimension: item.dimension,
      status: item.status,
      observation: item.observation,
    });
  }
  // A reported defect outranks a "pass" or "unreviewed" mark on the same image and dimension: the assessment becomes a finding.
  // Rejecting the whole review instead would leave the gate Blocked; this reading can only make the result stricter.
  for (const f of data.findings) {
    const key = f && f.imageId + '|' + f.dimension,
      status = coverage.get(key);
    if (status !== 'pass' && status !== 'unreviewed') continue;
    coverage.set(key, 'finding');
    const a = assessments.find(x => x.imageId + '|' + x.dimension === key);
    a.observation =
      '[Marked ' + a.status + ' while reporting a finding for this dimension; counted as a finding.] ' + a.observation;
    a.status = 'finding';
  }
  const validated = data.findings.map(f => {
    if (
      !f ||
      !ids.has(f.imageId) ||
      !VISUAL_DIMENSIONS.includes(f.dimension) ||
      !['low', 'medium', 'high', 'critical'].includes(f.severity) ||
      !text(f.title, 300) ||
      !text(f.expected) ||
      !text(f.actual) ||
      !list(f.reproduction, 20) ||
      !f.reproduction.length ||
      coverage.get(f.imageId + '|' + f.dimension) !== 'finding'
    )
      throw Error('Contradictory or invalid visual finding');
    if (
      structuralContract &&
      (!text(f.region, 500) ||
        !text(f.criterion, 500) ||
        !text(f.userImpact, 1500) ||
        !text(f.structuralRevision, 2000))
    )
      throw Error('Structural visual finding lacks required evidence fields');
    return {
      imageId: f.imageId,
      dimension: f.dimension,
      severity: f.severity,
      title: f.title,
      expected: f.expected,
      actual: f.actual,
      reproduction: [...f.reproduction],
      ...(text(f.region, 500) ? { region: f.region } : {}),
      ...(text(f.criterion, 500) ? { criterion: f.criterion } : {}),
      ...(text(f.userImpact, 1500) ? { userImpact: f.userImpact } : {}),
      ...(text(f.structuralRevision, 2000) ? { structuralRevision: f.structuralRevision } : {}),
    };
  });
  // The structural contract asks for at most MAX_STRUCTURAL_FINDINGS. A reviewer that reports more used to void the whole review, so
  // even its most severe findings never reached the agent (2026-12-05 slop deck A/B, pairs p1 and p3). Keep the most severe ones (stable
  // order within a severity) and record the rest as overflowFindings: still in the report, not sent as repair work.
  const rank = { critical: 4, high: 3, medium: 2, low: 1 };
  const ordered = structuralContract
    ? validated.map((f, i) => ({ f, i })).sort((x, y) => rank[y.f.severity] - rank[x.f.severity] || x.i - y.i)
    : validated.map((f, i) => ({ f, i }));
  const keep = new Set(ordered.slice(0, structuralContract ? MAX_STRUCTURAL_FINDINGS : ordered.length).map(x => x.i));
  const findings = validated.filter((_, i) => keep.has(i)),
    overflowFindings = validated.filter((_, i) => !keep.has(i));
  // One demonstrated defect may affect several visual dimensions. Keep every
  // negative observation without demanding duplicate issue records or inferring causality.
  for (const a of assessments)
    if (a.status === 'finding' && !validated.some(f => f.imageId === a.imageId))
      throw Error('Visual finding assessment lacks evidence');
  const sharedFindingAssessments = assessments
    .filter(a => a.status === 'finding' && !validated.some(f => f.imageId === a.imageId && f.dimension === a.dimension))
    .map(a => ({ imageId: a.imageId, dimension: a.dimension, observation: a.observation }));
  const improvements = parseVisualOpportunities(data, receipts, { required: requireImprovementReview, polish });
  const unreviewed = assessments
    .filter(a => a.status === 'unreviewed')
    .map(a => ({ imageId: a.imageId, dimension: a.dimension }));
  return {
    protocol: VISUAL_REVIEW_PROTOCOL,
    status:
      unreviewed.length || (requireImprovementReview && improvements.improvementReview.status !== 'complete')
        ? 'incomplete'
        : findings.length
          ? 'findings'
          : 'passed',
    ...improvements,
    assessments,
    findings,
    ...(overflowFindings.length ? { overflowFindings } : {}),
    unreviewed,
    sharedFindingAssessments,
    reviewedImages: [...data.reviewedImages],
    summary: data.summary,
    limits: [...data.limits],
    imageReceipts: receipts.map(i => ({
      id: i.id,
      sha256: i.sha256,
      width: i.width,
      height: i.height,
      bytes: i.bytes,
    })),
    reportHash: createHash('sha256').update(raw).digest('hex'),
    scope:
      'Model judgment of the attached static images across five declared visual dimensions, plus separately declared static UI/UX improvement inspection when requested. Opportunities are proposed hypotheses, not applied changes or verified benefits. No live interaction, backend, source-code review or overall Verified claim.',
  };
}
/** One review of every view from the parsed reviews of its provider-call groups (each covering distinct views, in declared order).
 * Coverage and findings are unions; the result is incomplete when any group is, has findings when any group does, and the improvement
 * review is complete only when every group's is. Deterministic, so the gate can rebuild it from the logged groups. */
export function mergeVisualReviews(parts) {
  if (!Array.isArray(parts) || parts.length < 1) throw Error('No visual review groups');
  if (parts.length === 1) return parts[0];
  const all = key => parts.flatMap(p => p[key] ?? []);
  const reviews = parts.map(p => p.improvementReview ?? { status: 'not_requested', reviews: [], unreviewedImages: [] });
  const improvementStatus = reviews.every(r => r.status === 'not_requested')
    ? 'not_requested'
    : reviews.every(r => r.status === 'complete')
      ? 'complete'
      : 'incomplete';
  const status = parts.some(p => p.status === 'incomplete')
    ? 'incomplete'
    : parts.some(p => p.status === 'findings')
      ? 'findings'
      : 'passed';
  return {
    protocol: VISUAL_REVIEW_PROTOCOL,
    status,
    improvementReview: {
      status: improvementStatus,
      reviews: reviews.flatMap(r => r.reviews ?? []),
      unreviewedImages: reviews.flatMap(r => r.unreviewedImages ?? []),
      liveInteraction: 'unreviewed',
      userStudy: 'unreviewed',
    },
    opportunities: all('opportunities'),
    assessments: all('assessments'),
    findings: all('findings'),
    ...(all('overflowFindings').length ? { overflowFindings: all('overflowFindings') } : {}),
    unreviewed: all('unreviewed'),
    sharedFindingAssessments: all('sharedFindingAssessments'),
    reviewedImages: all('reviewedImages'),
    summary: parts
      .map((p, i) => 'Group ' + (i + 1) + ' (' + p.reviewedImages.join(', ') + '): ' + p.summary)
      .join('\n'),
    limits: [...new Set(all('limits'))],
    imageReceipts: all('imageReceipts'),
    reportHash: createHash('sha256')
      .update(parts.map(p => p.reportHash).join('\n'))
      .digest('hex'),
    groups: parts.length,
    scope: parts[0].scope,
  };
}
/** Two independent reviews of the same views as one; a second independent review can catch issues the first misses. A finding counts when both reviewers report a flaw on that view and dimension, when it is above low
 * severity, or when its view has a measured layout signal (supportedViews). A low finding from only one reviewer without such support
 * becomes a proposal (demotion keeps unsupported low findings available without automatically adding repair work); the orchestrator can turn
 * it back into a finding. Proposals are kept once, and coverage needs both reviewers. */
export function combineVisualOpinions(a, b, { supportedViews = [], demote: demoteUnsupported = true } = {}) {
  const ids = v => JSON.stringify([...v].sort());
  if (!a || !b || ids(a.reviewedImages) !== ids(b.reviewedImages))
    throw Error('Second visual review covers different views');
  const norm = s =>
      String(s ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase(),
    fkey = f => [f.imageId, f.dimension, norm(f.title)].join('|'),
    okey = o => [o.area, norm(o.title)].join('|');
  const flagged = (r, f) =>
    r.findings.some(g => g.imageId === f.imageId && g.dimension === f.dimension) ||
    r.assessments.some(x => x.imageId === f.imageId && x.dimension === f.dimension && x.status === 'finding');
  const all = [
    ...a.findings.map(f => ({ f, other: b })),
    ...b.findings.filter(f => !a.findings.some(g => fkey(g) === fkey(f))).map(f => ({ f, other: a })),
  ];
  const demote = ({ f, other }) =>
    demoteUnsupported && f.severity === 'low' && !flagged(other, f) && !supportedViews.includes(f.imageId);
  const findings = all.filter(x => !demote(x)).map(x => x.f),
    demoted = all.filter(demote).map(x => x.f);
  const assessments = a.assessments.map(x => {
    const y = b.assessments.find(y => y.imageId === x.imageId && y.dimension === x.dimension);
    const pick =
      y && y.status !== 'pass' && x.status !== 'finding' ? (y.status === 'finding' || x.status === 'pass' ? y : x) : x;
    return pick.status === 'finding' &&
      demoted.some(f => f.imageId === x.imageId && f.dimension === x.dimension) &&
      !findings.some(f => f.imageId === x.imageId && f.dimension === x.dimension)
      ? {
          ...pick,
          status: 'pass',
          observation:
            '[One reviewer reported a low issue here; it is a proposal for the orchestrator.] ' + pick.observation,
        }
      : pick;
  });
  const proposals = demoted.map(f => ({
    id: 'demoted:' + createHash('sha256').update(fkey(f)).digest('hex').slice(0, 24),
    imageId: f.imageId,
    area:
      f.dimension === 'layout'
        ? 'visual-design'
        : f.dimension === 'interaction-affordance'
          ? 'efficiency'
          : 'readability',
    priority: 'low',
    title: f.title,
    observation: f.actual,
    proposal: f.expected,
    userImpact: 'Reported as a low defect by one of two reviewers; no measured layout signal on this view.',
    verification: { method: 'render-check', criterion: f.expected },
    tradeoff: 'None stated.',
  }));
  const known = [
    ...(a.opportunities ?? []),
    ...(b.opportunities ?? []).filter(o => !(a.opportunities ?? []).some(p => okey(p) === okey(o))),
  ];
  const opportunities = [...known, ...proposals.filter(o => !known.some(p => okey(p) === okey(o)))];
  const ra = a.improvementReview ?? { status: 'not_requested', reviews: [], unreviewedImages: [] },
    rb = b.improvementReview ?? { status: 'not_requested', reviews: [], unreviewedImages: [] };
  const improvementStatus =
    ra.status === 'not_requested' && rb.status === 'not_requested'
      ? 'not_requested'
      : ra.status === 'complete' && rb.status === 'complete'
        ? 'complete'
        : 'incomplete';
  const unreviewed = assessments
    .filter(x => x.status === 'unreviewed')
    .map(x => ({ imageId: x.imageId, dimension: x.dimension }));
  const status =
    a.status === 'incomplete' || b.status === 'incomplete' || unreviewed.length
      ? 'incomplete'
      : findings.length
        ? 'findings'
        : 'passed';
  return {
    ...a,
    status,
    improvementReview: {
      ...ra,
      status: improvementStatus,
      reviews: [...(ra.reviews ?? []), ...(rb.reviews ?? [])],
      unreviewedImages: [...new Set([...(ra.unreviewedImages ?? []), ...(rb.unreviewedImages ?? [])])],
    },
    opportunities,
    assessments,
    findings,
    unreviewed,
    sharedFindingAssessments: assessments
      .filter(
        x => x.status === 'finding' && !findings.some(f => f.imageId === x.imageId && f.dimension === x.dimension),
      )
      .map(x => ({ imageId: x.imageId, dimension: x.dimension, observation: x.observation })),
    summary: 'Reviewer 1: ' + a.summary + '\nReviewer 2: ' + b.summary,
    limits: [...new Set([...(a.limits ?? []), ...(b.limits ?? [])])],
    reportHash: createHash('sha256')
      .update(a.reportHash + '\n' + b.reportHash)
      .digest('hex'),
    reviewers: 2,
    demoted: demoted.length,
  };
}
/** Promote proposals the orchestrator identifies as defects: a proposal it reports as a finding becomes a defect of the combined
 * review. The reviewers' proposals and coverage are preserved as they are, so the orchestrator can only add findings. */
export function adoptOrchestratorFindings(review, orchestrator) {
  if (!review || !orchestrator) throw Error('Orchestrator decision missing');
  const norm = s =>
      String(s ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase(),
    fkey = f => [f.imageId, f.dimension, norm(f.title)].join('|');
  const views = new Set(review.reviewedImages),
    added = orchestrator.findings.filter(f => views.has(f.imageId) && !review.findings.some(g => fkey(g) === fkey(f)));
  const findings = [...review.findings, ...added];
  const assessments = review.assessments.map(x =>
    added.some(f => f.imageId === x.imageId && f.dimension === x.dimension) && x.status !== 'finding'
      ? {
          ...x,
          status: 'finding',
          observation: '[Orchestrator: a reviewer proposal is a visible flaw.] ' + x.observation,
        }
      : x,
  );
  const status = review.status === 'incomplete' ? 'incomplete' : findings.length ? 'findings' : 'passed';
  return {
    ...review,
    status,
    findings,
    assessments,
    sharedFindingAssessments: assessments
      .filter(
        x => x.status === 'finding' && !findings.some(f => f.imageId === x.imageId && f.dimension === x.dimension),
      )
      .map(x => ({ imageId: x.imageId, dimension: x.dimension, observation: x.observation })),
    orchestrator: { findings: added.length },
    reportHash: createHash('sha256')
      .update(review.reportHash + '\norchestrator\n' + orchestrator.reportHash)
      .digest('hex'),
  };
}
/** A visual finding's identity: view, dimension and the exact screenshot. A changed screen gives a new id, so an acceptance re-opens. */
export const visualFindingId = (imageId, dimension, sha256) =>
  'view:' + imageId + ':' + dimension + ':' + String(sha256 ?? 'unknown').slice(0, 16);
const lower = s =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const phrase = s =>
  new RegExp('(?<![\\p{L}\\p{N}])' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}\\p{N}])', 'u');
const fixed = v => (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100));
// Model claims the built-in UI check measures. The title decides the claim; whatever else the title says must not name a property
// the check does not measure (size, spacing, icons, a container's own overflow...), otherwise the finding is left alone.
const CLAIMS = [
  {
    id: 'contrast',
    claim: /\bcontrast\b/i,
    other:
      /\b(?:small|tiny|size|font|weight|thin|spacing|cramped|crowded|truncat\w*|clipped|cut off|wrap\w*|align\w*|hierarch\w*|icons?|images?|logos?|illustrations?|placeholders?|graphics?|charts?|borders?|outlines?|focus\w*|hover\w*|gradients?|photos?)\b/i,
    check(f, m, texts) {
      // Element match is required: the finding must name a text the check sampled, and no text on the view may be below AA or unmeasured.
      if (m['contrast.belowAA'] !== 0 || m['contrast.skipped'] !== 0 || !(m['contrast.sampled'] > 0)) return null;
      const said = f.title + ' ' + f.actual,
        hay = lower(said),
        quotes = [...said.matchAll(/["“”«»„]([^"“”«»„]{3,80})["“”«»„]/g)].map(q => lower(q[1]));
      const hits = texts.filter(
        t =>
          /\p{L}.*\p{L}/su.test(t.text) &&
          (phrase(lower(t.text)).test(hay) || quotes.some(q => lower(t.text).includes(q))),
      );
      if (!hits.length) return null;
      const asked = Math.max(
        0,
        ...[...String(f.expected).matchAll(/(\d+(?:\.\d+)?)\s*:\s*1(?![\d.])/g)].map(x => +x[1]),
      );
      if (hits.some(t => t.ratio < Math.max(t.need, asked))) return null;
      return (
        'chalko:ui measured ' +
        hits
          .slice(0, 3)
          .map(
            t =>
              '"' +
              t.text +
              '" ' +
              fixed(t.ratio) +
              ':1' +
              (t.disabled ? ' (disabled control)' : '') +
              ' (AA needs ' +
              t.need +
              ':1)',
          )
          .join(', ') +
        (hits.length > 3 ? ' and ' + (hits.length - 3) + ' more matching text(s)' : '') +
        (asked ? '; the finding asks for ' + asked + ':1' : '') +
        '; no text on this view measured below AA (' +
        m['contrast.sampled'] +
        ' sampled, 0 skipped).'
      );
    },
  },
  {
    id: 'overflow',
    claim:
      /horizontal(?:ly)?[ -]?(?:scroll\w*|overflow\w*)|(?:scroll|overflow)\w* horizontal(?:ly)?|overflows? (?:the )?(?:viewport|screen|page|window)|(?:page|screen) scrolls sideways/i,
    other: /\b(?:cards?|containers?|tables?|rows?|columns?|text|labels?|chips?|carousels?|lists?|images?|buttons?)\b/i,
    check: (f, m) =>
      m['overflow.horizontal'] === 0
        ? 'chalko:ui measured overflow.horizontal = 0 px (document level; inner scrollers are not measured).'
        : null,
  },
  {
    id: 'overlap',
    claim: /\boverlap\w*/i,
    other: /\b(?:text|labels?|images?|icons?|titles?|headings?|cards?|badges?|content|disabled)\b/i,
    check: (f, m) =>
      /\b(?:buttons?|controls?|links?|tabs?|inputs?|fields?|chips?|toggles?)\b/i.test(f.title) &&
      m['overlap.area'] === 0 &&
      m['overlap.pinned'] === 0 &&
      m['overlap.controls'] > 0
        ? 'chalko:ui measured overlap.area = 0 and overlap.pinned = 0 px2 across ' +
          m['overlap.controls'] +
          ' visible controls (bounding boxes).'
        : null,
  },
  {
    id: 'target',
    claim:
      /(?:tap|touch|click|hit)[ -]?(?:targets?|areas?|zones?)|target sizes?|too small to (?:tap|click|press|hit|touch)/i,
    other: /\b(?:links?|disabled|text|font|icons? only)\b/i,
    check: (f, m) =>
      m['targets.below44'] === 0 && m['targets.checked'] > 0
        ? 'chalko:ui measured targets.below44 = 0 of ' +
          m['targets.checked'] +
          ' checked controls' +
          (m['targets.minSize'] !== undefined ? '; smallest side ' + fixed(m['targets.minSize']) + ' px' : '') +
          '.'
        : null,
  },
  {
    id: 'alt',
    claim: /\balt(?:ernative)?[ -]text\b|\bmissing alt\b|\bno alt\b|\balt attributes?\b/i,
    other: /\b(?:quality|descriptive|meaningful|wrong|misleading)\b/i,
    check: (f, m) =>
      m['images.missingAlt'] === 0 && m['images.checked'] > 0
        ? 'chalko:ui measured images.missingAlt = 0 of ' + m['images.checked'] + ' rendered images.'
        : null,
  },
  {
    id: 'name',
    claim: /\b(?:accessible|aria)[ -](?:names?|labels?)\b|\bscreen[ -]readers?\b/i,
    other: /\b(?:disabled|visible|mismatch\w*|contain\w*|label-in-name|wrong|misleading|describ\w*)\b/i,
    check: (f, m) =>
      m['controls.unnamed'] === 0 && m['controls.checked'] > 0
        ? 'chalko:ui measured controls.unnamed = 0 of ' +
          m['controls.checked'] +
          ' visible controls (approximate accessible names).'
        : null,
  },
];
/** The measured value that contradicts a model visual finding, or null. Only titles that claim a property chalko:ui measured on this
 * view, with nothing else unmeasured in the title, are considered; every claimed property must be measured as passing. */
export function measuredContradiction(finding, metrics, texts = []) {
  if (!finding || !metrics || typeof metrics !== 'object') return null;
  const title = String(finding.title ?? ''),
    matched = CLAIMS.filter(c => c.claim.test(title));
  if (!matched.length) return null;
  let rest = title;
  for (const c of matched) rest = rest.replace(new RegExp(c.claim.source, 'gi'), ' ');
  if (matched.some(c => c.other.test(rest))) return null;
  const details = [];
  for (const c of matched) {
    const d = c.check(finding, metrics, Array.isArray(texts) ? texts : []);
    if (!d) return null;
    details.push(d);
  }
  return details.join(' ');
}
/** Keep the sealed structural snapshot unchanged. Polish needs all reported evidence at settlement and replay,
 * even when measurements or acceptance clear the two highest-ranked findings. */
export function visualEvidenceFindings(review, polish) {
  const primary = review.findings ?? [];
  if (!polish || !review.overflowFindings?.length) return primary;
  return [...primary, ...review.overflowFindings];
}

/** Keep a demonstrated finding on the same pixels under the same policy until a measurement
 * contradicts it, a person accepts it, or the screenshot changes. A model pass alone cannot clear it. */
export function settleVisualReview(
  review,
  { metrics = {}, texts = {}, history = [], accepted = [], record = {}, polish = false } = {},
) {
  const shaOf = new Map((review.imageReceipts ?? []).map(i => [i.id, i.sha256])),
    blocking = [],
    setAside = [];
  const key = f => f.imageId + '|' + f.dimension;
  const same = (r, id) => shaOf.has(id) && (r.receipts ?? []).some(i => i.id === id && i.sha256 === shaOf.get(id));
  const passes = new Map(
    (review.assessments ?? []).filter(a => a.status === 'pass').map(a => [key(a), record.revision ?? null]),
  );
  const earlier = [...history].reverse();
  for (const r of earlier)
    for (const a of r.assessments ?? []) {
      if (a.status === 'pass' && same(r, a.imageId) && !passes.has(key(a))) passes.set(key(a), r.revision ?? null);
    }
  const open = new Set(),
    aside = new Set();
  function add(f, source, historical = false) {
    const dimension = key(f);
    if (historical && open.has(dimension)) return;
    const imageHash = shaOf.get(f.imageId) ?? null,
      item = { ...f, id: visualFindingId(f.imageId, f.dimension, imageHash), imageHash };
    const { revision = null, log, logHash } = source;
    if (log && logHash) item.findingEvidence = { revision, log, logHash };
    if (passes.has(dimension))
      item.reviewConflict = { passingRevision: passes.get(dimension), findingRevision: revision };
    const measured = measuredContradiction(f, metrics?.[f.imageId], texts?.[f.imageId]);
    const mine =
      imageHash &&
      (accepted ?? []).find(
        a =>
          a?.kind === 'visual' &&
          a.id === item.id &&
          a.viewId === f.imageId &&
          a.dimension === f.dimension &&
          a.imageHash === imageHash,
      );
    if (measured || mine) {
      if (historical && aside.has(dimension)) return;
      aside.add(dimension);
      setAside.push(
        measured
          ? { ...item, reason: 'measurement', detail: measured }
          : {
              ...item,
              reason: 'accepted',
              detail:
                'Accepted by you' +
                (typeof mine.acceptedAt === 'string' ? ' on ' + mine.acceptedAt.slice(0, 10) : '') +
                ' for this exact screenshot.',
            },
      );
      return;
    }
    open.add(dimension);
    blocking.push(item);
  }
  for (const f of visualEvidenceFindings(review, polish)) add(f, record);
  // Current defects remain separate. Carry at most one older blocking finding per view/dimension
  // so repeated reviews do not inflate repair prompts and cannot erase the evidence by omission.
  for (const r of earlier) for (const f of r.findings ?? []) if (same(r, f.imageId)) add(f, r, true);
  // Interaction affordance cannot be judged on a view with nothing to interact with, and a reviewer correctly leaves it unreviewed
  // there. When chalko:ui measured no interactive control on the page (section views share their page's count), that gap is recorded
  // as not applicable instead of keeping the review incomplete: in the 2026-12-05 slop deck v4 run every repaired deck passed review
  // yet ended rounds_exhausted for this alone. Any other unreviewed dimension, or a page with controls, still leaves it incomplete.
  const controlCount = m => (Number.isSafeInteger(m?.['controls.checked']) ? m['controls.checked'] : null);
  const controlFree = id =>
    (controlCount(metrics?.[id]) ??
      (String(id).includes('--') ? controlCount(metrics?.[String(id).slice(0, String(id).indexOf('--'))]) : null)) ===
    0;
  const notApplicable = (review.unreviewed ?? [])
    .filter(u => u.dimension === 'interaction-affordance' && controlFree(u.imageId))
    .map(u => ({
      imageId: u.imageId,
      dimension: u.dimension,
      detail: 'chalko:ui measured 0 interactive controls on this page, so interaction affordance does not apply.',
    }));
  const unreviewed = (review.unreviewed ?? []).filter(
    u => !notApplicable.some(n => n.imageId === u.imageId && n.dimension === u.dimension),
  );
  const improvement = review.improvementReview?.status;
  const incomplete =
    review.status === 'incomplete' &&
    (!notApplicable.length ||
      unreviewed.length > 0 ||
      (improvement !== undefined && !['complete', 'not_requested'].includes(improvement)));
  const status = incomplete ? 'incomplete' : blocking.length ? 'findings' : 'passed';
  const assessments = (review.assessments ?? []).map(a =>
    a.status === 'pass' && open.has(key(a))
      ? {
          ...a,
          status: 'finding',
          observation:
            'An earlier review demonstrated a defect on the same screenshot. Current review: ' + a.observation,
        }
      : a,
  );
  return {
    ...review,
    status,
    rawStatus: review.status,
    assessments,
    findings: blocking,
    setAside,
    unreviewed,
    ...(notApplicable.length ? { notApplicable } : {}),
  };
}
export async function reviewVisualImages(options, deps = {}) {
  const result = await runAgent({ ...options, purpose: 'visual-review', readOnly: options.readOnly ?? true }, deps);
  if (result.status !== 'completed') return { ...result, visualReview: { status: 'not_completed' } };
  try {
    return {
      ...result,
      visualReview: parseVisualReview(result.text, result.imageReceipts, {
        requireImprovementReview: true,
        structuralContract: Boolean(options.structuralContract),
      }),
    };
  } catch {
    return {
      ...result,
      status: 'blocked',
      providerStatus: result.status,
      reason: 'invalid_visual_review',
      visualReview: {
        status: 'incomplete',
        reason: 'Visual response lacks valid image/dimension or UI/UX improvement coverage',
      },
    };
  }
}
