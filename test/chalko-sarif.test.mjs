import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findingsToSarif,
  taskFindingsToSarif,
  severityToSarifLevel,
  SARIF_SCHEMA,
  SARIF_VERSION,
} from '../scripts/chalko/sarif.mjs';
import { SECURITY_RULES } from '../scripts/chalko/security-scan.mjs';

test('severityToSarifLevel maps CHALKO severities to valid SARIF 2.1.0 levels', () => {
  assert.equal(severityToSarifLevel('critical'), 'error');
  assert.equal(severityToSarifLevel('high'), 'error');
  assert.equal(severityToSarifLevel('medium'), 'warning');
  assert.equal(severityToSarifLevel('low'), 'note');
  assert.equal(severityToSarifLevel('unknown'), 'warning');
});

test('findingsToSarif emits valid SARIF 2.1.0 schema, normalized URIs, fingerprints, and redacted secret output', () => {
  const secret = 'SuperSecret' + 'TokenValue987654';
  const sarif = findingsToSarif({
    rules: SECURITY_RULES,
    findings: [
      {
        ruleId: 'VYR-SEC-002',
        pack: 'secrets',
        severity: 'critical',
        confidence: 'high',
        title: 'Provider credential or API token prefix detected',
        path: '.\\src\\config\\keys.mjs',
        line: 12,
        evidence: '[REDACTED:28ch] ' + secret,
        inTestFixture: false,
      },
      {
        ruleId: 'VYR-RUN-002',
        pack: 'runtime-hardening',
        severity: 'medium',
        confidence: 'medium',
        title: 'Unsanitized DOM HTML injection sink',
        path: 'web/render.js',
        line: 7,
        evidence: 'HTML DOM sink without visible sanitization/escaping',
        inTestFixture: false,
      },
    ],
  });
  assert.equal(sarif.$schema, SARIF_SCHEMA);
  assert.equal(sarif.version, SARIF_VERSION);
  assert.equal(sarif.runs.length, 1);
  const run = sarif.runs[0];
  assert.equal(run.tool.driver.name, 'CHALKO');
  assert.ok(run.tool.driver.rules.some(r => r.id === 'VYR-SEC-002'));
  assert.equal(run.results.length, 2);
  const secResult = run.results[0];
  assert.equal(secResult.ruleId, 'VYR-SEC-002');
  assert.equal(secResult.level, 'error');
  assert.equal(secResult.locations[0].physicalLocation.artifactLocation.uri, 'src/config/keys.mjs');
  assert.equal(secResult.locations[0].physicalLocation.region.startLine, 12);
  assert.match(secResult.partialFingerprints.primaryLocationLineHash, /^[a-f0-9]{64}$/);
  assert.equal(run.results[1].level, 'warning');
  assert.ok(!JSON.stringify(sarif).includes(secret), 'raw secret token value must never leak into SARIF');
});

test('taskFindingsToSarif converts checkpoint findings safely', () => {
  const sarif = taskFindingsToSarif({
    findings: [
      { id: 'check:test', severity: 'high', title: 'test failed', detail: '1 case failed', path: 'test/app.test.mjs' },
      {
        id: 'V1',
        origin: 'visual',
        severity: 'medium',
        title: 'Contrast low',
        actual: 'contrast ratio 2.8',
        path: 'web/index.html',
        line: 18,
      },
    ],
  });
  assert.equal(sarif.runs[0].results.length, 2);
  assert.equal(sarif.runs[0].results[0].ruleId, 'CHALKO-CHECK');
  assert.equal(sarif.runs[0].results[1].ruleId, 'CHALKO-VISUAL');
  assert.equal(sarif.runs[0].results[1].level, 'warning');
});

test('findingsToSarif redacts VYR-SEC-* findings even when pack metadata is omitted or renamed', () => {
  const leaked = 'RawSecretValue987654321';
  const sarif = findingsToSarif({
    findings: [
      { ruleId: 'VYR-SEC-003', severity: 'high', title: 'Hardcoded secret', path: 'cfg.js', line: 3, evidence: leaked },
    ],
  });
  assert.ok(!JSON.stringify(sarif).includes(leaked));
  assert.match(sarif.runs[0].results[0].message.text, /\[REDACTED/);
});
