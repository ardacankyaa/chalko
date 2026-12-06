import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createIntegrityManifest,
  verifyIntegrityManifest,
  integrityCommand,
  parseIntegrityArguments,
  DEFAULT_MANIFEST_FILE,
} from '../scripts/chalko/integrity.mjs';
import { scanRepositorySecurity, SECURITY_PACKS } from '../scripts/chalko/security-scan.mjs';
import { findingsToSarif } from '../scripts/chalko/sarif.mjs';

test('fail-closed verifyIntegrityManifest and clean repo scan coexist cleanly', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chalko-scan-integrity-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'scripts', 'chalko'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"w2-d8","version":"1.0.0"}\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');
  const manifest = await createIntegrityManifest(dir);
  const failed = await verifyIntegrityManifest(dir, manifest);
  assert.equal(failed.ok, false);
  const allowed = await verifyIntegrityManifest(dir, manifest, { allowUnsigned: true });
  assert.equal(allowed.ok, true);
  const wtRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const rep = await scanRepositorySecurity(wtRoot, { packs: SECURITY_PACKS });
  assert.equal(rep.summary.activeTotal, 0);
  assert.equal(rep.summary.skippedFiles, 0);
});

test('active fixture secret, skipped limits SARIF, fail-closed and sanitized integrity combine in one run', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chalko-scan-integrity-sarif-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(dir, 'src', 'fixtures'), { recursive: true });
  await mkdir(join(dir, 'scripts', 'chalko'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"w2-d8hm","version":"1.0.0"}\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');
  const fakeKey = 'AK' + 'IAIOSFODNN7EXAMPLE';
  await writeFile(join(dir, 'src', 'fixtures', 'leak.js'), `export const k="${fakeKey}";\n`);
  await writeFile(join(dir, 'oversized.js'), 'export const b="' + 'x'.repeat(520 * 1024) + '";\n');

  const rep = await scanRepositorySecurity(dir, { packs: SECURITY_PACKS });
  assert.ok(
    rep.findings.some(f => f.ruleId === 'VYR-SEC-002' && f.inTestFixture === true && f.path === 'src/fixtures/leak.js'),
  );
  assert.ok(rep.summary.skippedFiles >= 1);
  assert.ok(rep.summary.limits.some(l => l.includes('oversized.js')));
  const sarif = findingsToSarif({ findings: rep.findings, limits: rep.summary.limits });
  assert.equal(sarif.runs[0].invocations[0].executionSuccessful, false);
  assert.ok(sarif.runs[0].invocations[0].toolExecutionNotifications.some(n => n.message.text.includes('oversized.js')));

  const manifest = await createIntegrityManifest(dir);
  await writeFile(join(dir, DEFAULT_MANIFEST_FILE), JSON.stringify(manifest));
  const unsignedOut = [];
  const unsignedCode = await integrityCommand(parseIntegrityArguments(['verify', dir, '--allow-unsigned']), {
    print: l => unsignedOut.push(String(l)),
  });
  assert.equal(unsignedCode, 0);
  assert.match(unsignedOut[0], /VERIFIED \(UNSIGNED: detects accidental corruption only\)/);

  const esc = String.fromCodePoint(0x1b);
  manifest.files[`scripts/chalko/${esc}[31mevil.mjs`] = { sha256: 'a'.repeat(64), bytes: 1 };
  await writeFile(join(dir, DEFAULT_MANIFEST_FILE), JSON.stringify(manifest));
  const escLines = [];
  const escCode = await integrityCommand(parseIntegrityArguments(['verify', dir]), {
    print: l => escLines.push(String(l)),
  });
  assert.equal(escCode, 3);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(escLines.join(' ')), 'integrity output must strip raw control bytes');
});
