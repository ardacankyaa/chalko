import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SECURITY_CHECK_ID,
  SECURITY_PACKS,
  parseSecurityScanConfig,
  builtInSecurityCheck,
} from '../scripts/chalko/security-scan.mjs';
import { discover } from '../scripts/chalko/discovery.mjs';
import { projectReadiness, planHooks } from '../scripts/chalko/hooks.mjs';
import { main } from '../scripts/chalko.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';

async function mk(t, name = 'chalko-sec-chk-') {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('securityScan is off by default and strictly validates config options', async t => {
  assert.equal(parseSecurityScanConfig(undefined), null);
  assert.equal(parseSecurityScanConfig(false), false);
  assert.deepEqual(parseSecurityScanConfig(true), { failOn: 'high', packs: [...SECURITY_PACKS], includeTests: false });
  assert.deepEqual(parseSecurityScanConfig({}), { failOn: 'high', packs: [...SECURITY_PACKS], includeTests: false });
  assert.deepEqual(parseSecurityScanConfig({ failOn: 'medium', packs: ['secrets'], includeTests: true }), {
    failOn: 'medium',
    packs: ['secrets'],
    includeTests: true,
  });

  for (const bad of [
    null,
    'yes',
    123,
    [],
    { extra: 1 },
    { failOn: 'none' },
    { failOn: 'extreme' },
    { packs: [] },
    { packs: ['unknown'] },
    { packs: ['secrets', 'secrets'] },
    { includeTests: 'yes' },
  ]) {
    assert.throws(() => parseSecurityScanConfig(bad), /Invalid securityScan config/, JSON.stringify(bad));
  }

  const dir = await mk(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(dir, 'app.js'), 'export const a = 1;\n');
  assert.equal(builtInSecurityCheck({ root: dir, checks: [] }, {}), null);
  assert.equal(builtInSecurityCheck({ root: dir, checks: [] }, { securityScan: false }), null);
  assert.equal(
    (await discover(dir)).checks.some(c => c.id === SECURITY_CHECK_ID),
    false,
  );

  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ securityScan: { failOn: 'none' } }));
  await assert.rejects(() => discover(dir), /Invalid securityScan config/);
});

test('explicit check id chalko:security overrides built-in check', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(dir, 'app.js'), 'export const a = 1;\n');
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      securityScan: true,
      checks: [{ id: 'chalko:security', command: ['node', '-e', '0'] }],
    }),
  );
  const manifest = await discover(dir);
  const matching = manifest.checks.filter(c => c.id === SECURITY_CHECK_ID);
  assert.equal(matching.length, 1);
  assert.deepEqual(matching[0].command, ['node', '-e', '0']);
  const plans = await planHooks({ root: dir, harness: 'claude', options: { trustChecks: true } });
  assert.equal(
    plans[0].allow.some(r => r.includes('scan .')),
    false,
  );
});

test('custom securityScan object options drive command flags and test-directory scanning', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await mkdir(join(dir, 'test'), { recursive: true });
  await writeFile(join(dir, 'test', 'sample.test.js'), 'export const bad = ' + 'ev' + 'al("1");\n');
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      securityScan: { failOn: 'low', packs: ['secrets', 'runtime-hardening'], includeTests: true },
    }),
  );
  const manifest = await discover(dir);
  const sec = manifest.checks.find(c => c.id === SECURITY_CHECK_ID);
  assert.ok(sec);
  assert.deepEqual(sec.command.slice(2), [
    'scan',
    '.',
    '--fail-on',
    'low',
    '--pack',
    'secrets',
    '--pack',
    'runtime-hardening',
    '--include-tests',
  ]);

  const logs = [];
  t.mock.method(console, 'log', v => logs.push(v));
  const exit = await main(['audit', dir, '--checks-only', '--trust-checks', '--json']);
  assert.equal(exit, 2);
  const report = JSON.parse(logs.at(-1));
  const secCheck = report.checks.find(c => c.id === SECURITY_CHECK_ID);
  assert.equal(secCheck.evidence.status, 'failed');
});

test('opt-in securityScan runs chalko:security in audit/preflight/install-hooks and passes once remediated', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false, securityScan: true }));
  // Construct a dynamic eval pattern via concatenation so the tracked test file itself has 0 scan findings.
  const badCode = 'export function run(x) { return ' + 'ev' + 'al(x); }\n';
  await writeFile(join(dir, 'app.js'), badCode);

  const manifest = await discover(dir);
  const sec = manifest.checks.find(c => c.id === SECURITY_CHECK_ID);
  assert.ok(sec && sec.required && sec.builtIn);

  const readiness = await projectReadiness(dir, { options: { trustChecks: true }, harness: 'claude' });
  assert.ok(readiness.checks.some(c => c.id === SECURITY_CHECK_ID));
  const plans = await planHooks({ root: dir, harness: 'claude', options: { trustChecks: true } });
  assert.ok(plans[0].allow.some(r => r.includes('scan . --fail-on high')));

  const logs = [];
  t.mock.method(console, 'log', v => logs.push(v));
  const auditExit = await main(['audit', dir, '--checks-only', '--trust-checks', '--json']);
  assert.equal(auditExit, 2);
  const failedReport = JSON.parse(logs.at(-1));
  const secCheck = failedReport.checks.find(c => c.id === SECURITY_CHECK_ID);
  assert.equal(secCheck.evidence.status, 'failed');
  assert.equal(secCheck.evidence.exitCode, 2);
  assert.ok(failedReport.findings.some(f => f.id === 'check:chalko:security' && f.status === 'open'));

  // Remediate and re-run checks-only resume: chalko:security passes and resolves finding.
  await writeFile(join(dir, 'app.js'), 'export function run(x) { return String(x); }\n');
  logs.length = 0;
  const resumeExit = await main(['resume', dir, '--checks-only', '--trust-checks', '--json']);
  assert.equal(resumeExit, 2, 'still needs source review, so exit 2');
  const passedReport = JSON.parse(logs.at(-1));
  const passedSec = passedReport.checks.find(c => c.id === SECURITY_CHECK_ID);
  assert.equal(passedSec.evidence.status, 'passed');
  assert.equal(passedSec.evidence.exitCode, 0);
  assert.ok(passedReport.findings.some(f => f.id === 'check:chalko:security' && f.status === 'resolved'));
});

test('Stop-hook gate runs chalko:security when enabled and pins securityScan against mid-session removal', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false, securityScan: true }));
  await writeFile(join(dir, 'app.js'), 'export function run(x) { return ' + 'ev' + 'al(x); }\n');

  const options = { trustChecks: true, checksOnly: true, requireTests: false };
  const first = await runGate({
    harness: 'claude',
    input: { session_id: 'sec-s1', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    root: dir,
    options,
    deps: { env: {} },
  });
  assert.equal(first.output.decision, 'block', JSON.stringify(first));
  assert.match(first.reason, /chalko:security/);

  // Attempting to disable securityScan mid-session is blocked by the policy pin.
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false, securityScan: false }));
  const tampered = await runGate({
    harness: 'claude',
    input: { session_id: 'sec-s1', cwd: dir, hook_event_name: 'Stop', stop_hook_active: true },
    root: dir,
    options,
    deps: { env: {} },
  });
  assert.notEqual(tampered.output.decision, 'block');
  assert.match(tampered.message, /chalko\.config\.json changed during this agent session/);

  // Restore policy and fix finding -> gate allows stop with passing check.
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false, securityScan: true }));
  await writeFile(join(dir, 'app.js'), 'export function run(x) { return String(x); }\n');
  const clean = await runGate({
    harness: 'claude',
    input: { session_id: 'sec-s1', cwd: dir, hook_event_name: 'Stop', stop_hook_active: true },
    root: dir,
    options,
    deps: { env: {} },
  });
  assert.notEqual(clean.output.decision, 'block', JSON.stringify(clean));
  assert.match(clean.message, /2\/2 required checks pass/);
});

test('Stop-hook gate with requireTests:true does not report chalko:security as an opaque test runner in gate-report.md', async t => {
  const dir = await mk(t);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  await mkdir(join(dir, 'test'), { recursive: true });
  await writeFile(join(dir, 'app.mjs'), 'export const ok = 1;\n');
  await writeFile(
    join(dir, 'test', 'app.test.mjs'),
    'import test from "node:test"; import { ok } from "../app.mjs"; test("ok", () => { if (!ok) throw new Error(); });\n',
  );
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false, securityScan: true }));
  git('add', '.');
  git('commit', '-m', 'init');

  await writeFile(join(dir, 'app.mjs'), 'export const ok = 2;\n');
  await writeFile(
    join(dir, 'test', 'app.test.mjs'),
    'import test from "node:test"; import assert from "node:assert/strict"; import { ok } from "../app.mjs"; test("ok2", () => { assert.equal(ok, 2); });\n',
  );

  const res = await runGate({
    harness: 'claude',
    input: { session_id: 'sec-req-tests', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    root: dir,
    options: { trustChecks: true, checksOnly: true, requireTests: true },
    deps: { env: {} },
  });
  assert.notEqual(res.output.decision, 'block', JSON.stringify(res));
  const report = await readFile(join(dir, '.chalko', 'gate-report.md'), 'utf8');
  assert.doesNotMatch(report, /runs .* outside the repository/);
  assert.doesNotMatch(report, /chalko\.mjs/);
});
