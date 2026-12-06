import { hash } from './evidence.mjs';

export const OBSERVE_REQUIREMENTS = Object.freeze(['ui', 'visualReview', 'journeys', 'tests']);
const ID_RE = /^[a-zA-Z0-9:_-]{1,60}$/;
const GLOB_RE = /^[^\x00-\x1f\x7f\\]{1,200}$/;

const validGlob = g =>
  typeof g === 'string' &&
  GLOB_RE.test(g.trim()) &&
  !g.trim().startsWith('/') &&
  !/^[a-z]:/i.test(g.trim()) &&
  !g
    .trim()
    .split('/')
    .some(s => s === '..');

/** Validates optional `observe` rules in `chalko.config.json`. Accepts a single rule or an array of 1..8 rules. */
export function parseObserveConfig(raw) {
  if (raw === undefined) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length || list.length > 8) throw Error('Invalid observe config: expected 1-8 rule entries');
  const seenIds = new Set();
  return list.map((rule, idx) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw Error('Invalid observe rule at index ' + idx);
    const extra = Object.keys(rule).filter(k => !['id', 'match', 'require', 'note'].includes(k));
    if (extra.length) throw Error('Unknown observe rule key: ' + extra[0]);
    const id = rule.id !== undefined ? rule.id : 'observe-' + (idx + 1);
    if (typeof id !== 'string' || !ID_RE.test(id) || seenIds.has(id))
      throw Error('Observe rule id must be unique and match [a-zA-Z0-9:_-]{1,60}');
    seenIds.add(id);
    const matchList = Array.isArray(rule.match) ? rule.match : [rule.match];
    if (!matchList.length || matchList.length > 8 || !matchList.every(validGlob))
      throw Error('Observe rule ' + id + ' requires 1-8 valid relative POSIX glob patterns in match');
    const match = matchList.map(g => g.trim().replace(/^\.\//, ''));
    if (
      !Array.isArray(rule.require) ||
      !rule.require.length ||
      rule.require.length > OBSERVE_REQUIREMENTS.length ||
      rule.require.some(r => !OBSERVE_REQUIREMENTS.includes(r))
    )
      throw Error('Observe rule ' + id + ' require must use: ' + OBSERVE_REQUIREMENTS.join(', '));
    const require = [...new Set(rule.require)];
    let note;
    if (rule.note !== undefined) {
      if (
        typeof rule.note !== 'string' ||
        !rule.note.trim() ||
        rule.note.length > 240 ||
        /[\x00-\x1f\x7f]/.test(rule.note)
      )
        throw Error('Observe rule ' + id + ' note must be a short single-line string');
      note = rule.note.trim();
    }
    return { id, match, require, ...(note ? { note } : {}) };
  });
}

/** Linear-time matcher for bounded POSIX path globs (`**`, `*`, `?`). */
export function matchGlobPath(filePath, pattern) {
  const norm = String(filePath ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  const pat = String(pattern ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  if (!norm || !pat) return false;
  let re = '^';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.+/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re).test(norm);
}

const isCurrentPass = c =>
  Boolean(c && c.current && c.evidence && c.evidence.status === 'passed' && c.evidence.exitCode === 0);

function checkRequirement(req, { report, manifest }) {
  const checks = report?.checks ?? [];
  if (req === 'ui') {
    const uiCheck = checks.find(c => c.id === 'runtime-ui') ?? checks.find(c => c.id === 'chalko:ui');
    if (isCurrentPass(uiCheck)) return null;
    if (!uiCheck) return 'ui (no chalko:ui or runtime-ui check configured)';
    return 'ui (' + (uiCheck.current ? uiCheck.evidence?.status || 'not run' : 'stale/not current') + ')';
  }
  if (req === 'visualReview') {
    if (!manifest?.visualReview || !report?.visualReview?.configured) return 'visualReview (not configured)';
    if (report.visualReview.status === 'passed') return null;
    return 'visualReview (' + (report.visualReview.status || 'not passed') + ')';
  }
  if (req === 'journeys') {
    const visChecks = report?.visualReview?.interactionEvidence?.checks ?? [];
    const rawChecks = report?.scopeCoverage?.uiInteractionChecks ?? [];
    const journeys = visChecks.length ? visChecks : rawChecks;
    if (journeys.length > 0 && journeys.every(j => j.passed === true)) return null;
    if (!journeys.length) return 'journeys (no checks/added/*.journey.json verified)';
    return 'journeys (' + journeys.filter(j => !j.passed).length + ' failed)';
  }
  if (req === 'tests') {
    const nonUi = checks.filter(
      c => c.required !== false && !['chalko:ui', 'runtime-ui', 'chalko:security'].includes(c.id),
    );
    if (!nonUi.length) return 'tests (no required test/verification check configured)';
    if (!nonUi.every(isCurrentPass)) return 'tests (required non-UI check not currently passing)';
    if (report?.gateRegression?.status === 'missing') return 'tests (changed behavior lacks regression coverage)';
    return null;
  }
  return null;
}

/** Evaluates configured `observe` rules strictly read-only. Never blocks stops or modifies Verified verdicts. */
export function evaluateObserveRules(
  rules,
  { changedFiles = null, inventoryFiles = [], report = null, manifest = null } = {},
) {
  const list = Array.isArray(rules) ? rules : [];
  if (!list.length) return null;
  const scope = changedFiles !== null ? 'session' : 'inventory';
  const candidates = (changedFiles !== null ? [...changedFiles] : inventoryFiles).filter(f => typeof f === 'string');
  const triggered = [];
  for (const rule of list) {
    const matchedFiles = candidates.filter(file => rule.match.some(pat => matchGlobPath(file, pat)));
    if (!matchedFiles.length) continue;
    const missing = [];
    const details = [];
    for (const req of rule.require) {
      const gap = checkRequirement(req, { report, manifest });
      if (gap) {
        missing.push(req);
        details.push(gap);
      }
    }
    if (!missing.length) continue;
    triggered.push({
      id: rule.id,
      match: rule.match,
      matchedFiles: matchedFiles.slice(0, 20),
      missing,
      wouldBlockReason:
        'Matched ' +
        matchedFiles.length +
        ' ' +
        (scope === 'session' ? 'changed' : 'inventoried') +
        ' file(s) but missing: ' +
        details.join('; ') +
        '.',
      ...(rule.note ? { note: rule.note } : {}),
    });
  }
  return {
    schema: 1,
    mode: 'observe',
    scope,
    evaluated: list.length,
    policyHash: hash(list),
    triggered,
  };
}
