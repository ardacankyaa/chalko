// Shared by the browser demonstration and the durable Node runner. No provider SDK.
import { t } from './i18n.mjs';
export const DEFAULT_MODELS = [
  { id: 'fast', tier: 0, efforts: ['low'], kinds: ['scan', 'confirm', 'repair', 'verify', 'reconcile'] },
  { id: 'standard', tier: 1, efforts: ['low', 'medium'], kinds: ['scan', 'confirm', 'repair', 'verify', 'reconcile'] },
  {
    id: 'deep',
    tier: 2,
    efforts: ['low', 'medium', 'high'],
    kinds: ['scan', 'confirm', 'repair', 'verify', 'reconcile'],
  },
];
export const RUN_MODES = Object.freeze(['demo', 'adapter']);
export const MAX_FINDINGS = 5000;
export function resolveRunMode(mode) {
  const resolved = mode === undefined ? 'demo' : mode;
  if (typeof resolved !== 'string' || !RUN_MODES.includes(resolved))
    throw Error('Invalid run mode: expected demo or adapter');
  return resolved;
}
export const CATEGORIES = ['functionality', 'usability', 'visual'];
const TERMINAL = ['complete', 'partial', 'awaiting_decision', 'failed'];
const JOB_STATUSES = ['pending', 'running', 'done', 'blocked', 'uncertain'];
const FINDING_STATUSES = ['candidate', 'confirmed', 'fixed', 'resolved', 'dismissed', 'needs_decision'];
const iso = n => new Date(n).toISOString();
const text = (v, max = 4000) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const clone = v => JSON.parse(JSON.stringify(v));
function event(s, messageKey, now, type = 'info', params = {}) {
  s.updatedAt = iso(now);
  s.events.push({ at: iso(now), message: t(messageKey, 'en', params), messageKey, params, type });
  s.events = s.events.slice(-200);
}
function enqueue(s, kind, items) {
  for (const item of items)
    s.jobs.push({
      id: s.runId + ':' + (s.jobs.length + 1),
      kind,
      pass: s.pass,
      status: 'pending',
      attempts: 0,
      failures: 0,
      ...item,
    });
}
function scanQueue(s) {
  enqueue(
    s,
    'scan',
    s.areas.flatMap(a =>
      CATEGORIES.map(category => ({ areaId: a.id, label: a.label, category, risk: a.risk || 'low' })),
    ),
  );
}
export function createRun(config = {}, now = Date.now()) {
  const mode = resolveRunMode(config.mode);
  const areas = config.areas || [
    { id: 'checkout', label: 'Checkout · mobile / error', risk: 'high' },
    { id: 'profile', label: 'Profile · desktop / empty', risk: 'low' },
  ];
  if (
    !Array.isArray(areas) ||
    !areas.length ||
    areas.length > 100 ||
    areas.some(a => !text(a.id, 100) || !text(a.label, 200)) ||
    new Set(areas.map(a => a.id)).size !== areas.length
  )
    throw Error('Invalid coverage areas');
  const policy = {
    cleanPasses: 2,
    maxPasses: 6,
    maxCalls: 80,
    maxRepairAttempts: 2,
    autoRepair: mode !== 'adapter',
    ...(config.policy || {}),
  };
  if (
    !integer(policy.cleanPasses, 1, 10) ||
    !integer(policy.maxPasses, policy.cleanPasses, 20) ||
    !integer(policy.maxCalls, 0, 10000) ||
    !integer(policy.maxRepairAttempts, 1, 5) ||
    typeof policy.autoRepair !== 'boolean'
  )
    throw Error('Invalid policy');
  const s = {
    schemaVersion: 1,
    runId: 'run-' + now.toString(36) + '-' + globalThis.crypto.randomUUID().slice(0, 8),
    mode,
    goal: config.goal || 'Inspect, confirm and verify.',
    project: config.project ? clone(config.project) : null,
    status: 'active',
    phase: 'scan',
    pass: 1,
    cleanPasses: 0,
    calls: 0,
    areas: clone(areas),
    policy,
    jobs: [],
    findings: [],
    events: [],
    demo: { fixed: [] },
    createdAt: iso(now),
    updatedAt: iso(now),
    retryAt: null,
    backoff: 0,
    reason: null,
  };
  scanQueue(s);
  event(s, 'engine.created', now);
  return s;
}
function stop(s, status, reasonKey, now, params = {}) {
  s.status = status;
  s.reasonKey = reasonKey;
  s.reasonParams = params;
  s.reason = t(reasonKey, 'en', params);
  event(s, reasonKey, now, status === 'complete' ? 'success' : 'warning', params);
}
function nextPass(s, now) {
  if (s.pass >= s.policy.maxPasses) {
    stop(s, 'partial', 'engine.passLimit', now);
    return;
  }
  s.pass++;
  s.phase = 'scan';
  scanQueue(s);
  event(s, 'engine.nextPass', now, 'info', { pass: s.pass });
}
function advance(s, now) {
  const round = s.jobs.filter(j => j.pass === s.pass && j.kind === s.phase);
  if (round.some(j => ['pending', 'running', 'uncertain'].includes(j.status))) return;
  if (round.some(j => j.status === 'blocked')) {
    stop(s, 'partial', 'engine.blockedScope', now);
    return;
  }
  if (s.phase === 'scan') {
    const candidates = s.findings.filter(f => f.status === 'candidate');
    if (candidates.length) {
      s.cleanPasses = 0;
      s.phase = 'confirm';
      enqueue(
        s,
        'confirm',
        candidates.map(f => ({
          findingId: f.id,
          areaId: f.areaId,
          label: f.title,
          risk: f.severity === 'high' ? 'high' : 'medium',
        })),
      );
      event(s, 'engine.confirm', now);
    } else if (s.findings.some(f => ['confirmed', 'fixed', 'needs_decision'].includes(f.status))) {
      stop(s, 'awaiting_decision', 'engine.openFindings', now);
    } else {
      s.cleanPasses++;
      if (s.cleanPasses >= s.policy.cleanPasses) stop(s, 'complete', 'engine.complete', now, { count: s.cleanPasses });
      else nextPass(s, now);
    }
  } else if (s.phase === 'confirm') {
    const confirmed = s.findings.filter(f => f.status === 'confirmed');
    if (confirmed.length && !s.policy.autoRepair) {
      stop(s, 'awaiting_decision', 'engine.repairUnauthorized', now);
      return;
    }
    const repairable = confirmed.filter(f => f.repairAttempts < s.policy.maxRepairAttempts);
    for (const f of confirmed) if (!repairable.includes(f)) f.status = 'needs_decision';
    if (repairable.length) {
      s.phase = 'repair';
      enqueue(
        s,
        'repair',
        repairable.map(f => ({
          findingId: f.id,
          areaId: f.areaId,
          label: f.title,
          risk: f.severity === 'high' ? 'high' : 'medium',
          priorFailures: f.repairAttempts,
        })),
      );
      event(s, 'engine.repairs', now);
    } else if (s.findings.some(f => f.status === 'needs_decision'))
      stop(s, 'awaiting_decision', 'engine.decision', now);
    else nextPass(s, now);
  } else if (s.phase === 'repair') {
    const fixed = s.findings.filter(f => f.status === 'fixed');
    if (fixed.length) {
      s.phase = 'verify';
      enqueue(
        s,
        'verify',
        fixed.map(f => ({
          findingId: f.id,
          areaId: f.areaId,
          label: f.title,
          risk: f.severity === 'high' ? 'high' : 'medium',
        })),
      );
      event(s, 'engine.verify', now);
    } else stop(s, 'awaiting_decision', 'engine.uncertainRepair', now);
  } else if (s.phase === 'verify') {
    if (s.findings.some(f => f.status === 'needs_decision'))
      stop(s, 'awaiting_decision', 'engine.failedVerification', now);
    else nextPass(s, now);
  }
}
function addReconciliation(s, j) {
  if (s.jobs.some(x => x.kind === 'reconcile' && x.originalJobId === j.id && x.status !== 'done')) return;
  enqueue(s, 'reconcile', [
    {
      originalJobId: j.id,
      findingId: j.findingId,
      areaId: j.areaId,
      label: 'Reconcile interrupted change',
      risk: 'high',
    },
  ]);
}
export function nextJob(s, now = Date.now()) {
  if (s.status === 'paused' || TERMINAL.includes(s.status)) return null;
  const uncertainRepairs = new Set(s.jobs.filter(j => j.kind === 'repair' && j.status === 'uncertain').map(j => j.id));
  const blockedReconciliation = s.jobs.find(
    j => j.kind === 'reconcile' && j.status === 'blocked' && uncertainRepairs.has(j.originalJobId),
  );
  if (blockedReconciliation) {
    const finding = s.findings.find(f => f.id === blockedReconciliation.findingId);
    if (finding) finding.status = 'needs_decision';
    stop(s, 'awaiting_decision', 'engine.uncertainRepair', now);
    return null;
  }
  if (s.status === 'waiting_limit') {
    if (now < Date.parse(s.retryAt)) return null;
    s.status = 'active';
    s.retryAt = null;
    event(s, 'engine.retry', now);
  }
  for (let i = 0; i < 30; i++) {
    const reconciliation = s.jobs.find(j => j.kind === 'reconcile' && j.status === 'pending');
    const running = s.jobs.find(j => j.status === 'running');
    if (running) return null;
    const pending =
      reconciliation || s.jobs.find(j => j.kind === s.phase && j.pass === s.pass && j.status === 'pending');
    if (pending) {
      if (pending.kind === 'repair' && !s.policy.autoRepair) {
        stop(s, 'awaiting_decision', 'engine.repairUnauthorized', now);
        return null;
      }
      if (s.calls >= s.policy.maxCalls) {
        stop(s, 'partial', 'engine.budget', now);
        return null;
      }
      return pending;
    }
    const before = s.phase + ':' + s.pass + ':' + s.status;
    advance(s, now);
    if (s.status !== 'active') return null;
    if (before === s.phase + ':' + s.pass + ':' + s.status) return null;
  }
  throw Error('Invalid state transition loop');
}
export function routeJob(job, models = DEFAULT_MODELS) {
  const failures = (job.priorFailures || 0) + (job.failures ?? Math.max(0, (job.attempts || 0) - 1));
  const tier =
    job.risk === 'high' || job.kind === 'reconcile'
      ? 2
      : Math.min(2, (job.risk === 'medium' || job.kind !== 'scan' ? 1 : 0) + (failures > 0 ? 1 : 0));
  const effort = ['low', 'medium', 'high'][tier];
  const candidates = models
    .filter(m => m.available !== false && m.tier >= tier && m.efforts?.includes(effort) && m.kinds?.includes(job.kind))
    .sort((a, b) => a.tier - b.tier || (a.latencyRank || 0) - (b.latencyRank || 0));
  if (!candidates.length) throw Error('No model capability/capacity for ' + job.kind + ' / ' + effort);
  return {
    model: candidates[0].id,
    effort,
    tier,
    reason:
      job.risk === 'high'
        ? 'High impact: strong evaluation'
        : failures
          ? 'Previous failure: capacity increased'
          : tier
            ? 'Multi-step confirmation / repair'
            : 'Bounded inspection: fast model',
  };
}
export function claimJob(s, id, now = Date.now(), models = DEFAULT_MODELS) {
  const allowed = nextJob(s, now);
  if (!allowed || allowed.id !== id) throw Error('Job cannot run out of order');
  const selection = routeJob(allowed, models);
  allowed.status = 'running';
  allowed.attempts++;
  allowed.selection = selection;
  s.calls++;
  event(s, 'engine.job', now, 'info', {
    kind: allowed.kind,
    label: allowed.label,
    model: selection.model,
    effort: selection.effort,
  });
  return selection;
}
function validateFinding(f) {
  if (
    !text(f.key, 200) ||
    !text(f.title, 300) ||
    !['low', 'medium', 'high'].includes(f.severity) ||
    !text(f.expected) ||
    !text(f.actual) ||
    !Array.isArray(f.evidence) ||
    !f.evidence.length ||
    f.evidence.some(e => !text(e)) ||
    !Array.isArray(f.reproduction) ||
    !f.reproduction.length ||
    f.reproduction.some(e => !text(e))
  )
    throw Error('Invalid finding evidence or reproduction');
}
export function applyResult(s, id, result, now = Date.now()) {
  const j = s.jobs.find(x => x.id === id);
  if (!j || j.status !== 'running') throw Error('Job is not running');
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('Invalid adapter result');
  const f = s.findings.find(x => x.id === j.findingId);
  if (result.blocked === true) {
    j.status = 'blocked';
    j.reason = text(result.reason) ? result.reason : 'Unknown blocker';
    event(s, 'engine.blocked', now, 'warning', { label: j.label });
    return;
  }
  if (j.kind === 'scan') {
    if (!Array.isArray(result.findings) || result.findings.length > 100) throw Error('Invalid findings list');
    result.findings.forEach(validateFinding);
    let dropped = 0;
    for (const raw of result.findings) {
      const key = j.areaId + '|' + j.category + '|' + raw.key;
      const existing = s.findings.find(x => x.id === key);
      if (existing) {
        existing.lastSeen = s.pass;
        if (existing.status === 'resolved') existing.status = 'candidate';
        continue;
      }
      if (s.findings.length >= MAX_FINDINGS) {
        dropped++;
        continue;
      }
      s.findings.push({
        ...clone(raw),
        id: key,
        areaId: j.areaId,
        category: j.category,
        status: 'candidate',
        repairAttempts: 0,
        firstSeen: s.pass,
        lastSeen: s.pass,
      });
      event(s, 'engine.found', now, 'finding', { title: raw.title });
    }
    if (dropped > 0) {
      j.status = 'blocked';
      j.reason =
        'Finding limit reached (' +
        MAX_FINDINGS +
        '); ' +
        dropped +
        ' additional finding(s) omitted — coverage incomplete';
      s.backoff = 0;
      event(s, 'engine.findingLimit', now, 'warning', { limit: MAX_FINDINGS, dropped, label: j.label });
      return;
    }
  } else if (j.kind === 'confirm') {
    if (typeof result.confirmed !== 'boolean') throw Error('Missing confirmation');
    f.status = result.confirmed ? 'confirmed' : 'dismissed';
    f.confirmation = text(result.reason) ? result.reason : 'Adapter confirmation';
  } else if (j.kind === 'repair') {
    if (typeof result.applied !== 'boolean') throw Error('Missing repair outcome');
    f.repairAttempts++;
    f.status = result.applied ? 'fixed' : 'needs_decision';
    if (result.applied && s.mode === 'demo' && !s.demo.fixed.includes(f.key)) s.demo.fixed.push(f.key);
  } else if (j.kind === 'verify') {
    const validEvidence = value =>
      Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every(item => text(item));
    if (
      typeof result.passed !== 'boolean' ||
      (s.mode === 'adapter'
        ? !validEvidence(result.evidence)
        : result.evidence !== undefined && !validEvidence(result.evidence))
    )
      throw Error('Missing verification evidence');
    f.status = result.passed ? 'resolved' : 'candidate';
    f.verificationEvidence = clone(result.evidence ?? ['Demo fixture verification']);
    event(s, result.passed ? 'engine.verified' : 'engine.notVerified', now, result.passed ? 'success' : 'warning', {
      title: f.title,
    });
  } else if (j.kind === 'reconcile') {
    const original = s.jobs.find(x => x.id === j.originalJobId);
    if (typeof result.applied !== 'boolean') {
      original.status = 'blocked';
      f.status = 'needs_decision';
    } else if (result.applied) {
      original.status = 'done';
      f.status = 'fixed';
      f.repairAttempts++;
      if (s.mode === 'demo' && !s.demo.fixed.includes(f.key)) s.demo.fixed.push(f.key);
    } else original.status = 'pending';
  }
  j.status = 'done';
  s.backoff = 0;
  s.updatedAt = iso(now);
}
export function suspendForQuota(s, id, details = {}, now = Date.now()) {
  const j = s.jobs.find(x => x.id === id);
  if (!j || j.status !== 'running') throw Error('Quota without a running job');
  if (j.kind === 'repair') {
    j.status = 'uncertain';
    addReconciliation(s, j);
  } else j.status = 'pending';
  const reported = Date.parse(details.retryAt);
  s.backoff = Math.min((s.backoff || 0) + 1, 7);
  const fallback = now + Math.min(3600000, 60000 * 2 ** (s.backoff - 1));
  s.retryAt = iso(Number.isFinite(reported) && reported > now ? reported : fallback);
  if (s.status === 'paused') s.beforePause = 'waiting_limit';
  else s.status = 'waiting_limit';
  event(s, 'engine.quota', now, 'warning', { retryAt: s.retryAt });
}
export function recoverRun(s, now = Date.now()) {
  validateState(s);
  for (const j of s.jobs.filter(j => j.status === 'running')) {
    if (j.kind === 'repair') {
      j.status = 'uncertain';
      addReconciliation(s, j);
    } else j.status = 'pending';
    event(s, 'engine.recovered', now, 'warning', { id: j.id });
  }
  return s;
}
export function pauseRun(s, now = Date.now()) {
  if (s.status === 'paused' || TERMINAL.includes(s.status)) return;
  s.beforePause = s.status;
  s.status = 'paused';
  event(s, 'engine.paused', now);
}
export function resumeRun(s, now = Date.now()) {
  if (s.status !== 'paused') return;
  s.status = s.beforePause === 'waiting_limit' ? 'waiting_limit' : 'active';
  delete s.beforePause;
  event(s, 'engine.resumed', now);
}
export function validateState(s) {
  if (
    !s ||
    s.schemaVersion !== 1 ||
    !text(s.runId, 100) ||
    !RUN_MODES.includes(s.mode) ||
    !['active', 'paused', 'waiting_limit', ...TERMINAL].includes(s.status) ||
    !['scan', 'confirm', 'repair', 'verify'].includes(s.phase) ||
    !Array.isArray(s.jobs) ||
    s.jobs.length > 20000 ||
    !Array.isArray(s.findings) ||
    s.findings.length > MAX_FINDINGS ||
    !Array.isArray(s.events) ||
    s.events.length > 200 ||
    !Array.isArray(s.areas) ||
    !s.areas.length ||
    !integer(s.calls, 0, 10000) ||
    !integer(s.pass, 1, 20) ||
    !integer(s.cleanPasses, 0, 10)
  )
    throw Error('Invalid state/schema');
  if (
    !s.policy ||
    !integer(s.policy.maxCalls, 0, 10000) ||
    !integer(s.policy.maxPasses, 1, 20) ||
    !integer(s.policy.cleanPasses, 1, 10) ||
    !integer(s.policy.maxRepairAttempts, 1, 5) ||
    typeof s.policy.autoRepair !== 'boolean'
  )
    throw Error('Invalid state policy');
  if (
    s.project &&
    (typeof s.project.root !== 'string' ||
      s.project.root.length > 3000 ||
      typeof s.project.baseUrl !== 'string' ||
      s.project.baseUrl.length > 4000)
  )
    throw Error('Invalid project context');
  if (!s.demo || !Array.isArray(s.demo.fixed) || s.demo.fixed.length > 5000 || s.demo.fixed.some(k => !text(k, 200)))
    throw Error('Invalid demo state');
  if (
    s.areas.length > 100 ||
    s.areas.some(
      a => !text(a.id, 100) || !text(a.label, 200) || (a.risk && !['low', 'medium', 'high'].includes(a.risk)),
    )
  )
    throw Error('Invalid coverage state');
  if (
    s.events.some(
      e =>
        !text(e.message, 10000) ||
        !Number.isFinite(Date.parse(e.at)) ||
        !['info', 'success', 'warning', 'finding'].includes(e.type),
    )
  )
    throw Error('Invalid event state');
  if (
    s.decisions &&
    (!Array.isArray(s.decisions) ||
      s.decisions.length > 200 ||
      s.decisions.some(
        d =>
          !text(d.topic, 160) ||
          !text(d.rule, 2000) ||
          !text(d.source, 300) ||
          !text(d.scope, 100) ||
          typeof d.active !== 'boolean',
      ))
  )
    throw Error('Invalid decision state');
  for (const j of s.jobs)
    if (
      !text(j.id, 200) ||
      !['scan', 'confirm', 'repair', 'verify', 'reconcile'].includes(j.kind) ||
      !JOB_STATUSES.includes(j.status) ||
      !text(j.areaId, 100) ||
      !text(j.label, 300) ||
      !integer(j.attempts, 0, 10000) ||
      !integer(j.pass, 1, 20)
    )
      throw Error('Invalid job status/schema');
  if (new Set(s.jobs.map(j => j.id)).size !== s.jobs.length) throw Error('Duplicate job IDs');
  for (const f of s.findings) {
    validateFinding(f);
    if (
      f.verificationEvidence !== undefined &&
      (!Array.isArray(f.verificationEvidence) ||
        !f.verificationEvidence.length ||
        f.verificationEvidence.length > 100 ||
        f.verificationEvidence.some(e => !text(e)))
    )
      throw Error('Invalid verification evidence');
    if (!FINDING_STATUSES.includes(f.status) || !text(f.id, 500) || !integer(f.repairAttempts, 0, 100))
      throw Error('Invalid finding state');
  }
  if (s.status === 'waiting_limit' && !Number.isFinite(Date.parse(s.retryAt))) throw Error('Invalid quota timestamp');
  return s;
}
