import { COUNT_METRICS, CAPTURE_METRIC_NAMES } from '../../src/checks/ui/metrics.mjs';
const METRIC = /^[a-zA-Z0-9_.:-]{1,80}$/,
  OPS = ['>=', '<=', '>', '<', '=='];
const OPEN = ['pending_verification', 'applied_unverified', 'regressed'],
  ATTEMPTED = ['pending_verification', 'applied_verified', 'applied_unverified', 'regressed'];
/** Explicit opt-in. Low priority and taste-only proposals are never applied automatically. */
export function uiuxApplyPolicy(value) {
  if (value === undefined || value === 'off') return null;
  const v = value === 'auto' ? { mode: 'auto' } : value;
  if (
    !v ||
    typeof v !== 'object' ||
    Array.isArray(v) ||
    Object.keys(v).some(k => !['mode', 'priorities', 'maxPerRound'].includes(k)) ||
    !['auto', 'off'].includes(v.mode) ||
    (v.priorities !== undefined &&
      (!Array.isArray(v.priorities) ||
        !v.priorities.length ||
        new Set(v.priorities).size !== v.priorities.length ||
        v.priorities.some(p => !['high', 'medium'].includes(p)))) ||
    (v.maxPerRound !== undefined && (!Number.isSafeInteger(v.maxPerRound) || v.maxPerRound < 1 || v.maxPerRound > 3))
  )
    throw Error('Invalid UI/UX opportunity application policy');
  return v.mode === 'off'
    ? null
    : { mode: 'auto', priorities: [...(v.priorities ?? ['high', 'medium'])], maxPerRound: v.maxPerRound ?? 1 };
}
export function parseCriterionCheck(check) {
  if (
    !check ||
    typeof check !== 'object' ||
    Array.isArray(check) ||
    Object.keys(check).some(k => !['metric', 'op', 'value'].includes(k)) ||
    typeof check.metric !== 'string' ||
    !METRIC.test(check.metric) ||
    !OPS.includes(check.op) ||
    !(
      (typeof check.value === 'boolean' && check.op === '==') ||
      (typeof check.value === 'number' && Number.isFinite(check.value))
    )
  )
    throw Error('Invalid machine-checkable opportunity criterion');
  return { metric: check.metric, op: check.op, value: check.value };
}
/** Producer-declared capture measurements; same trust as the configured runtime-ui source association. */
export function parseCaptureMetrics(metrics) {
  if (metrics === undefined) return {};
  if (
    !metrics ||
    typeof metrics !== 'object' ||
    Array.isArray(metrics) ||
    Object.keys(metrics).length > 40 ||
    Object.entries(metrics).some(
      ([k, v]) => !METRIC.test(k) || !(typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))),
    )
  )
    throw Error('Invalid visual capture metrics');
  // Documented metric names keep their meaning: numbers are non-negative and counts are whole.
  for (const [k, v] of Object.entries(metrics))
    if (
      CAPTURE_METRIC_NAMES.includes(k) &&
      (typeof v !== 'number' || v < 0 || (COUNT_METRICS.includes(k) && !Number.isInteger(v)))
    )
      throw Error('Invalid visual capture metrics');
  return { ...metrics };
}
/** Optional producer-declared unit, method and coverage per metric; descriptive only, never used for decisions. */
export function parseCaptureMetricInfo(info, metrics = {}) {
  if (info === undefined) return {};
  const limits = { unit: 24, method: 400, coverage: 400 };
  if (
    !info ||
    typeof info !== 'object' ||
    Array.isArray(info) ||
    Object.keys(info).length > 40 ||
    Object.entries(info).some(
      ([k, v]) =>
        !Object.hasOwn(metrics, k) ||
        !v ||
        typeof v !== 'object' ||
        Array.isArray(v) ||
        Object.keys(v).some(x => !limits[x]) ||
        Object.entries(limits).some(([x, max]) => typeof v[x] !== 'string' || !v[x].trim() || v[x].length > max),
    )
  )
    throw Error('Invalid visual capture metric info');
  return Object.fromEntries(
    Object.entries(info).map(([k, v]) => [k, { unit: v.unit, method: v.method, coverage: v.coverage }]),
  );
}
export function evaluateCriterion(check, metrics) {
  const value = metrics?.[check?.metric];
  if (!check || value === undefined || typeof value !== typeof check.value)
    return { status: 'unavailable', value: value ?? null };
  const ok =
    check.op === '>='
      ? value >= check.value
      : check.op === '<='
        ? value <= check.value
        : check.op === '>'
          ? value > check.value
          : check.op === '<'
            ? value < check.value
            : value === check.value;
  return { status: ok ? 'pass' : 'fail', value };
}
export function uiuxIneligible(o, policy) {
  if (!policy) return 'Automatic application is off; recorded proposal only';
  if (o.taste === true) return 'Optional taste-only proposal; recorded only';
  if (!policy.priorities.includes(o.priority)) return 'Priority ' + o.priority + ' is recorded only';
  if (o.verification.method === 'user-study') return 'User-study criteria cannot be checked from a capture';
  return null;
}
const rank = { high: 0, medium: 1 };
/** Host decision before any model call. Satisfied or unmeasurable criteria spend no repair. */
export function triageOpportunities(state, visual, policy, passedChecks) {
  if (!policy || visual.status !== 'passed' || !visual.record || !visual.review || !visual.capture) return [];
  state.uiuxApplications ??= [];
  const records = state.uiuxApplications,
    clean = visual.review.assessments.filter(a => a.status === 'pass').map(a => a.imageId + '|' + a.dimension),
    candidates = [];
  for (const o of visual.review.opportunities) {
    if (
      uiuxIneligible(o, policy) ||
      records.some(r => r.opportunityId === o.id && r.visualScopeHash === visual.record.scopeHash)
    )
      continue;
    const check = o.verification.check ?? null,
      result = evaluateCriterion(check, visual.capture.metrics?.[o.imageId]),
      attempted = records.find(r => r.opportunityId === o.id && ATTEMPTED.includes(r.status));
    const record = {
      opportunityId: o.id,
      imageId: o.imageId,
      imageHash: o.imageHash,
      priority: o.priority,
      area: o.area,
      title: o.title,
      criterion: o.verification.criterion,
      check,
      revision: state.revision,
      visualScopeHash: visual.record.scopeHash,
      visualLog: visual.record.log,
      visualLogHash: visual.record.logHash,
      before: {
        value: result.value,
        criterion: result.status,
        passedChecks: [...passedChecks],
        cleanDimensions: clean,
      },
      at: new Date().toISOString(),
    };
    if (!check)
      records.push({
        ...record,
        status: 'not_machine_checkable',
        reason: 'No host-checkable criterion was supplied; kept as a recorded proposal',
      });
    else if (result.status === 'unavailable')
      records.push({
        ...record,
        status: 'not_machine_checkable',
        reason: 'Metric ' + check.metric + ' is absent from the current capture for ' + o.imageId,
      });
    else if (result.status === 'pass')
      records.push({
        ...record,
        status: 'rejected_already_satisfied',
        reason:
          'Criterion ' +
          check.metric +
          ' ' +
          check.op +
          ' ' +
          JSON.stringify(check.value) +
          ' already passes on the current capture (' +
          JSON.stringify(result.value) +
          '); no repair call spent',
      });
    else if (attempted)
      records.push({
        ...record,
        status: 'not_retried',
        reason: 'Already applied in this task (' + attempted.status + '); no automatic retry',
      });
    else candidates.push({ record, opportunity: o });
  }
  state.uiuxApplications = records.slice(-200);
  return candidates
    .sort((a, b) => rank[a.opportunity.priority] - rank[b.opportunity.priority])
    .slice(0, policy.maxPerRound);
}
function descendants(state, revision) {
  const seen = new Set([revision]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of state.repairs ?? [])
      if (seen.has(r.revision) && r.endRevision && !seen.has(r.endRevision)) {
        seen.add(r.endRevision);
        grew = true;
      }
  }
  return seen;
}
/** Applied changes without passing fresh verification, still present through CHALKO-only repairs. */
export function openApplications(state, revision) {
  return (state.uiuxApplications ?? []).filter(
    r => OPEN.includes(r.status) && descendants(state, r.endRevision ?? r.revision).has(revision),
  );
}
export function uiuxGateReasons(state, revision) {
  return openApplications(state, revision).map(
    r => 'UI/UX opportunity ' + r.opportunityId + ' ' + r.status + ': ' + r.reason,
  );
}
/** Pure evaluation of saved fresh evidence; spends no provider call and never reverts source. */
export function settleApplications(state, visual, currentChecks) {
  const changed = [];
  // A mapped record left by an earlier run either belongs to an interrupted mutation or never reached a write and stays retriable.
  if (state.uiuxApplications)
    state.uiuxApplications = state.uiuxApplications.filter(
      r =>
        r.status !== 'mapped' ||
        (state.repairs ?? []).some(x => x.status === 'interrupted' && x.findings?.includes(r.candidateId)),
    );
  for (const r of state.uiuxApplications ?? []) {
    if (r.status === 'mapped') {
      Object.assign(r, {
        status: 'applied_unverified',
        endRevision: state.revision,
        reason: 'Repair attempt was interrupted or reconciled; no fresh verification is attributed',
      });
      changed.push(r);
      continue;
    }
    if (r.status !== 'pending_verification') continue;
    if (r.endRevision !== state.revision) {
      Object.assign(r, {
        status: 'applied_unverified',
        reason: 'Source changed before fresh capture and review verified this application',
      });
      changed.push(r);
      continue;
    }
    const checkRegressions = r.before.passedChecks.filter(id => !currentChecks.includes(id)).map(id => 'check ' + id);
    if (!visual) {
      if (checkRegressions.length) {
        Object.assign(r, {
          status: 'regressed',
          regressions: checkRegressions,
          settledAt: new Date().toISOString(),
          reason: 'Fresh evidence regressed ' + checkRegressions.join(', ') + '; automatic revert is disabled',
        });
        changed.push(r);
      }
      continue;
    }
    if (
      !visual.record ||
      !visual.review ||
      !visual.capture ||
      visual.record.revision !== r.endRevision ||
      visual.record.scopeHash === r.visualScopeHash ||
      !['passed', 'findings', 'incomplete'].includes(visual.status)
    )
      continue;
    const after = evaluateCriterion(r.check, visual.capture.metrics?.[r.imageId]),
      assessed = new Map(visual.review.assessments.map(a => [a.imageId + '|' + a.dimension, a.status]));
    const regressions = [
      ...r.before.cleanDimensions.filter(k => assessed.get(k) === 'finding').map(k => 'visual ' + k),
      ...checkRegressions,
      ...state.findings
        .filter(f => f.status !== 'resolved' && f.revision === r.endRevision)
        .map(f => 'finding ' + f.id),
    ];
    const unreviewed = r.before.cleanDimensions.filter(
      k => assessed.get(k) !== 'pass' && assessed.get(k) !== 'finding',
    );
    Object.assign(r, {
      regressions,
      settledAt: new Date().toISOString(),
      after: {
        value: after.value,
        criterion: after.status,
        revision: visual.record.revision,
        visualStatus: visual.status,
        visualScopeHash: visual.record.scopeHash,
        visualLog: visual.record.log,
        visualLogHash: visual.record.logHash,
      },
    });
    if (regressions.length)
      Object.assign(r, {
        status: 'regressed',
        reason: 'Fresh evidence regressed ' + regressions.join(', ') + '; automatic revert is disabled',
      });
    else if (after.status !== 'pass')
      Object.assign(r, {
        status: 'applied_unverified',
        reason:
          after.status === 'fail'
            ? 'Criterion still fails on the fresh capture (' + r.check.metric + '=' + JSON.stringify(after.value) + ')'
            : 'Criterion metric is absent from the fresh capture',
      });
    else if (unreviewed.length || visual.status === 'incomplete')
      Object.assign(r, {
        status: 'applied_unverified',
        reason: 'Fresh review is incomplete or left previously clean dimensions unreviewed',
      });
    else
      Object.assign(r, {
        status: 'applied_verified',
        reason:
          'Host criterion passes on fresh capture and review with no regressed clean dimension, check or new finding. User benefit remains unmeasured.',
      });
    changed.push(r);
  }
  return changed;
}
export function uiuxApplicationSummary(state, visual, policy, revision) {
  const records = state.uiuxApplications ?? [],
    counts = {};
  for (const r of records) counts[r.status] = (counts[r.status] || 0) + 1;
  const current = (visual.review?.opportunities ?? []).map(o => {
    const r = records.filter(r => r.opportunityId === o.id && r.visualScopeHash === visual.record?.scopeHash).at(-1),
      ineligible = uiuxIneligible(o, policy);
    return {
      opportunityId: o.id,
      imageId: o.imageId,
      priority: o.priority,
      taste: o.taste === true,
      status: r?.status ?? 'proposed',
      reason:
        r?.reason ??
        ineligible ??
        (state.mode === 'fix'
          ? 'Eligible; not applied in this run (defects first, per-round limit or budget)'
          : 'Automatic application runs only in fix mode'),
    };
  });
  return {
    policy: policy ?? { mode: 'off' },
    counts,
    current,
    open: openApplications(state, revision).map(r => r.opportunityId),
    records,
    scope:
      'Opt-in fix-mode application of high/medium opportunities with a host-measured capture criterion. applied_verified means that criterion passed on a fresh capture and review without a regressed clean dimension, check or new finding; it is not a measured user benefit. Low-priority, taste-only and user-study items stay recorded proposals.',
  };
}
