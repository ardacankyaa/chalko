import { createHash } from 'node:crypto';
import {
  sanitizeReportPath,
  sanitizeScanReportField,
  stripUnsafeControlsAndWhitespace,
  truncateSafe,
} from './scan-sanitize.mjs';

export const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
export const SARIF_VERSION = '2.1.0';

const SEVERITY_LEVEL = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };

/** Map CHALKO severity levels to SARIF 2.1.0 notification levels. */
export function severityToSarifLevel(severity) {
  return SEVERITY_LEVEL[String(severity ?? 'medium').toLowerCase()] ?? 'warning';
}

function toPosixUri(uri) {
  const raw = String(uri ?? '')
    .replace(/^ +| +$/g, '')
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!raw || raw === '.') return 'repository';
  const parts = raw.split('/').filter(seg => seg && seg !== '.');
  if (!parts.length || parts.some(seg => seg === '..')) return 'repository';
  return sanitizeReportPath(parts.join('/')) || 'repository';
}

function formatReportingDescriptor(rule) {
  const level = severityToSarifLevel(rule.severity);
  const id = sanitizeScanReportField(rule.id);
  const name = sanitizeScanReportField(rule.title || rule.id);
  return {
    id,
    name,
    shortDescription: { text: name },
    ...(rule.description ? { fullDescription: { text: sanitizeScanReportField(rule.description) } } : {}),
    ...(rule.remediation ? { help: { text: sanitizeScanReportField(rule.remediation) } } : {}),
    defaultConfiguration: { level },
    properties: {
      ...(rule.pack ? { pack: sanitizeScanReportField(rule.pack) } : {}),
      ...(rule.severity ? { severity: sanitizeScanReportField(rule.severity) } : {}),
      ...(Array.isArray(rule.tags) && rule.tags.length ? { tags: rule.tags.map(t => sanitizeScanReportField(t)) } : {}),
    },
  };
}

function safeResultMessage(finding) {
  const parts = [];
  if (finding.title) parts.push(sanitizeScanReportField(finding.title));
  const normRuleId = stripUnsafeControlsAndWhitespace(finding.ruleId ?? '');
  const normPack = stripUnsafeControlsAndWhitespace(finding.pack ?? '').toLowerCase();
  const isSecretRule = normPack === 'secrets' || /^VYR-SEC-/i.test(normRuleId);
  if (isSecretRule) {
    const tag =
      /^\[REDACTED(?::[A-Za-z0-9_ -]{1,24})?\]/.exec(String(finding.evidence ?? ''))?.[0] ??
      '[REDACTED secret material]';
    parts.push(tag);
    return truncateSafe(parts.join(': ') || 'Secret finding', 1000);
  }
  const detail = finding.message || finding.actual || finding.detail || finding.evidence || '';
  const safeDetail = detail ? sanitizeScanReportField(detail, { maxLen: 1000 }) : '';
  if (safeDetail && safeDetail !== parts[0]) parts.push(safeDetail);
  return truncateSafe(parts.join(': ') || 'Security finding', 1000);
}

/** Convert CHALKO findings (scanner or task snapshot) into a deterministic SARIF 2.1.0 log object. */
export function findingsToSarif({
  toolName = 'CHALKO',
  toolVersion = '1.0.0',
  informationUri = null,
  rules = [],
  findings = [],
  limits = [],
} = {}) {
  const descriptorMap = new Map();
  for (const rule of rules) {
    if (rule?.id) {
      const desc = formatReportingDescriptor(rule);
      if (!descriptorMap.has(desc.id)) descriptorMap.set(desc.id, desc);
    }
  }
  const results = [];
  for (const finding of findings ?? []) {
    const ruleId = sanitizeScanReportField(finding.ruleId || finding.id || 'CHALKO-FINDING');
    if (!descriptorMap.has(ruleId)) {
      descriptorMap.set(
        ruleId,
        formatReportingDescriptor({
          id: ruleId,
          title: finding.title || ruleId,
          pack: finding.pack,
          severity: finding.severity,
          description: finding.expected || finding.description,
          remediation: finding.remediation,
        }),
      );
    }
    const uri = toPosixUri(finding.path || finding.file || 'repository');
    const startLine = Number.isSafeInteger(finding.line) && finding.line > 0 ? finding.line : null;
    const startColumn = Number.isSafeInteger(finding.column) && finding.column > 0 ? finding.column : null;
    const locationHash = createHash('sha256')
      .update(JSON.stringify([ruleId, uri, startLine, startColumn]))
      .digest('hex');
    results.push({
      ruleId,
      level: severityToSarifLevel(finding.severity),
      message: { text: safeResultMessage(finding) },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri, uriBaseId: '%SRCROOT%' },
            ...(startLine ? { region: { startLine, ...(startColumn ? { startColumn } : {}) } } : {}),
          },
        },
      ],
      partialFingerprints: { primaryLocationLineHash: locationHash },
      properties: {
        ...(finding.pack ? { pack: sanitizeScanReportField(finding.pack) } : {}),
        ...(finding.severity ? { severity: sanitizeScanReportField(finding.severity) } : {}),
        ...(finding.confidence ? { confidence: sanitizeScanReportField(finding.confidence) } : {}),
        ...(typeof finding.inTestFixture === 'boolean' ? { inTestFixture: finding.inTestFixture } : {}),
      },
    });
  }
  const sanitizedLimits = Array.isArray(limits)
    ? limits
        .filter(l => l !== null && l !== undefined && String(l).trim())
        .map(l => sanitizeScanReportField(l, { maxLen: 1000 }))
    : [];
  const toolExecutionNotifications = sanitizedLimits.map((text, idx) => ({
    descriptor: { id: 'CHALKO-LIMIT-' + String(idx + 1).padStart(3, '0') },
    level: 'warning',
    message: { text },
  }));
  return {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: sanitizeScanReportField(toolName),
            version: sanitizeScanReportField(toolVersion),
            ...(informationUri ? { informationUri: sanitizeScanReportField(informationUri) } : {}),
            rules: [...descriptorMap.values()],
          },
        },
        originalUriBaseIds: {
          '%SRCROOT%': { description: { text: 'Scanned repository root' } },
        },
        invocations: [
          {
            executionSuccessful: sanitizedLimits.length === 0,
            ...(toolExecutionNotifications.length ? { toolExecutionNotifications } : {}),
          },
        ],
        results,
      },
    ],
  };
}

/** Convert findings stored in a CHALKO task checkpoint snapshot into SARIF 2.1.0. */
export function taskFindingsToSarif(snapshot, options = {}) {
  const list = Array.isArray(snapshot?.findings) ? snapshot.findings : [];
  const mapped = list.map(f => ({
    ruleId:
      f.ruleId ||
      (String(f.id ?? '').startsWith('check:')
        ? 'CHALKO-CHECK'
        : f.origin === 'visual'
          ? 'CHALKO-VISUAL'
          : 'CHALKO-REVIEW'),
    pack:
      f.origin === 'visual'
        ? 'visual-review'
        : String(f.id ?? '').startsWith('check:')
          ? 'required-check'
          : 'source-review',
    severity: f.severity || 'medium',
    title: f.title || f.id || 'CHALKO finding',
    message: f.actual || f.detail || f.title || '',
    path: f.path || 'repository',
    line: f.line,
  }));
  return findingsToSarif({ toolName: 'CHALKO', toolVersion: '1.0.0', findings: mapped, ...options });
}
