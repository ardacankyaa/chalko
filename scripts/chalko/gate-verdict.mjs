import { REGRESSION_EVIDENCE_REASON } from './evidence.mjs';
import { clip, severity } from './gate-protocol.mjs';

// A visual review that finished with findings is a findings reason: its items are classified (own or pre-existing) like source findings.
export const FINDING_REASON = /^Review reported findings: |^Unresolved findings$|^Visual review findings: /;
const FLAKY_CHECK_REASON = /^Check flaky: /;
const FLAKY_CHECK_ID = /^Check flaky: (.+?)(?: \(failed then passed on rerun; stable pass required\)|$)/;
const FLAKY_STOP_REASON =
  /^Required check\(s\) were flaky \([^)]*\); stable pass required and no speculative repair was dispatched$/;

export function actionableItems(report) {
  const summaries = new Map(
    (report.findings ?? [])
      .filter(f => String(f.id).startsWith('check:') && typeof f.summary === 'string' && f.summary)
      .map(f => [String(f.id).slice(6), f.summary]),
  );
  const checks = (report.checks ?? [])
    .filter(c => c.required && c.current && c.evidence?.status === 'failed')
    .map(c => ({
      type: 'check',
      severity: 'high',
      id: c.id,
      exitCode: c.evidence.exitCode ?? null,
      reason: c.evidence.reason ?? null,
      command: c.evidence.command,
      log: c.evidence.log,
      ...(summaries.has(c.id) ? { summary: summaries.get(c.id) } : {}),
    }));
  const accepted = new Set(report.accepted ?? []);
  const findings = (report.findings ?? [])
    .filter(f => f.status === 'open' && !String(f.id).startsWith('check:') && !accepted.has(f.id))
    .sort((a, b) => (severity[a.severity] ?? 4) - (severity[b.severity] ?? 4))
    .map(f => ({ ...f, type: 'finding' }));
  // A review left incomplete because some dimension could not be judged (for example interaction on a static slide) still reports the
  // defects it did see; they go back to the agent. The incomplete review keeps the work from Verified either way.
  const visual = ['findings', 'incomplete'].includes(report.visualReview?.status)
    ? (report.visualReview.findings ?? []).map(f => ({ ...f, type: 'visual' }))
    : [];
  return [...checks, ...findings, ...visual];
}

// Low-severity items stay in the report: chasing them drifts past the task's scope. Unknown severity still blocks.
export const blocksStop = item => item.type === 'check' || (severity[item.severity] ?? 0) <= severity.medium;

// A finding in a file this session never changed predates the task; sending the agent there edits unrelated code.
// A visual finding is pre-existing when its screenshot's pixels match the ones the previous session ended with.
// Exception (reach: {files, known}): a finding that was not open at the session's first stop, in a file that imports or is imported
// by a changed file, is plausibly a regression the edit caused, so it is the session's own. With no known-findings baseline (known: null,
// a first gate run) nothing shows such a finding predates the edit, so one of medium severity or above there counts as the session's own.
// Source-mapped visual findings keep the screenshot rule: their ids follow the visual reviewer's wording, not the source.
export const reachedBySession = (item, changed, reach) =>
  !!reach &&
  !!changed &&
  item.type === 'finding' &&
  !['visual', 'uiux'].includes(item.origin) &&
  typeof item.path === 'string' &&
  !changed.has(item.path) &&
  reach.files.has(item.path) &&
  (reach.known ? !reach.known.has(item.id) : (severity[item.severity] ?? 4) <= severity.medium);

// Rows the delivered output reads (an exported CSV with duplicated orders or a misspelled branch) are input, not code to leave alone:
// a medium or worse finding in such a data file goes back once per cycle like a measured pre-existing check failure, so the agent
// handles it in the code that reads the file. In the 2026-12-05 four-task A/B the gate only listed them as "files this session did not change".
export const DATA_FILE = /\.(?:csv|tsv|jsonl|ndjson)$/i;
export const dataDefect = item =>
  item.type === 'finding' &&
  !['visual', 'uiux'].includes(item.origin) &&
  typeof item.path === 'string' &&
  DATA_FILE.test(item.path) &&
  (severity[item.severity] ?? 4) <= severity.medium;

export const preexisting = (item, changed, unchangedViews = null, reach = null) =>
  item.type === 'visual'
    ? !item.reviewConflict && !!unchangedViews && unchangedViews.has(item.imageId)
    : !!changed &&
      item.type === 'finding' &&
      typeof item.path === 'string' &&
      !changed.has(item.path) &&
      !reachedBySession(item, changed, reach);

// A critical or high source finding is sent back even when it predates the session: an open access-control hole must not end as Verified
// for the session's changes. The agent may decline it as outside the task; the stop is then allowed, not Verified, for the person to decide.
// A problem in an unchanged data file goes back once per cycle instead (dataDefect): the agent handles it in code, the file keeps its rows,
// so the finding stays open and sending it every round only ended as no progress (1.19 million gate tokens in the 2026-12-05 re-run).
export const serious = item =>
  item.type === 'finding' &&
  !['visual', 'uiux'].includes(item.origin) &&
  (item.severity === 'critical' || item.severity === 'high') &&
  !(typeof item.path === 'string' && DATA_FILE.test(item.path));

const MAX_KNOWN = 4000;
/** Ids of the findings open when an agent session first stops; null without any completed review (nothing is known to predate it). */
export function knownFindings(state) {
  if (!(state?.reviews ?? []).some(r => r?.status === 'completed')) return null;
  const ids = (state.findings ?? []).filter(f => f?.status !== 'resolved' && typeof f?.id === 'string').map(f => f.id);
  return ids.length > MAX_KNOWN ? null : ids;
}

export function flakyCheckIds(report) {
  const fromChecks = (report?.checks ?? [])
    .filter(c => c.required && c.current && c.evidence?.status === 'flaky')
    .map(c => c.id);
  const fromReasons = (report?.gate?.reasons ?? []).map(r => FLAKY_CHECK_ID.exec(r)?.[1]?.trim()).filter(Boolean);
  return [...new Set([...fromChecks, ...fromReasons])];
}

export function stripExactReason(text, reason) {
  if (typeof text !== 'string' || !text || !reason) return text ?? '';
  if (text === reason) return '';
  const sep = '; ';
  let s = text;
  while (s.startsWith(reason + sep)) s = s.slice(reason.length + sep.length);
  while (s.endsWith(sep + reason)) s = s.slice(0, -(reason.length + sep.length));
  while (s.includes(sep + reason + sep)) s = s.replace(sep + reason + sep, sep);
  return s === reason ? '' : s;
}

/** Why the gate's own audit run did not complete (reviewer could not start, provider error, call or time budget, incomplete scopes),
 * or null. Such a stop is allowed only because the gate fails open: nothing was verified, which is not the same as nothing to fix. */
export function gateFailure(report) {
  const gateReasons = report?.gate?.reasons ?? [];
  const flakyReasons = gateReasons.filter(r => FLAKY_CHECK_REASON.test(r));
  const nonFlakyReasons = gateReasons.filter(r => !FINDING_REASON.test(r) && !FLAKY_CHECK_REASON.test(r));
  let stop = typeof report?.stopReason === 'string' ? report.stopReason.trim() : '';
  if (stop && flakyReasons.length) {
    if (stop === gateReasons.join('; ')) stop = nonFlakyReasons.join('; ');
    else if (FLAKY_STOP_REASON.test(stop)) stop = '';
    else for (const r of [...flakyReasons].sort((a, b) => b.length - a.length)) stop = stripExactReason(stop, r).trim();
  }
  if (report?.gate?.status !== 'Blocked' && !stop) return null;
  const reasons = [stop, ...nonFlakyReasons].filter(Boolean);
  return clip(
    [...new Set(reasons)].slice(0, 3).join('; ') || 'the audit run was blocked without a recorded reason',
    600,
  );
}

/** The regression-test criterion as one item: unreferenced files, files whose tests no required check runs, and where required checks
 * do run tests. actionable is false when the gate read every required check and none runs tests: no edit the agent may make satisfies it. */
export function criterionItem(coverage) {
  const uncovered = coverage.uncovered ?? coverage.behavior,
    notRun = coverage.notRun ?? [],
    runs = coverage.runs ?? null;
  return {
    type: 'criterion',
    severity: 'medium',
    id: 'regression-tests',
    path: [...uncovered, ...notRun][0],
    files: [...uncovered, ...notRun],
    uncovered,
    notRun,
    unrunTests: coverage.unrunTests ?? [],
    total: coverage.behavior.length - (coverage.exempt?.length ?? 0),
    ...(runs
      ? {
          runs: true,
          locations: runs.locations ?? [],
          checks: runs.checks ?? [],
          actionable: (runs.opaque ?? []).length > 0 || (runs.locations ?? []).length > 0,
        }
      : {}),
  };
}

/** Session edits to protected validators (paths), as items the agent is sent back to restore. */
export const tamperedItems = paths =>
  paths.map(path => ({ type: 'protected', severity: 'high', id: 'protected:' + path, path }));

export function decideGate({
  report,
  state,
  gate,
  policy,
  coverage = null,
  changed = null,
  unchangedViews = null,
  reach = null,
  tool = null,
  tampered = [],
  preexistingChecks = new Set(),
}) {
  const unchanged =
    report.gate.revision === gate.lastRevision &&
    !(report.gate.contextHash && gate.lastContextHash && report.gate.contextHash !== gate.lastContextHash) &&
    !(tool && gate.lastTool && tool !== gate.lastTool);
  const round = gate.rounds,
    max = policy.maxRounds,
    old = i => (i.type === 'check' ? preexistingChecks.has(i.id) : preexisting(i, changed, unchangedViews, reach)),
    sends = i => blocksStop(i) && (!old(i) || serious(i));
  // A pause, a pending quota recovery or an interrupted repair outranks an otherwise verified report.
  if (report.pendingMutation || state.pendingMutation)
    return {
      decision: 'allow',
      kind: 'human',
      items: [],
      why: 'An interrupted repair requires human reconciliation (chalko resume --reconcile).',
    };
  if (state.status === 'paused')
    return { decision: 'allow', kind: 'human', items: [], why: 'The task is paused by the user.' };
  if (state.status === 'waiting_limit' || state.resumeAfterQuota === true)
    return {
      decision: 'allow',
      kind: 'waiting_limit',
      items: [],
      why: 'Provider quota recovery is pending' + (state.retryAt ? ' until ' + clip(state.retryAt, 80) : '') + '.',
    };
  const unknownCoverage =
      policy.requireTests === true && !['covered', 'not_needed', 'missing'].includes(coverage?.status),
    unknownWhy = () =>
      'Regression-test criterion could not be evaluated: ' +
      clip(coverage?.reason ?? 'coverage evidence is missing or invalid', 300);
  const untested = policy.requireTests !== false && coverage?.status === 'missing' ? [criterionItem(coverage)] : [];
  // Nothing the agent may edit makes a required check run its tests (no check runs tests, wiring one needs a protected file):
  // after the item went out once in this cycle the stop is allowed, not Verified, for the person to wire a check.
  const settled = untested.length > 0 && untested[0].actionable === false && gate.criterionSent === true;
  // The persisted regression evidence (evidence.mjs) holds a report at Needs review while the criterion is unmet or unknown;
  // a report held back by that reason alone is decided here like a verified one, by the criterion itself.
  const reasons = report.gate?.reasons ?? [],
    criterionOnly =
      report.gate?.status === 'Needs review' &&
      reasons.length > 0 &&
      reasons.every(r => r === REGRESSION_EVIDENCE_REASON);
  const open = actionableItems(report);
  if ((report.gate?.status === 'Verified' || criterionOnly) && !open.some(serious) && !tampered.length) {
    if (unknownCoverage || (criterionOnly && !untested.length))
      return {
        decision: 'allow',
        kind: 'coverage_unknown',
        items: [],
        why: unknownCoverage
          ? unknownWhy()
          : 'Regression-test criterion could not be evaluated: the persisted gate evidence does not match the current revision',
      };
    if (untested.length)
      return round >= max || (round > 0 && unchanged) || settled
        ? { decision: 'allow', kind: 'untested', items: untested }
        : { decision: 'continue', kind: 'findings', items: untested, deferred: 0 };
    const sent = new Set(gate.sentImprovements);
    const ops =
      report.visualReview?.polish || policy.focusedReview || gate.improvementRound || round >= max
        ? []
        : (report.visualReview?.opportunities ?? [])
            .filter(o => typeof o?.id === 'string' && ['high', 'medium'].includes(o.priority) && !sent.has(o.id))
            .sort((a, b) => (a.priority === 'high' ? 0 : 1) - (b.priority === 'high' ? 0 : 1))
            .slice(0, 5);
    return ops.length
      ? { decision: 'continue', kind: 'improvement', items: ops }
      : { decision: 'allow', kind: 'verified', items: [] };
  }
  // A session edit to a protected validator is sent back as its own item before anything is verified.
  const all = [...tampered, ...open, ...(settled ? [] : untested)],
    items = all
      .filter(sends)
      .map(i =>
        old(i)
          ? { ...i, preexisting: true }
          : reachedBySession(i, changed, reach)
            ? { ...i, reached: reach.known ? true : 'adjacent' }
            : i,
      ),
    deferred = all.filter(i => !sends(i));
  // With nothing to send back, an unevaluated criterion is named rather than read as session-verified or low-only.
  if (!items.length && unknownCoverage)
    return { decision: 'allow', kind: 'coverage_unknown', items: deferred, why: unknownWhy() };
  // Only open findings keep the stop at low_only; a visual review that could not finish, a budget or a blocked check is named instead.
  const otherReasons = (report.gate?.reasons ?? []).filter(r => !FINDING_REASON.test(r));
  // Every check, scope and view is current and the only open items predate this session: its own work is verified.
  const dataPending =
    !policy.reportPreexisting &&
    !policy.focusedReview &&
    !gate.preexistingRound &&
    round < max &&
    deferred.some(i => dataDefect(i) && old(i));
  if (!items.length && deferred.length && !otherReasons.length && deferred.every(old) && !settled && !dataPending)
    return { decision: 'allow', kind: 'session_verified', items: deferred };
  if (!items.length) {
    // Low items in the session's own changed files go back once per cycle (most are a line or two); after that round they stay for the person.
    const lows = changed ? deferred.filter(i => i.type === 'finding' && changed.has(i.path)) : [];
    if (lows.length && !otherReasons.length && !policy.focusedReview && !gate.lowRound && round < max)
      return { decision: 'continue', kind: 'low', items: lows, deferred: deferred.length - lows.length };
    // A required check that fails only on problems measured before the request (no failing journey, nothing new or worse) goes back
    // once per cycle: it is a measured defect in the output being delivered, and the agent saw it in first-round evidence. In the
    // 2026-12-05 Claude Code report A/B the agent read the wrong total as outside the request and only told the user, 3/3 pairs.
    // After that round, or with --report-preexisting, it is reported with its evidence instead. Not Verified.
    if (deferred.some(i => (i.type === 'check' || dataDefect(i)) && old(i)) && !settled && !gateFailure(report)) {
      const pre = deferred.filter(i => (i.type === 'check' || dataDefect(i)) && old(i));
      if (!policy.reportPreexisting && !policy.focusedReview && !gate.preexistingRound && round < max)
        return {
          decision: 'continue',
          kind: 'preexisting',
          items: pre.map(i => ({ ...i, preexisting: true })),
          deferred: deferred.length - pre.length,
        };
      return {
        decision: 'allow',
        kind: 'preexisting_open',
        items: deferred.map(i => (old(i) ? { ...i, preexisting: true } : i)),
      };
    }
    if (settled && !otherReasons.some(r => r !== REGRESSION_EVIDENCE_REASON))
      return { decision: 'allow', kind: 'untested', items: untested, deferred: deferred.length };
    if (deferred.length && !otherReasons.length) return { decision: 'allow', kind: 'low_only', items: deferred };
    const failed = gateFailure(report),
      flaky = flakyCheckIds(report);
    return {
      decision: 'allow',
      kind: 'not_actionable',
      items,
      deferred: deferred.length,
      ...(failed ? { failed } : {}),
      ...(flaky.length ? { flaky } : {}),
    };
  }
  if (round >= max) return { decision: 'allow', kind: 'rounds_exhausted', items };
  if (round > 0 && unchanged) return { decision: 'allow', kind: 'no_progress', items };
  // A round that goes back anyway also carries the pre-existing measured failures (once per cycle), so one pass fixes both.
  const pre =
    !policy.reportPreexisting && !policy.focusedReview && !gate.preexistingRound && !gateFailure(report)
      ? deferred.filter(i => (i.type === 'check' || dataDefect(i)) && old(i)).map(i => ({ ...i, preexisting: true }))
      : [];
  return { decision: 'continue', kind: 'findings', items: [...items, ...pre], deferred: deferred.length - pre.length };
}
