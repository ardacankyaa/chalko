import { sanitizeReportText } from './scan-sanitize.mjs';
import { failedCheckSummary } from './check-output.mjs';

const safe = (v, max = 300) => {
  const clean = sanitizeReportText(String(v ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
};

const shortHash = v => (typeof v === 'string' && v.length > 12 ? v.slice(0, 12) : v || 'unknown');

function formatModelsLine(report, state) {
  const opts = state?.options ?? {};
  const routing = report?.routing ?? {};
  const parts = [];
  const primaryAdapter = opts.adapter ?? routing.reviewer?.adapter;
  const primaryModel = routing.standard?.model ?? opts.models?.standard?.model;
  if (primaryAdapter) {
    parts.push('agent: `' + safe(primaryAdapter, 40) + (primaryModel ? '/' + safe(primaryModel, 80) : '') + '`');
  }
  if (routing.reviewer?.separate && routing.reviewer?.adapter) {
    const revModel = routing.reviewer.tiers?.standard?.model;
    parts.push('reviewer: `' + safe(routing.reviewer.adapter, 40) + (revModel ? '/' + safe(revModel, 80) : '') + '`');
  }
  if (routing.secondReviewer?.adapter) {
    const sModel = routing.secondReviewer.tiers?.standard?.model;
    parts.push(
      'second-review: `' + safe(routing.secondReviewer.adapter, 40) + (sModel ? '/' + safe(sModel, 80) : '') + '`',
    );
  }
  if (opts.visualReviewAdapter) {
    const vModel = opts.visualReviewModels?.standard?.model;
    parts.push(
      'visual-reviewer: `' + safe(opts.visualReviewAdapter, 40) + (vModel ? '/' + safe(vModel, 80) : '') + '`',
    );
  }
  return parts.length ? parts.join(' | ') : null;
}

/** Builds a concise, honest, shareable Markdown summary card from CHALKO status/gate reports. */
export function formatEvidenceCard(report, { state = null, observe = null, targetedVerification = null } = {}) {
  const gateStatus = report?.gate?.status ?? 'Unknown';
  const revision = shortHash(report?.gate?.revision);
  const lines = [
    '## CHALKO Evidence Card — **' + safe(gateStatus, 40) + '**',
    '',
    '- **Revision:** `' +
      safe(revision, 40) +
      '` | **Files:** ' +
      (report?.files ?? 0) +
      ' | **Source scopes:** ' +
      (report?.reviewedScopes ?? 0) +
      '/' +
      (report?.totalScopes ?? 0) +
      (report?.partialAudit ? ' `[PARTIAL AUDIT]`' : ''),
  ];
  const modelsLine = formatModelsLine(report, state);
  if (modelsLine) lines.push('- **Models:** ' + modelsLine);
  if (report?.stopReason && gateStatus !== 'Verified') {
    lines.push('- **Stop reason:** ' + safe(report.stopReason, 280));
  }

  lines.push('', '### Checks');
  const checks = report?.checks ?? [];
  if (!checks.length) {
    lines.push('- None configured (`checks: 0`).');
  } else {
    for (const c of checks) {
      const ev = c.evidence;
      let outcome = 'not run';
      if (ev) {
        if (!c.current) outcome = 'stale (`' + safe(ev.status, 32) + '`)';
        else if (ev.status === 'passed' && ev.exitCode === 0) outcome = 'passed (exit 0)';
        else if (ev.status === 'flaky')
          outcome =
            'flaky (failed exit ' +
            (ev.initialExitCode ?? '?') +
            ', passed exit ' +
            (ev.exitCode ?? 0) +
            ' on rerun — stable attempt-1 pass required)';
        else if (ev.status === 'blocked') outcome = 'blocked' + (ev.reason ? ' — ' + safe(ev.reason, 200) : '');
        else {
          const finding = (report?.findings ?? []).find(f => f.id === 'check:' + c.id && f.status === 'open');
          const rootCause =
            finding?.summary ?? (finding?.detail ? failedCheckSummary(c.id, finding.detail) : ev.reason);
          outcome =
            safe(ev.status || 'failed', 32) +
            (ev.exitCode !== null && ev.exitCode !== undefined ? ' (exit ' + ev.exitCode + ')' : '') +
            (rootCause ? ' — ' + safe(rootCause, 200) : '');
        }
      } else if (c.blockedReason) {
        outcome = 'blocked — ' + safe(c.blockedReason, 200);
      }
      lines.push('- `' + safe(c.id, 80) + '` (' + (c.required === false ? 'optional' : 'required') + '): ' + outcome);
    }
  }
  if (report?.unrunTestScripts?.length) {
    lines.push(
      '- Unconfigured `package.json` test scripts not run by gate: `' +
        report.unrunTestScripts.map(s => safe(s, 60)).join('`, `') +
        '`',
    );
  }

  lines.push('', '### Rendered UI, Seen Screens & User Flows');
  const uiCheck = checks.find(c => c.id === 'runtime-ui') ?? checks.find(c => c.id === 'chalko:ui');
  if (!uiCheck) {
    lines.push('- **Threshold UI check:** Not configured.');
  } else {
    const uiStatus =
      uiCheck.current && uiCheck.evidence?.status === 'passed' && uiCheck.evidence?.exitCode === 0
        ? 'passed'
        : uiCheck.evidence
          ? safe(uiCheck.evidence.status, 32) + (uiCheck.current ? '' : ' (stale)')
          : uiCheck.blockedReason
            ? 'blocked (' + safe(uiCheck.blockedReason, 160) + ')'
            : 'not run';
    const renderedList = report?.scopeCoverage?.uiRenderedViews ?? [];
    lines.push(
      '- **Threshold UI check (`' +
        safe(uiCheck.id, 40) +
        '`):** ' +
        uiStatus +
        (renderedList.length ? ' — rendered `' + renderedList.map(v => safe(v, 60)).join('`, `') + '`' : ''),
    );
  }
  const vis = report?.visualReview;
  if (!vis?.configured) {
    lines.push(
      '- **Visually reviewed screens/slides:** None — threshold layout/contrast checks do not prove visual hierarchy without a configured `visualReview`.',
    );
  } else {
    const receipts = vis.imageReceipts ?? [];
    const receiptLabels = receipts.length
      ? receipts.map(
          r => '`' + safe(r.id, 60) + '`' + (r.width && r.height ? ' (' + r.width + 'x' + r.height + ')' : ''),
        )
      : (vis.views ?? []).map(v => '`' + safe(v, 60) + '` (declared, not yet captured/verified)');
    lines.push(
      '- **Visually reviewed screens/slides (' +
        safe(vis.status, 32) +
        '):** ' +
        (receiptLabels.length ? receiptLabels.join(', ') : 'none') +
        (vis.verificationStage ? ' [' + safe(vis.verificationStage, 32) + ']' : ''),
    );
  }
  const journeys = vis?.interactionEvidence?.checks?.length
    ? vis.interactionEvidence.checks
    : (report?.scopeCoverage?.uiInteractionChecks ?? []);
  if (!journeys.length) {
    lines.push('- **Verified browser journeys (`*.journey.json`):** None executed (initial render only).');
  } else {
    lines.push(
      '- **Verified browser journeys (' +
        journeys.filter(j => j.passed).length +
        '/' +
        journeys.length +
        ' passed):** ' +
        journeys
          .map(
            j =>
              '`' +
              safe(j.id, 60) +
              '` ' +
              (j.passed ? 'passed' : 'failed') +
              (j.criterion ? ' ("' + safe(j.criterion, 100) + '")' : ''),
          )
          .join('; '),
    );
  }

  const accepted = new Set(report?.accepted ?? []);
  const openFindings = (report?.findings ?? []).filter(f => f.status !== 'resolved' && !accepted.has(f.id));
  const acceptedCount = (report?.findings ?? []).filter(f => f.status !== 'resolved' && accepted.has(f.id)).length;
  lines.push('', '### Open Findings (' + openFindings.length + ')');
  if (!openFindings.length) {
    lines.push('- None open' + (acceptedCount ? ' (' + acceptedCount + ' accepted once by operator).' : '.'));
  } else {
    for (const f of openFindings.slice(0, 10)) {
      const loc = f.path ? safe(f.path, 120) + (f.line ? ':' + f.line : '') : safe(f.viewId || f.id, 80);
      lines.push(
        '- **[' +
          safe(f.severity ?? 'unknown', 20) +
          ']** `' +
          loc +
          '` — ' +
          safe(f.title, 160) +
          (f.region ? ' *(region: ' + safe(f.region, 80) + ')*' : '') +
          (f.structuralRevision ? ' -> Structural revision: ' + safe(f.structuralRevision, 180) : ''),
      );
    }
    if (openFindings.length > 10) lines.push('- +' + (openFindings.length - 10) + ' additional open findings.');
    if (acceptedCount) lines.push('- +' + acceptedCount + ' finding(s) accepted once by operator.');
  }

  if (observe?.triggered?.length) {
    lines.push('', '### Observe Mode Preview (Non-Blocking)');
    for (const item of observe.triggered) {
      lines.push(
        '- Rule `' +
          safe(item.id, 60) +
          '` matched `' +
          item.matchedFiles
            .slice(0, 5)
            .map(f => safe(f, 80))
            .join('`, `') +
          (item.matchedFiles.length > 5 ? '` (+' + (item.matchedFiles.length - 5) + ' more)' : '`') +
          ' — would block if enforced: missing `' +
          item.missing.join('`, `') +
          '`' +
          (item.note ? ' (' + safe(item.note, 160) + ')' : ''),
      );
    }
  }

  if (targetedVerification?.checked > 0) {
    lines.push('', '### Targeted Stop-Hook Finding Verification');
    lines.push(
      '- Checked ' +
        targetedVerification.checked +
        ' weakly-evidenced source finding(s): ' +
        targetedVerification.confirmed.length +
        ' confirmed, ' +
        targetedVerification.rejected.length +
        ' rejected (filtered from retry loop, kept in report), ' +
        targetedVerification.uncertain.length +
        ' uncertain (kept conservatively).',
    );
  }

  const limits = [];
  if (state?.options?.checksOnly) {
    limits.push('`checks-only`: source code was not model-reviewed.');
  } else if (report?.scopeCoverage?.unreviewedScopes?.length) {
    limits.push(
      'Unreviewed scope(s) (' +
        report.scopeCoverage.unreviewedScopes.length +
        '/' +
        (report.scopeCoverage.totalScopes ?? report.totalScopes ?? 0) +
        '): ' +
        report.scopeCoverage.unreviewedScopes.map(s => '`' + safe(s.id, 60) + '`').join(', '),
    );
  }
  for (const c of report?.coverageLimits ?? []) {
    if (limits.length >= 6) break;
    const text = safe(c.limit, 220);
    if (!limits.includes(text)) limits.push(text);
  }
  lines.push('', '### Unreviewed Areas & Coverage Limits');
  if (!limits.length) {
    lines.push('- Declared checks and scopes covered on this revision (not a zero-defect guarantee).');
  } else {
    for (const l of limits.slice(0, 6)) lines.push('- ' + l);
  }

  return lines.join('\n');
}
