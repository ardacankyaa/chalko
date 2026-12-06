import { readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { improvementStillProposed } from './improvement-policy.mjs';
import { hash } from './evidence.mjs';
import {
  readReviewCriteria,
  formatReviewCriteria,
  readScopeContext,
  formatScopeContext,
  reviewCriteriaFiles,
} from './context.mjs';
const text = (s, max = 4000) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const list = (a, max = 30) => Array.isArray(a) && a.length <= max && a.every(v => text(v));
const rank = p =>
  /\.(?:css|scss|sass|html|tsx|jsx|vue|svelte)$/.test(p) ? 0 : /^(?:web|src|app|pages)\//.test(p) ? 1 : 2;
/** Explicit metric-driven opportunities use a separate source-mapping scope and application ledger. */
export function visualDiagnosisScope(state, visual, opportunities) {
  const files = [...state.manifest.files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en')).slice(0, 24);
  if (opportunities) {
    if (visual.status !== 'passed' || !visual.record || !visual.review || !opportunities.length)
      throw Error('Current clean visual review with selected UI/UX opportunities required');
    const issues = opportunities.map(o => ({
      id: 'vo-' + hash([visual.record.scopeHash, o.id]).slice(0, 20),
      opportunityId: o.id,
      imageId: o.imageId,
      area: o.area,
      priority: o.priority,
      title: o.title,
      observation: o.observation,
      proposal: o.proposal,
      criterion: o.verification.criterion,
      check: o.verification.check,
    }));
    return {
      kind: 'opportunity',
      issues,
      files,
      scopeHash: hash({
        protocol: 'visual-opportunity-diagnosis-v1',
        revision: state.manifest.revision,
        visualScope: visual.record.scopeHash,
        visualLogHash: visual.record.logHash,
        visualReportHash: visual.review.reportHash,
        policy: state.manifest.policyHash,
        opportunities: opportunities.map(o => o.id),
      }),
    };
  }
  if (visual.status !== 'findings' || !visual.record || !visual.review?.findings?.length)
    throw Error('Current demonstrated visual findings required');
  const issues = visual.review.findings.map((finding, index) => ({
    ...finding,
    id: 'vf-' + hash([visual.record.scopeHash, index]).slice(0, 20),
  }));

  return {
    issues,
    files,
    scopeHash: hash({
      protocol: 'visual-diagnosis-v3',
      revision: state.manifest.revision,
      visualScope: visual.record.scopeHash,
      visualLogHash: visual.record.logHash,
      visualReportHash: visual.review.reportHash,
      settledIssuesHash: hash(issues),
      policy: state.manifest.policyHash,
      improveUX: state.options?.improveUX === true,
    }),
  };
}
export async function prepareVisualDiagnosis(state, visual, scope, instructions) {
  const criteria = await readReviewCriteria(state),
    context = await readScopeContext(state, { files: scope.files }, { maxBytes: 24000 });
  const task =
    scope.kind === 'opportunity'
      ? '\nRead-only UI/UX opportunity source mapping. Use the exact supplied issue.id as visualFindingId; opportunityId is metadata, not the mapping ID. Map the current source line where the stated proposal would apply, with a causal reason. Do not derive source locations from screenshot coordinates. Leave unmappable opportunities explicit. No writes or project-check execution.\nUI/UX opportunities: '
      : '\nRead-only visual source diagnosis. Examine all supplied visual issue IDs; do not turn screenshot coordinates into guessed source locations. If the source cause cannot be established, explicitly leave that issue unmapped. No writes or project-check execution.\nVisual findings: ';
  const prompt =
    instructions +
    formatReviewCriteria(criteria) +
    task +
    JSON.stringify(scope.issues) +
    '\nRequired criteria: ' +
    JSON.stringify(reviewCriteriaFiles(state.manifest)) +
    (visual.improvementExperiment
      ? '\nEntries with an improvementId are explicitly authorized improvement experiments. Other entries are demonstrated defects. Ground each issue in current source and preserve the original contracts and each improvement verification limit.'
      : '') +
    '\nRepository inventory: ' +
    state.manifest.digest +
    '\nCurrent selected source hashes: ' +
    JSON.stringify(Object.fromEntries(scope.files.map(p => [p, state.manifest.fileHashes[p]]))) +
    formatScopeContext(context);
  if (Buffer.byteLength(prompt) > 120000)
    throw Error('Complete diagnosis context exceeds the bounded prompt; no issue was dropped');
  return prompt;
}
async function anchoredSource(state, d) {
  if (
    !state.manifest.files.includes(d.path) ||
    (d.sourceHash !== undefined && (!text(d.sourceHash, 64) || d.sourceHash !== state.manifest.fileHashes[d.path])) ||
    !Number.isSafeInteger(d.line) ||
    d.line < 1 ||
    !text(d.anchor, 2000) ||
    d.anchor.trim().length < 8 ||
    /[\r\n]/.test(d.anchor)
  )
    throw Error('Invalid or stale source diagnosis location');
  const root = await realpath(state.root),
    file = resolve(root, d.path),
    rel = relative(root, file);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    throw Error('Source diagnosis escaped the repository');
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile() || info.size > 8 * 1024 * 1024 || (await realpath(file)) !== file)
    throw Error('Invalid source diagnosis file');
  const bytes = await readFile(file);
  if (
    createHash('sha256').update(bytes).digest('hex') !== state.manifest.fileHashes[d.path] ||
    (await realpath(file)) !== file
  )
    throw Error('Source changed while grounding visual diagnosis');
  const source = bytes.toString('utf8'),
    lines = source.split(/\r?\n/);
  let verifiedLine = d.line,
    method = 'exact-line';
  if (typeof lines[d.line - 1] !== 'string' || !lines[d.line - 1].includes(d.anchor)) {
    // Provider line counting is not authoritative. Derive a position only from
    // an explicitly attested current hash and a single exact anchor occurrence.
    // No nearest-line, whitespace, fuzzy or cross-file matching is permitted.
    const first = source.indexOf(d.anchor);
    if (d.sourceHash !== state.manifest.fileHashes[d.path] || first < 0)
      throw Error(
        'Source diagnosis anchor does not exist at the claimed line without unique hash-attested source evidence',
      );
    if (source.indexOf(d.anchor, first + 1) !== -1)
      throw Error('Ambiguous source diagnosis anchor cannot determine a verified line');
    verifiedLine = source.slice(0, first).split(/\r?\n/).length;
    method = 'unique-anchor';
  }
  return { method, reportedLine: d.line, verifiedLine, sourceHash: state.manifest.fileHashes[d.path] };
}
export async function parseVisualDiagnosis(raw, { state, visual, protectedPaths, log, logHash, opportunities }) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 262144) throw Error('Invalid visual diagnosis size');
  const data = JSON.parse(
    raw
      .trim()
      .replace(/^\x60{3}(?:json)?\s*/, '')
      .replace(/\s*\x60{3}$/, ''),
  );
  const scope = visualDiagnosisScope(state, visual, opportunities),
    issues = new Map(scope.issues.map(i => [i.id, i])),
    seen = new Set(),
    protectedSet = new Set(protectedPaths);
  if (
    data &&
    Array.isArray(data.diagnoses) &&
    Array.isArray(data.unmapped) &&
    data.diagnoses.length + data.unmapped.length !== issues.size
  )
    throw Error(
      'Visual diagnosis entries do not match the supplied issues (' +
        (data.diagnoses.length + data.unmapped.length) +
        ' for ' +
        issues.size +
        ')',
    );
  if (
    !data ||
    !Array.isArray(data.diagnoses) ||
    !Array.isArray(data.unmapped) ||
    data.diagnoses.length + data.unmapped.length !== issues.size ||
    !text(data.summary) ||
    !Array.isArray(data.reviewedFiles) ||
    data.reviewedFiles.some(p => !state.manifest.files.includes(p)) ||
    new Set(data.reviewedFiles).size !== data.reviewedFiles.length ||
    !Array.isArray(data.reviewedCriteria ?? []) ||
    !reviewCriteriaFiles(state.manifest).every(
      p => data.reviewedFiles.includes(p) || (data.reviewedCriteria ?? []).includes(p),
    )
  )
    throw Error('Incomplete visual diagnosis coverage or required criteria');
  const take = item => {
    if (!item || !issues.has(item.visualFindingId) || seen.has(item.visualFindingId))
      throw Error('Missing, duplicate or foreign visual diagnosis ID');
    seen.add(item.visualFindingId);
    return issues.get(item.visualFindingId);
  };
  const findings = [];
  for (const d of data.diagnoses) {
    const issue = take(d);
    if (
      !data.reviewedFiles.includes(d.path) ||
      protectedSet.has(d.path) ||
      !text(d.reason) ||
      !list(d.reproduction, 20) ||
      !d.reproduction.length ||
      !list(d.evidence, 20) ||
      !d.evidence.length
    )
      throw Error('Visual diagnosis lacks permitted causal source evidence');
    const sourceLocation = await anchoredSource(state, d),
      line = sourceLocation.verifiedLine;
    if (scope.kind === 'opportunity') {
      findings.push({
        id: 'uiux:' + hash([issue.opportunityId, visual.record.scopeHash, d.path, line]).slice(0, 24),
        origin: 'uiux',
        opportunityId: issue.opportunityId,
        visualFindingId: issue.id,
        visualScopeHash: visual.record.scopeHash,
        viewId: issue.imageId,
        area: issue.area,
        title: issue.title,
        severity: issue.priority,
        path: d.path,
        line,
        sourceHash: state.manifest.fileHashes[d.path],
        sourceAnchor: d.anchor,
        sourceLocation,
        diagnosisLog: log,
        diagnosisLogHash: logHash,
        visualLog: visual.record.log,
        visualLogHash: visual.record.logHash,
        expected: 'Optional UI/UX proposal: ' + issue.proposal + ' Acceptance criterion: ' + issue.criterion,
        actual: issue.observation + ' Source mapping: ' + d.reason,
        reproduction: [...d.reproduction],
        evidence: [
          ...d.evidence,
          'Visual report: ' + visual.record.log + ' sha256 ' + visual.record.logHash,
          'Source anchor: ' + d.anchor,
          'Host-verified source line: ' +
            line +
            '; provider-reported line: ' +
            d.line +
            '; location method: ' +
            sourceLocation.method,
          'Diagnosis: ' + log + ' sha256 ' + logHash,
        ],
        status: 'open',
        jobId: 'visual-diagnosis',
        revision: state.manifest.revision,
      });
      continue;
    }
    const visualProof = issue.findingEvidence ?? visual.record;
    findings.push({
      id:
        'visual:' +
        hash([
          hash(state.manifest.visualReview),
          issue.imageId,
          issue.dimension,
          issue.title,
          issue.expected,
          issue.actual,
          d.path,
          line,
        ]).slice(0, 24),
      origin: 'visual',
      ...(issue.improvementId
        ? {
            improvementId: issue.improvementId,
            improvementKey: issue.improvementKey,
            improvementCheckId: issue.improvementCheckId,
            improvementVerification: issue.verification,
            verifiedBenefit: false,
          }
        : {}),
      visualFindingId: issue.id,
      visualScopeHash: visual.record.scopeHash,
      visualPolicyHash: hash(state.manifest.visualReview),
      viewId: issue.imageId,
      dimension: issue.dimension,
      ...(issue.region ? { region: issue.region } : {}),
      ...(issue.criterion ? { criterion: issue.criterion } : {}),
      ...(issue.userImpact ? { userImpact: issue.userImpact } : {}),
      ...(issue.structuralRevision ? { structuralRevision: issue.structuralRevision } : {}),
      title: issue.title,
      severity: issue.severity,
      path: d.path,
      line,
      sourceHash: state.manifest.fileHashes[d.path],
      sourceAnchor: d.anchor,
      sourceLocation,
      diagnosisLog: log,
      diagnosisLogHash: logHash,
      visualLog: visualProof.log,
      visualLogHash: visualProof.logHash,
      expected: issue.expected,
      actual: issue.actual + ' Source diagnosis: ' + d.reason,
      reproduction: [...issue.reproduction, ...d.reproduction],
      evidence: [
        ...d.evidence,
        'Visual finding report: ' + visualProof.log + ' sha256 ' + visualProof.logHash,
        ...(visualProof.logHash !== visual.record.logHash
          ? ['Current visual settlement: ' + visual.record.log + ' sha256 ' + visual.record.logHash]
          : []),
        'Source anchor: ' + d.anchor,
        'Host-verified source line: ' +
          line +
          '; provider-reported line: ' +
          d.line +
          '; location method: ' +
          sourceLocation.method,
        'Diagnosis: ' + log + ' sha256 ' + logHash,
      ],
      status: 'open',
      jobId: 'visual-diagnosis',
      revision: state.manifest.revision,
    });
  }
  const unmapped = data.unmapped.map(d => {
    const issue = take(d);
    if (!text(d.reason)) throw Error('Unmapped visual issue needs an explicit reason');
    return {
      visualFindingId: d.visualFindingId,
      ...(issue.opportunityId ? { opportunityId: issue.opportunityId } : {}),
      imageId: issue.imageId,
      title: issue.title,
      reason: d.reason,
    };
  });
  return {
    findings,
    unmapped,
    reviewedFiles: [...data.reviewedFiles],
    reviewedCriteria: [...(data.reviewedCriteria ?? [])],
    summary: data.summary,
    reportHash: hash(raw),
  };
}
export async function readVisualDiagnosis(state, visual, protectedPaths, isValidLog, opportunities) {
  const scope = visualDiagnosisScope(state, visual, opportunities),
    record = state.visualDiagnoses?.filter(r => r.scopeHash === scope.scopeHash).at(-1);
  if (!record) return null;
  try {
    if (record.status !== 'completed' || record.revision !== state.manifest.revision || !(await isValidLog(record)))
      return null;
    const raw = JSON.parse(await readFile(join(state.root, record.log), 'utf8'));
    if (raw.status !== 'completed') return null;
    const parsed = await parseVisualDiagnosis(raw.text, {
      state,
      visual,
      protectedPaths,
      log: record.log,
      logHash: record.logHash,
      opportunities,
    });
    return JSON.stringify(parsed) === JSON.stringify(record.parsed) ? { record, parsed } : null;
  } catch {
    return null;
  }
}
export function canResolveVisualFinding(visual, finding) {
  // Exceptions may allow verification, but they do not demonstrate the mapped defect was fixed.
  return (
    visual.status === 'passed' &&
    (visual.review?.rawStatus ?? visual.status) === 'passed' &&
    !visual.review?.setAside?.some(f => f.imageId === finding.viewId && f.dimension === finding.dimension)
  );
}
export function resolveVisualCandidates(state, visual) {
  if (!visual.record || !visual.review) return;
  for (const f of state.findings.filter(
    f =>
      f.origin === 'visual' &&
      f.status !== 'resolved' &&
      f.visualPolicyHash === hash(state.manifest.visualReview) &&
      state.manifest.visualReview.views.includes(f.viewId),
  )) {
    if (!canResolveVisualFinding(visual, f)) continue;
    if (f.improvementId && (f.revision === state.revision || improvementStillProposed(f, visual.review))) continue;
    if (
      f.improvementId &&
      f.improvementVerification?.method === 'interaction-test' &&
      !visual.capture?.interactionChecks?.some(
        c =>
          c.id === f.improvementCheckId &&
          c.sourceRevision === state.revision &&
          c.criterion === f.improvementVerification.criterion &&
          c.passed === true,
      )
    )
      continue;
    f.status = 'resolved';
    if (f.improvementId)
      f.improvementResolutionScope =
        f.improvementVerification?.method === 'interaction-test'
          ? 'Current source, configured checks, fresh static views and matching actual browser journey; user benefit remains unmeasured.'
          : 'Current source review, configured checks and fresh static views; actual user benefit remains unmeasured.';
    f.visualResolvedBy = {
      revision: state.revision,
      scopeHash: visual.record.scopeHash,
      log: visual.record.log,
      logHash: visual.record.logHash,
    };
  }
}
