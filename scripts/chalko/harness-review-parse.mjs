import { hash, reviewCoversAssignedPath, reviewPath } from './evidence.mjs';
import { parseContractVerdicts, contractFindings } from './contract.mjs';

const INCOMPLETE_LIMIT_CUE =
  /\b(?:could\s+not|cannot|can't|unable\s+to|failed\s+to|did\s+not|didn't|not\s+(?:open(?:ed)?|read|inspect(?:ed)?|review(?:ed)?|accessible|available)|unreadable|unreviewed|skipped|omitted|missing|inaccessible|truncated|partial\s+read)\b/i;

// A limit that a single located detail could not be confirmed ("the regex at page.html:462 could not be confirmed to contain U+FEFF")
// says the file was read; it is a stated uncertainty, not a file left unreviewed. Treating it as one made a complete review Blocked in a
// native A/B (2026-12-05). A note that also says something was not read, skipped, truncated or omitted still marks the file incomplete.
const DETAIL_LIMIT =
  /\b(?:could\s+not|cannot|can't|unable\s+to)\s+(?:be\s+)?(?:confirm|verif|determin|establish|tell|prove)\w*/i;
const READ_GAP =
  /\b(?:not\s+(?:open(?:ed)?|read|inspect(?:ed)?|review(?:ed)?|accessible|available)|unreadable|unreviewed|skipped|omitted|missing|inaccessible|truncated|partial\s+read|did\s+not\s+(?:open|read|inspect|review))\b/i;
export const detailLimit = value => DETAIL_LIMIT.test(value) && /\S:[1-9][0-9]*\b/.test(value) && !READ_GAP.test(value);
export function mentionsPath(text, path) {
  const normalized = String(text ?? '')
    .trimStart()
    .replaceAll('\\', '/');
  let index = 0;
  while ((index = normalized.indexOf(path, index)) >= 0) {
    let prefixStart = index;
    if (prefixStart >= 2 && normalized.slice(prefixStart - 2, prefixStart) === './') prefixStart -= 2;
    const before = prefixStart === 0 ? '' : normalized[prefixStart - 1];
    const afterIndex = index + path.length;
    const after = afterIndex === normalized.length ? '' : normalized[afterIndex];
    const afterNext = afterIndex + 1 >= normalized.length ? '' : normalized[afterIndex + 1];
    const validBefore = before === '' || /[\s:;,([)\]{}|\x60"'—–-]/.test(before);
    const validAfter =
      after === '' ||
      /[\s:;,([)\]{}|\x60"'—–?!]/.test(after) ||
      (after === '.' && (afterNext === '' || /\s/.test(afterNext)));
    if (validBefore && validAfter) return true;
    index += path.length;
  }
  return false;
}

export function parseReview(text, job, manifest, { checkLines = true } = {}) {
  const clean = text
    .trim()
    .replace(/^```(?:json)?\s*/, '')
    .replace(/\s*```$/, '');
  let data;
  try {
    data = JSON.parse(clean);
  } catch {
    throw Error('Agent review was not structured JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Agent review was not structured JSON');
  const unreviewed = data.unreviewed ?? [],
    limits = data.coverageLimits ?? [];
  if (!Array.isArray(unreviewed) || !Array.isArray(limits)) throw Error('Invalid review coverage limits');
  if (data.unreviewedFiles !== undefined && !Array.isArray(data.unreviewedFiles))
    throw Error('Invalid review coverage limits');
  const limitations = [...unreviewed, ...limits];
  if (limitations.some(v => typeof v !== 'string' || v.length > 4000)) throw Error('Invalid review coverage limits');
  if (!Array.isArray(data.reviewedFiles)) throw Error('Incomplete source review coverage');
  if (data.reviewedCriteria !== undefined && !Array.isArray(data.reviewedCriteria))
    throw Error('Invalid criteria review coverage');
  const reviewedFiles = data.reviewedFiles.map(reviewPath),
    criteria = (data.reviewedCriteria ?? []).map(reviewPath),
    unreviewedFiles = (data.unreviewedFiles ?? []).map(reviewPath);
  if (reviewedFiles.includes(null)) throw Error('Invalid source review coverage path');
  if (criteria.includes(null)) throw Error('Invalid criteria review coverage path');
  if (unreviewedFiles.includes(null)) throw Error('Invalid source review coverage path');
  const assigned = [...job.files, ...(job.criteriaFiles ?? [])];
  const checkedPaths = [...new Set([...assigned, ...reviewedFiles, ...criteria])];
  const startsWithAssigned = value => {
    const note = value
      .trimStart()
      .replace(/^[\x60"']/, '')
      .replaceAll('\\', '/')
      .replace(/^\.\//, '');
    return assigned.some(
      path =>
        note.startsWith(path) &&
        (note.length === path.length || /^[\s:;,([)\]{}|\x60"'—–]/.test(note.slice(path.length))),
    );
  };
  const unreviewedAssigned =
    unreviewedFiles.some(path => checkedPaths.includes(path)) ||
    unreviewed.some(value => checkedPaths.some(path => mentionsPath(value, path))) ||
    limits.some(
      value =>
        startsWithAssigned(value) ||
        (INCOMPLETE_LIMIT_CUE.test(value) &&
          !detailLimit(value) &&
          checkedPaths.some(path => mentionsPath(value, path))),
    );
  const review = { reviewedFiles, reviewedCriteria: criteria };
  if (
    !Array.isArray(data.findings) ||
    data.findings.length > 100 ||
    !job.files.every(f => reviewCoversAssignedPath(job, review, f)) ||
    unreviewedAssigned
  )
    throw Error('Incomplete source review coverage');
  if (
    job.reviewObjectives &&
    (!Array.isArray(data.reviewedObjectives) ||
      !job.reviewObjectives.every(objective => data.reviewedObjectives.includes(objective)))
  )
    throw Error('Incomplete architecture/security review objectives');
  const reviewedCriteria = (job.criteriaFiles ?? []).filter(p => reviewedFiles.includes(p) || criteria.includes(p));
  if (reviewedCriteria.length !== (job.criteriaFiles ?? []).length)
    throw Error('Incomplete acceptance criteria review coverage');
  const findings = data.findings.map(f => {
    const path = reviewPath(f?.path);
    if (
      !path ||
      !manifest.files.includes(path) ||
      !reviewedFiles.includes(path) ||
      !['low', 'medium', 'high', 'critical'].includes(f.severity) ||
      !Number.isInteger(f.line) ||
      f.line < 1 ||
      !['title', 'expected', 'actual'].every(
        k => typeof f[k] === 'string' && f[k].trim().length > 0 && f[k].length < 8000,
      ) ||
      !Array.isArray(f.reproduction) ||
      !f.reproduction.length ||
      !f.reproduction.every(x => typeof x === 'string' && x.trim().length > 0 && x.length < 8000) ||
      !Array.isArray(f.evidence) ||
      !f.evidence.length ||
      !f.evidence.every(x => typeof x === 'string' && x.trim().length > 0 && x.length < 8000)
    )
      throw Error('Finding lacks a reproducible location, behavior or evidence');
    // A reviewer can name the right defect with an invented line. Repairs and acceptance key on path:line, so a line past the end of the
    // current file is not a reproducible location; the review is rejected and re-run like any other unlocatable finding. Line 1 of an
    // empty file stays valid (a missing implementation). Checkpoints from before fileLineCounts skip the bound.
    const lines = checkLines ? manifest.fileLineCounts?.[path] : undefined;
    if (Number.isSafeInteger(lines) && f.line > Math.max(1, lines))
      throw Error('Finding line ' + f.line + ' is past the end of ' + path + ' (' + lines + ' lines)');
    const { line, title, severity, expected, actual, reproduction, evidence } = f;
    return {
      path,
      line,
      title,
      severity,
      expected,
      actual,
      reproduction,
      evidence,
      ...(typeof f.detail === 'string' ? { detail: f.detail.slice(0, 8000) } : {}),
      ...(typeof f.category === 'string' ? { category: f.category.slice(0, 120) } : {}),
      id: hash([path, line, title]).slice(0, 20),
      status: 'open',
      jobId: job.id,
      revision: manifest.revision,
    };
  });
  const contractVerdicts = parseContractVerdicts(data.contractVerdicts, job, manifest, reviewedFiles, {
    checkLines,
    reviewedCriteria,
  });
  return {
    findings: [...findings, ...contractFindings(job, contractVerdicts, manifest.revision)],
    ...(contractVerdicts ? { contractHash: job.contractHash, contractVerdicts } : {}),
    reviewedCriteria,
    reviewedFiles: reviewedFiles.filter(f => manifest.files.includes(f)),
    ...(data.unreviewedFiles !== undefined ? { unreviewedFiles } : {}),
    summary: String(data.summary || '').slice(0, 4000),
    coverageLimits: [...new Set(limitations)],
    reviewedObjectives: job.reviewObjectives ? data.reviewedObjectives : undefined,
    priorFindings: data.priorFindings,
  };
}
