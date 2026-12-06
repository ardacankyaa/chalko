import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatScanText, parseScanArguments, scanRepositorySecurity } from '../scripts/chalko/security-scan.mjs';
import { findingsToSarif } from '../scripts/chalko/sarif.mjs';
import { isUnsafeControlCodePoint } from '../scripts/chalko/scan-sanitize.mjs';

const CLI = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));

function runCli(args) {
  try {
    return {
      code: 0,
      out: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', windowsHide: true }),
      err: '',
    };
  } catch (error) {
    return {
      code: error.status ?? 1,
      out: error.stdout ?? '',
      err: error.stderr ?? '',
    };
  }
}

async function mk(t, prefix = 'chalko-scan-') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function findUnsafeControls(text, { allowNewline = false } = {}) {
  const found = [];
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp === undefined) break;
    if (cp > 0xffff) i++;
    if (allowNewline && cp === 0x0a) continue;
    if (isUnsafeControlCodePoint(cp)) {
      found.push('U+' + cp.toString(16).toUpperCase().padStart(4, '0'));
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Secrets active in fixtures, skipped-file limits, SARIF invocations, --fail-on-limits
// ---------------------------------------------------------------------------
test('secrets in fixture paths stay active and fail --fail-on critical while non-secret fixtures remain suppressed', async t => {
  const dir = await mk(t, 'chalko-fixture-secret-');
  await mkdir(join(dir, 'src', 'fixtures'), { recursive: true });
  const fakeAws = 'AK' + 'IA' + 'IOSFODNN7EXAMPLE';
  await writeFile(join(dir, 'src', 'fixtures', 'real.js'), `export const key = "${fakeAws}";\n`, 'utf8');
  await writeFile(join(dir, 'src', 'fixtures', 'nonsecret.js'), 'export const x = e' + 'val("1+1");\n', 'utf8');

  const report = await scanRepositorySecurity(dir);
  const secFinding = report.findings.find(f => f.ruleId === 'VYR-SEC-002' && f.path === 'src/fixtures/real.js');
  assert.ok(secFinding, 'secrets finding in src/fixtures/real.js must remain active');
  assert.equal(secFinding.inTestFixture, true);
  assert.equal(
    report.findings.some(f => f.ruleId === 'VYR-RUN-001'),
    false,
    'non-secret fixture finding remains suppressed by default',
  );
  assert.equal(report.summary.activeTotal, 1);
  assert.equal(report.summary.testFixtureTotal, 2);
  assert.equal(report.summary.suppressedTestFixtures, 1);

  const cli = runCli(['scan', dir, '--fail-on', 'critical', '--json']);
  assert.equal(cli.code, 2, 'real secret in fixture path must fail --fail-on critical with exit 2');
});

test('skipped files emit explicit limits in JSON/text/SARIF invocations and --fail-on-limits fails with exit 2', async t => {
  const dir = await mk(t, 'chalko-scan-limits-');
  await writeFile(join(dir, 'small.js'), 'export const ok = 1;\n', 'utf8');
  // > 512 KiB JS file (skipped by readSafeFile maxFileBytes)
  await writeFile(join(dir, 'oversized.js'), 'export const big = "' + 'a'.repeat(520 * 1024) + '";\n', 'utf8');
  // Hardlinked file (skipped by readSafeFile nlink !== 1)
  await writeFile(join(dir, 'orig.js'), 'export const h = 1;\n', 'utf8');
  await link(join(dir, 'orig.js'), join(dir, 'hardlinked.js'));

  const report = await scanRepositorySecurity(dir);
  assert.ok(report.summary.skippedFiles >= 2, 'oversized and hardlinked files must be counted as skipped');
  assert.ok(
    report.summary.limits.some(l => l.includes('oversized.js')),
    'oversized skipped file must appear in summary.limits: ' + JSON.stringify(report.summary.limits),
  );
  assert.ok(
    report.summary.limits.some(l => l.includes('hardlinked.js') || l.includes('orig.js')),
    'hardlinked skipped file must appear in summary.limits: ' + JSON.stringify(report.summary.limits),
  );

  const text = formatScanText(report);
  assert.match(text, /Skipped:\s*[2-9]\d*\s*file\(s\)/i, 'formatScanText must display skippedFiles count');
  assert.match(text, /Limit:.*oversized\.js/, 'formatScanText must display skipped-file limits');

  // Direct findingsToSarif with and without limits (including control-char sanitization)
  const esc = String.fromCodePoint(0x1b);
  const sarifWithLimits = findingsToSarif({
    findings: [],
    limits: [`Skipped file${esc}[31m.js (exceeds limit)`],
  });
  assert.equal(sarifWithLimits.runs[0].invocations?.length, 1);
  assert.equal(sarifWithLimits.runs[0].invocations[0].executionSuccessful, false);
  assert.equal(sarifWithLimits.runs[0].invocations[0].toolExecutionNotifications?.length, 1);
  assert.deepEqual(findUnsafeControls(JSON.stringify(sarifWithLimits)), []);

  const sarifClean = findingsToSarif({ findings: [], limits: [] });
  assert.equal(sarifClean.runs[0].invocations?.length, 1);
  assert.equal(sarifClean.runs[0].invocations[0].executionSuccessful, true);
  assert.equal(sarifClean.runs[0].invocations[0].toolExecutionNotifications, undefined);

  // CLI SARIF output on oversized file AND unparsable package-lock.json
  const lockDir = await mk(t, 'chalko-scan-limits-lock-');
  await writeFile(join(lockDir, 'package.json'), '{"name":"bad-lock"}\n', 'utf8');
  await writeFile(join(lockDir, 'package-lock.json'), '{ invalid json', 'utf8');

  const sarifCli = runCli(['scan', lockDir, '--format', 'sarif']);
  assert.equal(sarifCli.code, 0);
  const parsedSarif = JSON.parse(sarifCli.out);
  assert.equal(parsedSarif.runs[0].invocations?.length, 1);
  assert.equal(parsedSarif.runs[0].invocations[0].executionSuccessful, false);
  assert.ok(
    parsedSarif.runs[0].invocations[0].toolExecutionNotifications.some(n =>
      /package-lock\.json/.test(n.message?.text ?? ''),
    ),
    'SARIF invocations must include unparsable lockfile limit notification',
  );

  // --fail-on-limits CLI flag parsing and exit code 2 even with 0 findings
  const parsedArgs = parseScanArguments([lockDir, '--fail-on-limits']);
  assert.equal(parsedArgs.failOnLimits, true);
  const failLimitsCli = runCli(['scan', lockDir, '--fail-on-limits', '--json']);
  assert.equal(failLimitsCli.code, 2, '--fail-on-limits must exit 2 when limits exist even with 0 findings');
  const failLimitsJson = JSON.parse(failLimitsCli.out);
  assert.equal(failLimitsJson.summary.activeTotal, 0);
  assert.ok(failLimitsJson.summary.limits.length > 0);

  // Clean directory with --fail-on-limits exits 0
  const cleanDir = await mk(t, 'chalko-scan-limits-clean-');
  await writeFile(join(cleanDir, 'ok.js'), 'export const ok = true;\n', 'utf8');
  const cleanCli = runCli(['scan', cleanDir, '--fail-on-limits', '--json']);
  assert.equal(cleanCli.code, 0, '--fail-on-limits must exit 0 when 0 limits and 0 findings');

  // Symlinked file skipped with explicit limit when host allows symlinks
  const symDir = await mk(t, 'chalko-scan-limits-sym-');
  const outside = await mk(t, 'chalko-scan-limits-out-');
  await writeFile(join(outside, 'ext.js'), 'export const e = 1;\n', 'utf8');
  let symCreated = true;
  try {
    await symlink(join(outside, 'ext.js'), join(symDir, 'link.js'), 'file');
  } catch {
    symCreated = false;
  }
  if (symCreated) {
    const symReport = await scanRepositorySecurity(symDir, {
      manifest: { files: ['link.js'], revision: 'test', dependencyHashes: {} },
    });
    assert.equal(symReport.summary.skippedFiles, 1);
    assert.ok(symReport.summary.limits.some(l => l.includes('link.js')));
  }
});
