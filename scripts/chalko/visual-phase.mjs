import { readFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { hash, checkCwdMatches, checkJourneysMatch } from './evidence.mjs';
import { loadEvidenceKey, taskSealStatus } from './evidence-seal.mjs';
import { readProductJourneys, productJourneyEvidence } from './product-journeys.mjs';
import { visionInputReceipts, MAX_VISUAL_INPUTS, MAX_VISUAL_VIEWS } from './vision-input.mjs';
import { UI_CAPTURE_PACKET, UI_CHECK_ID } from './ui-check.mjs';
import {
  parseVisualReview,
  settleVisualReview,
  visualEvidenceFindings,
  mergeVisualReviews,
  combineVisualOpinions,
  adoptOrchestratorFindings,
  VISUAL_REVIEW_PROTOCOL,
} from './visual-review.mjs';
import { parseTextSamples, parseMetricExamples, parseStructureSummary } from '../../src/checks/ui/metrics.mjs';
import { uiuxApplyPolicy, parseCaptureMetrics, parseCaptureMetricInfo } from './visual-apply.mjs';
import {
  DEFAULT_VISUAL_CRITERIA,
  VISUAL_RUBRIC_PRESETS,
  VISUAL_RUBRIC_PRESET_NAMES,
  isStructuralPreset,
  resolveVisualCriteria,
} from './visual-rubrics.mjs';
export {
  DEFAULT_VISUAL_CRITERIA,
  VISUAL_RUBRIC_PRESETS,
  VISUAL_RUBRIC_PRESET_NAMES,
  isStructuralPreset,
  resolveVisualCriteria,
};
const CAPTURE = '.chalko/captures/';
export const MAX_CAPTURE_PACKET_BYTES = 65536 * Math.ceil(MAX_VISUAL_VIEWS / MAX_VISUAL_INPUTS);
const capturePath = p =>
  typeof p === 'string' &&
  p.startsWith(CAPTURE) &&
  p.length <= 240 &&
  p.split('/').every(v => v !== '.' && v !== '..' && /^[a-zA-Z0-9_.-]+$/.test(v));
const validBrief = v =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= 2000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v);
const validContextFiles = list =>
  Array.isArray(list) &&
  list.length <= 8 &&
  list.every(
    p =>
      typeof p === 'string' &&
      p.length > 0 &&
      p.length <= 240 &&
      !p.includes('\\') &&
      !/[\x00-\x1f\x7f]/.test(p) &&
      !/^[a-z]:/i.test(p) &&
      !p.split('/').some(s => !s || s === '.' || s === '..'),
  );
/** `visualReview: true` or `{polish?, preset?, criteria?, brief?, contextFiles?, applyOpportunities?, structuralContract?}` (no packet or views): the built-in UI check supplies the capture. */
export function isVisualShorthand(value) {
  return (
    value === true ||
    (!!value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !Object.hasOwn(value, 'packet') &&
      !Object.hasOwn(value, 'views') &&
      Object.keys(value).every(k =>
        ['polish', 'preset', 'criteria', 'brief', 'contextFiles', 'applyOpportunities', 'structuralContract'].includes(
          k,
        ),
      ))
  );
}
// Both built-in and custom capture policies use the same evidence contract.
function polishPolicy(value) {
  if (value.polish === undefined || value.polish === false) return {};
  if (value.polish !== true || (value.structuralContract !== undefined && value.structuralContract !== true))
    throw Error('visualReview.polish must be boolean and requires structural evidence when enabled');
  if (uiuxApplyPolicy(value.applyOpportunities))
    throw Error('Polish keeps suggestions advisory. Remove visualReview.applyOpportunities to use Polish.');
  return { polish: true, structuralContract: true };
}
/** Expands the shorthand against the built-in UI check's views; the result passes visualPolicy. */
export function expandVisualShorthand(value, { packet, views }) {
  const criteria =
    value === true
      ? DEFAULT_VISUAL_CRITERIA
      : resolveVisualCriteria({ preset: value.preset, criteria: value.criteria });
  const structuralContract =
    value !== true &&
    (value.structuralContract === true || (value.structuralContract !== false && isStructuralPreset(value.preset)));
  if (value !== true && value.brief !== undefined && !validBrief(value.brief))
    throw Error('Invalid visual review brief');
  if (value !== true && value.contextFiles !== undefined && !validContextFiles(value.contextFiles))
    throw Error('Invalid visual review contextFiles');
  return {
    packet,
    views,
    criteria,
    ...(structuralContract ? { structuralContract: true } : {}),
    ...polishPolicy(value),
    ...(value !== true && value.brief !== undefined ? { brief: value.brief.trim() } : {}),
    ...(value !== true && value.contextFiles !== undefined ? { contextFiles: [...value.contextFiles] } : {}),
    ...(value !== true && value.applyOpportunities !== undefined
      ? { applyOpportunities: value.applyOpportunities }
      : {}),
  };
}
export function visualPolicy(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(
      k =>
        ![
          'packet',
          'views',
          'polish',
          'preset',
          'criteria',
          'brief',
          'contextFiles',
          'applyOpportunities',
          'structuralContract',
        ].includes(k),
    ) ||
    (value.structuralContract !== undefined && typeof value.structuralContract !== 'boolean') ||
    (value.brief !== undefined && !validBrief(value.brief)) ||
    (value.contextFiles !== undefined && !validContextFiles(value.contextFiles)) ||
    !capturePath(value.packet) ||
    !value.packet.endsWith('.json') ||
    !Array.isArray(value.views) ||
    value.views.length < 1 ||
    value.views.length > MAX_VISUAL_VIEWS ||
    new Set(value.views).size !== value.views.length ||
    value.views.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) ||
    (value.criteria === undefined && value.preset === undefined)
  )
    throw Error('Invalid visual review policy');
  let criteria;
  try {
    criteria = resolveVisualCriteria({ preset: value.preset, criteria: value.criteria });
  } catch {
    throw Error('Invalid visual review policy');
  }
  uiuxApplyPolicy(value.applyOpportunities);
  const structuralContract =
    value.structuralContract === true || (value.structuralContract !== false && isStructuralPreset(value.preset));
  // Application authorization is validated separately from the static visual policy.
  return {
    packet: value.packet,
    views: [...value.views],
    criteria,
    ...(structuralContract ? { structuralContract: true } : {}),
    ...polishPolicy(value),
    ...(value.brief !== undefined ? { brief: value.brief.trim() } : {}),
    ...(value.contextFiles !== undefined ? { contextFiles: [...value.contextFiles] } : {}),
  };
}
async function privateRead(root, path, max) {
  if (!capturePath(path)) throw Error('Visual capture path must stay within .chalko/captures');
  const canonical = await realpath(root);
  let target = canonical;
  for (const part of path.split('/')) {
    target = join(target, part);
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw Error('Symbolic-link visual capture path');
  }
  const actual = await realpath(target),
    rel = relative(canonical, actual);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || actual !== resolve(canonical, path))
    throw Error('Visual capture path escaped');
  const info = await lstat(actual);
  if (!info.isFile() || info.nlink !== 1 || info.size > max) throw Error('Invalid or oversized visual capture file');
  const bytes = await readFile(actual),
    after = await lstat(actual);
  if (
    bytes.length > max ||
    after.isSymbolicLink() ||
    after.dev !== info.dev ||
    after.ino !== info.ino ||
    after.size !== info.size ||
    after.mtimeMs !== info.mtimeMs ||
    (await realpath(target)) !== actual
  )
    throw Error('Visual capture changed while reading');
  return bytes;
}
/** The producer commits to the exact bytes it wrote. JSON output and a single standalone digest line are supported. */
export function capturePacketHashFromOutput(output) {
  if (typeof output !== 'string') return null;
  try {
    const digest = JSON.parse(output)?.capturePacketHash;
    return typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) ? digest : null;
  } catch {
    const lines = output.split(/\r?\n/).filter(line => line.startsWith('CHALKO_CAPTURE_SHA256 '));
    return lines.length === 1 ? (/^CHALKO_CAPTURE_SHA256 ([a-f0-9]{64})$/.exec(lines[0])?.[1] ?? null) : null;
  }
}
/** Reads rendered views and executed journeys strictly from the sealed capture packet and verified PNG files on disk. */
export async function readBoundUiEvidence(root, manifest, uiCheck) {
  const empty = { renderedViews: [], interactionChecks: [] };
  const ev = uiCheck?.current === true ? uiCheck.evidence : null;
  if (!ev || typeof ev.capturePacketHash !== 'string' || !/^[a-f0-9]{64}$/.test(ev.capturePacketHash)) return empty;
  if (ev.revision !== manifest.revision || ev.endRevision !== manifest.revision) return empty;
  const started = Date.parse(ev.startedAt),
    finished = Date.parse(ev.finishedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished) || started > finished) return empty;
  const passed = ['passed', 'flaky'].includes(ev.status) && ev.exitCode === 0;
  const qualityFailure =
    uiCheck.id === UI_CHECK_ID && uiCheck.builtIn === true && ev.status === 'failed' && ev.exitCode === 1 && !ev.reason;
  if (!passed && !qualityFailure) return empty;
  let packetRel = UI_CAPTURE_PACKET;
  if (manifest.visualReview) {
    try {
      packetRel = visualPolicy(manifest.visualReview).packet;
    } catch {
      return empty;
    }
  }
  try {
    const bytes = await privateRead(root, packetRel, MAX_CAPTURE_PACKET_BYTES);
    if (hash(bytes) !== ev.capturePacketHash) return empty;
    const packet = JSON.parse(bytes.toString('utf8'));
    const captured = Date.parse(packet?.capturedAt);
    if (
      packet?.schema !== 1 ||
      packet.revision !== manifest.revision ||
      !Number.isFinite(captured) ||
      captured < started ||
      captured > finished ||
      !Array.isArray(packet.views)
    )
      return empty;
    if (qualityFailure && (packet.producer !== UI_CHECK_ID || packet.checkPassed !== false)) return empty;
    const seenIds = new Set(),
      seenPaths = new Set(),
      renderedViews = [];
    for (const v of packet.views) {
      if (
        typeof v?.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(v.id) ||
        seenIds.has(v.id) ||
        !capturePath(v.path) ||
        !v.path.endsWith('.png') ||
        seenPaths.has(v.path) ||
        typeof v.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(v.sha256)
      )
        continue;
      seenIds.add(v.id);
      seenPaths.add(v.path);
      try {
        const pngBytes = await privateRead(root, v.path, 4 * 1024 * 1024);
        visionInputReceipts([{ id: v.id, data: pngBytes, expectedHash: v.sha256 }]);
        renderedViews.push(v.id);
      } catch {
        /* Missing, symlinked, corrupt, or hash-mismatched PNG is excluded from renderedViews. */
      }
    }
    let interactionChecks = [];
    if (Array.isArray(packet.interactionChecks)) {
      try {
        const plans = await readProductJourneys(root);
        const verified = productJourneyEvidence(plans, packet.interactionChecks, manifest.revision);
        interactionChecks = verified.map(j => ({
          id: j.id,
          criterion: j.criterion ?? null,
          passed: j.passed === true,
        }));
      } catch {
        interactionChecks = [];
      }
    }
    return { renderedViews, interactionChecks };
  } catch {
    return empty;
  }
}

/** Trusted configured runtime producer declares source association. Not independent render attestation. */
export async function readVisualCapture(state, manifest, isValidLog) {
  // A configured runtime-ui check produces the packet; otherwise the built-in chalko:ui check does.
  const policy = visualPolicy(manifest.visualReview),
    required = manifest.checks.filter(c => c.required !== false),
    check = required.find(c => c.id === 'runtime-ui') ?? required.find(c => c.id === 'chalko:ui');
  const evidence = check ? state.evidence.filter(e => e.checkId === check.id).at(-1) : null;
  const started = Date.parse(evidence?.startedAt),
    finished = Date.parse(evidence?.finishedAt);
  // The built-in check exits 1 when a completed render fails a measured threshold (overflow, overlap…). Its screenshots are still the
  // evidence diagnosis and repair need; without them `fix` stopped before repair whenever the UI check found a defect. Only that case is
  // accepted: exit 1 with no runner reason (no timeout or output limit) and a packet that says the render failed its thresholds. The
  // failed check stays an open finding, so the work is not Verified until the check passes. A project's runtime-ui exit code has no
  // such meaning and still has to pass.
  const qualityFailure =
    check?.id === 'chalko:ui' &&
    check.builtIn === true &&
    evidence?.status === 'failed' &&
    evidence.exitCode === 1 &&
    !evidence.reason;
  if (
    !check ||
    check.blockedReason ||
    !evidence ||
    !((['passed', 'flaky'].includes(evidence.status) && evidence.exitCode === 0) || qualityFailure) ||
    evidence.revision !== manifest.revision ||
    evidence.endRevision !== manifest.revision ||
    !checkJourneysMatch(check, evidence) ||
    !Number.isFinite(started) ||
    !Number.isFinite(finished) ||
    started > finished ||
    !checkCwdMatches(check, evidence, manifest.root) ||
    JSON.stringify(check.command) !== JSON.stringify(evidence.command) ||
    !(await isValidLog(evidence))
  )
    throw Error('Current successful runtime-ui or chalko:ui capture evidence required');
  // Budget 64 KiB per four views because each view adds metrics and up to 52 text samples.
  const bytes = await privateRead(state.root, policy.packet, MAX_CAPTURE_PACKET_BYTES),
    packet = JSON.parse(bytes.toString('utf8'));
  // The sealed check evidence names the packet its run produced; a packet (and so a screenshot) replaced afterwards is not its evidence.
  if (evidence.capturePacketHash !== hash(bytes))
    throw Error('Capture packet changed after its check ran, or the check evidence does not bind it');
  if (qualityFailure && (packet?.producer !== 'chalko:ui' || packet.checkPassed !== false))
    throw Error('Current successful runtime-ui or chalko:ui capture evidence required');
  const captured = Date.parse(packet?.capturedAt);
  if (
    packet?.schema !== 1 ||
    packet.revision !== manifest.revision ||
    !Number.isFinite(captured) ||
    captured < started ||
    captured > finished ||
    !Array.isArray(packet.views) ||
    packet.views.length !== policy.views.length ||
    packet.views.some((v, i) => !v || v.id !== policy.views[i]) ||
    new Set(packet.views.map(v => v.path)).size !== packet.views.length
  )
    throw Error('Missing, stale or incomplete visual capture packet');
  const imageInputs = [],
    metrics = {},
    metricInfo = {},
    texts = {},
    examples = {},
    structure = {};
  for (const view of packet.views) {
    if (
      !capturePath(view.path) ||
      !view.path.endsWith('.png') ||
      typeof view.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(view.sha256)
    )
      throw Error('Invalid visual capture image');
    metrics[view.id] = parseCaptureMetrics(view.metrics);
    metricInfo[view.id] = parseCaptureMetricInfo(view.metricInfo, metrics[view.id]);
    texts[view.id] = parseTextSamples(view.texts);
    examples[view.id] = parseMetricExamples(view.examples);
    const struct = parseStructureSummary(view.structure);
    if (struct) structure[view.id] = struct;
    imageInputs.push({
      id: view.id,
      data: await privateRead(state.root, view.path, 4 * 1024 * 1024),
      expectedHash: view.sha256,
    });
  }
  // Receipts are validated per provider-call group (at most MAX_VISUAL_INPUTS images and 8 MiB each), in declared order.
  const receipts = visualGroups(imageInputs).flatMap(group => visionInputReceipts(group)),
    packetHash = hash(bytes);
  const states = packet.states ?? [];
  if (
    !Array.isArray(states) ||
    states.length > 4 ||
    states.some(
      s =>
        !s ||
        !policy.views.includes(s.viewId) ||
        typeof s.state !== 'string' ||
        s.state.length > 80 ||
        !Array.isArray(s.steps) ||
        s.steps.length > 20 ||
        s.steps.some(v => typeof v !== 'string' || v.length > 500) ||
        !s.observed ||
        typeof s.observed !== 'object' ||
        Array.isArray(s.observed) ||
        Object.keys(s.observed).length > 8 ||
        Object.values(s.observed).some(v => typeof v !== 'string' || v.length > 4000),
    )
  )
    throw Error('Invalid captured product-state observations');
  const interactionChecks = productJourneyEvidence(
    manifest.checks.some(c => c.journeys === true) || packet.interactionChecks?.length
      ? await readProductJourneys(state.root)
      : [],
    packet.interactionChecks,
    manifest.revision,
  );
  const blockedRequests = Array.isArray(packet.blockedRequests)
    ? packet.blockedRequests.filter(x => typeof x === 'string').slice(0, 40)
    : [];
  const hasIncomplete = Number.isSafeInteger(packet.incompleteImages) && packet.incompleteImages >= 0;
  const legacyUnloaded =
    Number.isSafeInteger(packet.unloadedImages) && packet.unloadedImages >= 0 ? packet.unloadedImages : 0;
  const brokenImages = Number.isSafeInteger(packet.brokenImages) && packet.brokenImages >= 0 ? packet.brokenImages : 0;
  const unloadedImages = hasIncomplete ? packet.incompleteImages : legacyUnloaded;
  const uiCoverageLimits = Array.isArray(packet.coverageLimits)
    ? packet.coverageLimits.filter(x => typeof x === 'string').slice(0, 40)
    : [];
  return {
    imageInputs,
    receipts,
    packetHash,
    metrics,
    metricInfo,
    texts,
    examples,
    structure,
    interactionChecks,
    states,
    blockedRequests,
    unloadedImages,
    ...(hasIncomplete ? { incompleteImages: packet.incompleteImages } : {}),
    brokenImages,
    uiCoverageLimits,
    scopeHash: hash({
      protocol: 'visual-phase-v2',
      reviewProtocol: VISUAL_REVIEW_PROTOCOL,
      revision: manifest.revision,
      policy,
      packetHash,
      runtimeLogHash: evidence.logHash,
      ...(state.options?.improveUX === true ? { improveUX: true } : {}),
      ...(manifest.visualContextHash ? { visualContextHash: manifest.visualContextHash } : {}),
      receipts,
    }),
  };
}
/** Declared views (or their inputs/receipts) in provider-call groups of at most MAX_VISUAL_INPUTS, keeping the declared order, so a
 * route's viewports stay together when the plan lists them together. One group for four views or fewer, as before. */
export function visualGroups(items) {
  const groups = [];
  for (let i = 0; i < items.length; i += MAX_VISUAL_INPUTS) groups.push(items.slice(i, i + MAX_VISUAL_INPUTS));
  return groups;
}
export function sameImageReceipts(a, b) {
  const normalized = v => (Array.isArray(v) ? v.map(i => [i.id, i.sha256, i.width, i.height, i.bytes]) : null);
  return Array.isArray(a) && Array.isArray(b) && JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}
export async function visualEvidence(state, manifest, isValidLog) {
  if (!manifest.visualReview)
    return { status: 'not_configured', reason: 'Automatic static visual criteria are not configured.' };
  let capture;
  try {
    capture = await readVisualCapture(state, manifest, isValidLog);
  } catch (error) {
    return { status: 'unavailable', reason: error.message };
  }
  const record = state.visualReviews
    ?.filter(r => r.revision === manifest.revision && r.scopeHash === capture.scopeHash)
    .at(-1);
  if (!record) return { status: 'pending', reason: 'Current declared views have not been reviewed.', capture };
  try {
    if (record.policyHash !== hash(manifest.visualReview)) throw Error('Visual review policy changed');
    const review = await readLoggedVisualReview(state.root, record, capture.receipts, isValidLog, {
      structuralContract: Boolean(manifest.visualReview.structuralContract),
      polish: manifest.visualReview.polish,
    });
    const { history, missingFindingEvidence } = await visualHistory(state, manifest.visualReview, record, isValidLog);
    const settled = settleVisualReview(review, {
      polish: manifest.visualReview.polish,
      metrics: capture.metrics,
      texts: capture.texts,
      history,
      accepted: state.accepted ?? [],
      record,
    });
    if (missingFindingEvidence)
      return {
        status: 'incomplete',
        reason:
          'A previous visual finding on the same screenshot has missing or invalid execution evidence. Restore the saved review log before verification.',
        record,
        review: { ...settled, status: 'incomplete' },
        capture,
      };
    return { status: settled.status, record, review: settled, capture };
  } catch (error) {
    return { status: 'pending', reason: error.message, capture };
  }
}
async function readLoggedVisualReview(
  root,
  record,
  receipts,
  isValidLog,
  { compareSnapshot = true, structuralContract = false, polish = false } = {},
) {
  // The current record is evidence itself (its whole sealed record must verify). A historical record is used only through its
  // re-parsed log, so only that log reference has to be authentic (harness evidenceSeal: bare references need a log seal).
  if (
    record.status !== 'completed' ||
    !(await isValidLog(compareSnapshot ? record : { log: record.log, logHash: record.logHash }))
  )
    throw Error('Visual execution log missing or altered');
  const text = await readFile(join(root, record.log), 'utf8');
  if (hash(text) !== record.logHash) throw Error('Visual execution log changed while reading');
  const raw = JSON.parse(text);
  if (
    raw.status !== 'completed' ||
    raw.imageCleanup?.complete !== true ||
    !sameImageReceipts(raw.imageReceipts, receipts)
  )
    throw Error('Visual transport receipt mismatch');
  const review = parseLoggedReview(raw, receipts, { structuralContract, polish });
  if (compareSnapshot && JSON.stringify(review) !== JSON.stringify(record.visualReview))
    throw Error('Visual report differs from saved execution evidence');
  return review;
}
/** A single provider call's text, or a grouped review: one entry per provider call, each with its own receipts and cleanup, in the
 * declared group order. Each group is reparsed against its own receipts and the groups are merged exactly as the visual phase did. */
// The reparse must use the structural contract the review ran under: it decides which findings are sent and which are overflow.
export function parseLoggedReview(raw, receipts, { structuralContract = false, polish = false } = {}) {
  if (raw.groups === undefined)
    return parseVisualReview(raw.text, receipts, { requireImprovementReview: true, structuralContract, polish });
  const expected = visualGroups(receipts),
    reviewers = raw.reviewers === undefined ? 1 : raw.reviewers;
  if (
    ![1, 2].includes(reviewers) ||
    !Array.isArray(raw.groups) ||
    raw.groups.length < 2 ||
    raw.groups.length !== expected.length * reviewers
  )
    throw Error('Visual review group evidence mismatch');
  const parsed = raw.groups.map((group, i) => {
    const views = expected[i % expected.length];
    if (
      !group ||
      group.status !== 'completed' ||
      group.imageCleanup?.complete !== true ||
      !sameImageReceipts(group.imageReceipts, views)
    )
      throw Error('Visual review group evidence mismatch');
    return parseVisualReview(group.text, views, { requireImprovementReview: true, structuralContract, polish });
  });
  // A second independent reviewer's groups follow the first reviewer's in the log (harness visualPhase).
  // Older logs carry no supportedViews and were combined without demoting single-reviewer low findings.
  const ids = new Set(receipts.map(r => r.id)),
    supportedViews = raw.supportedViews;
  if (
    supportedViews !== undefined &&
    (reviewers !== 2 ||
      !Array.isArray(supportedViews) ||
      supportedViews.some(v => !ids.has(v)) ||
      new Set(supportedViews).size !== supportedViews.length)
  )
    throw Error('Visual review group evidence mismatch');
  const review =
    reviewers === 2
      ? combineVisualOpinions(
          mergeVisualReviews(parsed.slice(0, expected.length)),
          mergeVisualReviews(parsed.slice(expected.length)),
          { supportedViews: supportedViews ?? [], demote: supportedViews !== undefined },
        )
      : mergeVisualReviews(parsed);
  if (raw.orchestrator === undefined) return review;
  // The orchestrator's decisions on the reviewers' proposals, one entry per group that had proposals.
  if (
    reviewers !== 2 ||
    !Array.isArray(raw.orchestrator) ||
    !raw.orchestrator.length ||
    raw.orchestrator.length > expected.length
  )
    throw Error('Visual review group evidence mismatch');
  const seen = new Set(),
    decisions = raw.orchestrator.map(entry => {
      const views = expected[entry?.group];
      if (
        !views ||
        seen.has(entry.group) ||
        entry.status !== 'completed' ||
        entry.imageCleanup?.complete !== true ||
        !sameImageReceipts(entry.imageReceipts, views)
      )
        throw Error('Visual review group evidence mismatch');
      seen.add(entry.group);
      return parseVisualReview(entry.text, views, { requireImprovementReview: true });
    });
  return adoptOrchestratorFindings(review, mergeVisualReviews(decisions));
}
/** Earlier completed reviews that share at least one byte-identical view with the current record, under the same packet and criteria.
 * A record's policy hash covers its own view list, so it is recomputed with that list; a criteria change leaves older reviews out. */
export async function visualHistory(state, policy, current, isValidLog) {
  const now = new Map(current.visualReview.imageReceipts.map(i => [i.id, i.sha256])),
    history = new Map();
  const same = i => i && now.get(i.id) === i.sha256;
  const add = entry => {
    if (!entry?.logHash || !entry.receipts?.some(same)) return;
    const prior = history.get(entry.logHash);
    if (!prior) {
      history.set(entry.logHash, entry);
      return;
    }
    // Different recaptures can carry different authenticated views from the same original log.
    const receipts = new Map([...prior.receipts, ...entry.receipts].filter(same).map(v => [v.id, v]));
    history.set(entry.logHash, {
      ...prior,
      receipts: [...receipts.values()],
      assessments: [...(prior.assessments ?? []), ...(entry.assessments ?? [])],
      findings: [...(prior.findings ?? []), ...(entry.findings ?? [])],
    });
  };
  let missingFindingEvidence = false;
  const key = await loadEvidenceKey(state.root).catch(() => null);
  if (Array.isArray(current.boundHistory) && taskSealStatus(key, state, current) === 'valid')
    for (const entry of current.boundHistory) add(entry);
  for (const r of state.visualReviews ?? []) {
    const v = r?.visualReview;
    if (
      r === current ||
      r?.logHash === current.logHash ||
      r?.status !== 'completed' ||
      !Array.isArray(v?.imageReceipts)
    )
      continue;
    if (r.policyHash !== hash({ ...policy, views: v.imageReceipts.map(i => i?.id) })) continue;
    if (Array.isArray(r.boundHistory) && r.boundHistory.length && taskSealStatus(key, state, r) === 'valid')
      for (const entry of r.boundHistory) add(entry);
    if (!v.imageReceipts.some(same)) continue;
    // Historical findings now affect the gate. Authenticate the raw result and reparse it;
    // the checkpoint's parsed copy alone is insufficient evidence.
    try {
      const review = await readLoggedVisualReview(state.root, r, v.imageReceipts, isValidLog, {
        compareSnapshot: false,
        structuralContract: Boolean(policy.structuralContract),
        polish: policy.polish,
      });
      add({
        revision: r.revision,
        log: r.log,
        logHash: r.logHash,
        receipts: review.imageReceipts,
        assessments: review.assessments,
        findings: visualEvidenceFindings(review, policy.polish),
      });
    } catch {
      const sameViews = new Set(v.imageReceipts.filter(i => i && now.get(i.id) === i.sha256).map(i => i.id));
      if (Array.isArray(v.findings) && v.findings.some(f => sameViews.has(f?.imageId))) missingFindingEvidence = true;
      if (policy.polish && Array.isArray(v.overflowFindings) && v.overflowFindings.some(f => sameViews.has(f?.imageId)))
        missingFindingEvidence = true;
    }
  }
  const seenPasses = new Set(),
    seenFindings = new Set(),
    compact = [];
  for (const entry of [...history.values()].reverse()) {
    const receipts = entry.receipts.filter(same).map(({ id, sha256 }) => ({ id, sha256 }));
    const views = new Set(receipts.map(r => r.id));
    const assessments = [];
    for (const a of entry.assessments ?? []) {
      const dimension = a.imageId + '|' + a.dimension;
      if (a.status !== 'pass' || !views.has(a.imageId) || seenPasses.has(dimension)) continue;
      seenPasses.add(dimension);
      assessments.push({ imageId: a.imageId, dimension: a.dimension, status: 'pass' });
    }
    const findings = [];
    for (const f of entry.findings ?? []) {
      const key = hash(f);
      if (!views.has(f.imageId) || seenFindings.has(key)) continue;
      seenFindings.add(key);
      findings.push(f);
    }
    if (assessments.length || findings.length)
      compact.push({
        log: entry.log,
        logHash: entry.logHash,
        revision: entry.revision,
        receipts,
        assessments,
        findings,
      });
  }
  return { history: compact.reverse(), missingFindingEvidence };
}
export function visualSummary(result, manifest, { repairs = 0 } = {}) {
  const verificationStage = result.record
    ? (result.record.verificationStage ?? (repairs > 0 ? 'final_post_edit' : 'initial_pre_edit'))
    : null;
  return {
    configured: !!manifest.visualReview,
    ...(manifest.visualReview?.polish
      ? { polish: true, mediaCoverage: { audio: 'unreviewed', video: 'unreviewed' } }
      : {}),
    status: result.status,
    views: manifest.visualReview?.views ?? [],
    reason: result.reason ?? null,
    verificationStage,
    replacesFinalVerification:
      verificationStage === 'final_post_edit' ||
      (verificationStage === 'initial_pre_edit' && repairs === 0 ? false : null),
    findings: result.review?.findings ?? [],
    setAside: result.review?.setAside ?? [],
    unreviewed: result.review?.unreviewed ?? [],
    ...(result.review?.notApplicable?.length ? { notApplicable: result.review.notApplicable } : {}),
    improvementReview: result.review?.improvementReview ?? {
      status: manifest.visualReview ? 'incomplete' : 'not_requested',
      reviews: [],
      unreviewedImages: manifest.visualReview?.views ?? [],
      liveInteraction: 'unreviewed',
      userStudy: 'unreviewed',
    },
    opportunities: (result.review?.opportunities ?? []).map(o => ({
      ...o,
      revision: manifest.revision,
      evidenceLog: result.record?.log ?? null,
      evidenceLogHash: result.record?.logHash ?? null,
    })),
    productStates: result.capture?.states ?? [],
    interactionEvidence: {
      status: result.capture?.interactionChecks?.length ? 'partial' : 'unreviewed',
      checks: result.capture?.interactionChecks ?? [],
      blockedRequests: result.capture?.blockedRequests ?? [],
      unloadedImages: result.capture?.unloadedImages ?? 0,
      ...(result.capture?.incompleteImages !== undefined ? { incompleteImages: result.capture.incompleteImages } : {}),
      ...(result.capture?.brokenImages > 0 ? { brokenImages: result.capture.brokenImages } : {}),
      scope: 'Only explicitly executed local journeys; no complete interaction, auth/login or user-benefit guarantee.',
    },
    assessments: result.review?.assessments ?? [],
    imageReceipts: result.review?.imageReceipts ?? [],
    limits: [
      ...(result.review?.limits ?? []),
      ...(result.capture?.uiCoverageLimits ?? []),
      ...(manifest.visualReview?.polish
        ? ['Polish received no audio or video stream. Sound and motion remain unreviewed.']
        : []),
    ],
    scope:
      'Declared static views only. Capture source association is supplied by the trusted runtime-ui producer; independent render provenance, live interaction and arbitrary design correctness are not established.',
  };
}
