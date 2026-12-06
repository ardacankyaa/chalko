import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanRepositorySecurity, SECURITY_PACKS } from '../scripts/chalko/security-scan.mjs';

const WORKTREE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const CLI = join(WORKTREE_ROOT, 'scripts', 'chalko.mjs');

async function mk(t, prefix = 'chalko-secret-scan-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'init', '-q'], { cwd: dir });
}

function gitAddAll(dir, files) {
  execFileSync('git', ['add', '-f', '--', ...files], { cwd: dir });
}

test('secrets and re-exposure packs scan tracked secret/excluded/large/dist files, detect binary key containers, report skipped limits, skip node_modules/.chalko, and keep CHALKO clean', async t => {
  const dir = await mk(t, 'chalko-secret-packs-');
  await mkdir(join(dir, 'config'), { recursive: true });
  await mkdir(join(dir, 'secrets'), { recursive: true });
  await mkdir(join(dir, '.aws'), { recursive: true });
  await mkdir(join(dir, 'certs'), { recursive: true });
  await mkdir(join(dir, 'dist'), { recursive: true });
  await mkdir(join(dir, 'node_modules', 'evil-pkg'), { recursive: true });
  await mkdir(join(dir, '.chalko'), { recursive: true });

  const akia1 = 'AK' + 'IAIOSFODNN7EXAMPLE';
  const akia2 = 'AK' + 'IAI44QH8DHBEXAMPLE';
  const akia3 = 'AK' + 'IAJE7X2K9M4EXAMPLE';
  const akia4 = 'AK' + 'IAQ5T8N3W6VEXAMPLE';
  const akia5 = 'AK' + 'IAZ9L2C4R8BEXAMPLE';
  const ghDist = 'gh' + 'p_' + 'D8DistSecretToken1234567890abcd';
  const nmToken = 'gh' + 'p_' + 'NodeModulesShouldBeSkipped99999';
  const chalkoToken = 'gh' + 'p_' + 'ChalkoStateShouldBeSkipped999999';

  await writeFile(
    join(dir, 'credentials.json'),
    JSON.stringify({ client_id: 'demo', aws_access_key: akia1 }, null, 2) + '\n',
  );
  await writeFile(join(dir, 'config', 'secrets.yml'), 'aws_key: "' + akia2 + '"\n');
  await writeFile(join(dir, 'secrets', 'prod.txt'), 'prod_key=' + akia3 + '\n');
  await writeFile(
    join(dir, '.aws', 'credentials'),
    '[default]\naws_access_key_id = ' + akia4 + '\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYzFake9999\n',
  );

  // 300 KiB JSON (> 256 KiB repository.mjs LARGE_DATA_BYTES, <= 512 KiB scan maxFileBytes)
  const pad = 'x'.repeat(300 * 1024);
  await writeFile(join(dir, 'big.json'), JSON.stringify({ pad, access_key: akia5 }) + '\n');

  // Tracked binary key containers (.p12, .pfx, and binary .key with NUL bytes)
  const binaryMarker = 'BINARY_KEY_RAW_MARKER_DO_NOT_ECHO';
  const p12Bytes = Buffer.concat([
    Buffer.from([0x30, 0x82, 0x01, 0x00, 0x00, 0x02, 0x01, 0x03]),
    Buffer.from(binaryMarker, 'utf8'),
    Buffer.from([0x00, 0x1b, 0x00, 0xff]),
  ]);
  const pfxBytes = Buffer.concat([
    Buffer.from([0x30, 0x82, 0x00, 0x40, 0x00, 0x00]),
    Buffer.from(binaryMarker, 'utf8'),
    Buffer.from([0x00, 0xfe]),
  ]);
  const binKeyBytes = Buffer.concat([
    Buffer.from([0x30, 0x81, 0x9f, 0x00, 0x01, 0x02]),
    Buffer.from(binaryMarker, 'utf8'),
    Buffer.from([0x00, 0x1b]),
  ]);
  await writeFile(join(dir, 'certs', 'prod.p12'), p12Bytes);
  await writeFile(join(dir, 'certs', 'bundle.pfx'), pfxBytes);
  await writeFile(join(dir, 'certs', 'der.key'), binKeyBytes);

  // Tracked dist/app.js with both a secret token and sourceMappingURL
  await writeFile(
    join(dir, 'dist', 'app.js'),
    ['export const token = "' + ghDist + '";', '//' + '# sourceMapping' + 'URL=app.js.map'].join('\n') + '\n',
  );

  // Oversized > 512 KiB tracked file
  await writeFile(join(dir, 'oversized.txt'), 'A'.repeat(540 * 1024) + '\n');

  // Excluded directories that MUST remain skipped even if force-tracked
  await writeFile(join(dir, 'node_modules', 'evil-pkg', 'index.js'), 'export const t = "' + nmToken + '";\n');
  await writeFile(join(dir, '.chalko', 'state.json'), JSON.stringify({ token: chalkoToken }) + '\n');

  initGitRepo(dir);
  gitAddAll(dir, [
    'credentials.json',
    'config/secrets.yml',
    'secrets/prod.txt',
    '.aws/credentials',
    'big.json',
    'certs/prod.p12',
    'certs/bundle.pfx',
    'certs/der.key',
    'dist/app.js',
    'oversized.txt',
    'node_modules/evil-pkg/index.js',
    '.chalko/state.json',
  ]);

  const report = await scanRepositorySecurity(dir, { packs: SECURITY_PACKS });
  const byPath = p => report.findings.filter(f => f.path === p);

  assert.ok(
    byPath('credentials.json').some(f => f.pack === 'secrets'),
    'credentials.json must be scanned for secrets',
  );
  assert.ok(
    byPath('config/secrets.yml').some(f => f.pack === 'secrets'),
    'config/secrets.yml must be scanned for secrets',
  );
  assert.ok(
    byPath('secrets/prod.txt').some(f => f.pack === 'secrets'),
    'secrets/prod.txt must be scanned for secrets',
  );
  assert.ok(
    byPath('.aws/credentials').some(f => f.pack === 'secrets'),
    '.aws/credentials must be scanned for secrets',
  );
  assert.ok(
    byPath('big.json').some(f => f.pack === 'secrets'),
    '300 KiB big.json must be scanned for secrets',
  );

  assert.ok(
    byPath('certs/prod.p12').some(f => f.pack === 'secrets' && f.ruleId === 'VYR-SEC-001'),
    'tracked .p12 binary key container must trigger secrets finding',
  );
  assert.ok(
    byPath('certs/bundle.pfx').some(f => f.pack === 'secrets' && f.ruleId === 'VYR-SEC-001'),
    'tracked .pfx binary key container must trigger secrets finding',
  );
  assert.ok(
    byPath('certs/der.key').some(f => f.pack === 'secrets' && f.ruleId === 'VYR-SEC-001'),
    'tracked binary .key with NUL bytes must trigger secrets finding',
  );
  // Binary containers must not trigger spurious ANSI/control findings from raw bytes
  assert.equal(
    byPath('certs/prod.p12').some(f => f.ruleId === 'VYR-AGT-001'),
    false,
    'binary .p12 must not emit spurious VYR-AGT-001',
  );
  assert.equal(
    byPath('certs/der.key').some(f => f.ruleId === 'VYR-AGT-001'),
    false,
    'binary .key must not emit spurious VYR-AGT-001',
  );

  assert.ok(
    byPath('dist/app.js').some(f => f.pack === 'secrets'),
    'tracked dist/app.js must be scanned for secrets',
  );
  assert.ok(
    byPath('dist/app.js').some(f => f.ruleId === 'VYR-RE-001'),
    'tracked dist/app.js must be scanned for sourceMappingURL',
  );

  // Redaction: no raw token or binary bytes leaked
  const serialized = JSON.stringify(report);
  for (const raw of [akia1, akia2, akia3, akia4, akia5, ghDist, binaryMarker]) {
    assert.ok(!serialized.includes(raw), 'raw secret/binary payload must never appear in report');
  }

  // Oversized file (>512 KiB) must increment skippedFiles and record a non-empty limit warning
  assert.ok(report.summary.skippedFiles > 0, 'oversized tracked file must increment skippedFiles');
  assert.ok(report.summary.limits.length > 0, 'skipped files must produce a non-empty limits warning');
  assert.ok(
    report.summary.limits.some(l => /skipped/i.test(l)),
    'limits must clearly note skipped files: ' + JSON.stringify(report.summary.limits),
  );

  // node_modules/, .git/, .chalko/ remain skipped
  assert.equal(
    report.findings.some(
      f => f.path.startsWith('node_modules/') || f.path.startsWith('.chalko/') || f.path.startsWith('.git/'),
    ),
    false,
    'node_modules/, .chalko/, and .git/ must stay excluded',
  );

  // CHALKO worktree itself scans cleanly with 0 active findings and 0 skipped
  const selfReport = await scanRepositorySecurity(WORKTREE_ROOT, { packs: SECURITY_PACKS });
  assert.equal(
    selfReport.summary.activeTotal,
    0,
    'CHALKO self-scan active findings: ' + JSON.stringify(selfReport.findings),
  );
  assert.equal(
    selfReport.summary.skippedFiles,
    0,
    'CHALKO self-scan skippedFiles must be 0: ' + JSON.stringify(selfReport.summary.limits),
  );
});
