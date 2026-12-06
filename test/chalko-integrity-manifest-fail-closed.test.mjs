import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isUnsafeControlCodePoint } from '../scripts/chalko/scan-sanitize.mjs';
import {
  createIntegrityManifest,
  integrityCommand,
  verifyIntegrityManifest,
  generateSigningKeyPair,
  parseIntegrityArguments,
  DEFAULT_MANIFEST_FILE,
} from '../scripts/chalko/integrity.mjs';

const WORKTREE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const CLI = join(WORKTREE_ROOT, 'scripts', 'chalko.mjs');

function runCli(args, cwd = WORKTREE_ROOT) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' }), err: '' };
  } catch (e) {
    return { code: e.status ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
}

async function mk(t, prefix = 'chalko-secret-scan-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('verifyIntegrityManifest and CLI fail closed by default, reject in-tree public keys, support --allow-unsigned with warning, and reject conflicting flags', async t => {
  const dir = await mk(t, 'chalko-integrity-');
  const outsideKeys = await mk(t, 'chalko-integrity-keys-');
  await mkdir(join(dir, 'scripts', 'chalko'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"h2-demo","version":"1.0.0"}\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');

  const unsignedManifest = await createIntegrityManifest(dir);
  await writeFile(join(dir, DEFAULT_MANIFEST_FILE), JSON.stringify(unsignedManifest, null, 2) + '\n');

  // 1. Programmatic default verify MUST fail closed on unsigned manifest
  const progDefault = await verifyIntegrityManifest(dir, unsignedManifest);
  assert.equal(progDefault.ok, false, 'default verifyIntegrityManifest must fail closed without key/signature');
  assert.ok(progDefault.errors.length > 0);

  // 2. CLI default verify MUST fail closed (exit 3)
  const cliDefault = runCli(['integrity', 'verify', dir]);
  assert.equal(cliDefault.code, 3, 'CLI verify without key or --allow-unsigned must fail closed with exit 3');
  assert.match(cliDefault.out, /BLOCKED/);

  // 3. CLI --allow-unsigned passes intact unsigned manifest with explicit warning
  const cliUnsignedText = runCli(['integrity', 'verify', dir, '--allow-unsigned']);
  assert.equal(cliUnsignedText.code, 0, cliUnsignedText.err || cliUnsignedText.out);
  assert.ok(
    cliUnsignedText.out.includes('UNSIGNED: detects accidental corruption only'),
    'unsigned text output must print corruption-only warning; got: ' + cliUnsignedText.out,
  );

  const progUnsigned = await verifyIntegrityManifest(dir, unsignedManifest, { allowUnsigned: true });
  assert.equal(progUnsigned.ok, true);
  assert.equal(progUnsigned.unsignedAllowed, true);

  // 4. Even with --allow-unsigned, 1-byte tamper, missing, and unexpected files MUST fail closed
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=false;\n');
  const tamperRes = runCli(['integrity', 'verify', dir, '--allow-unsigned']);
  assert.equal(tamperRes.code, 3, '--allow-unsigned must still catch 1-byte tampering');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');

  await writeFile(join(dir, 'scripts', 'chalko', 'injected.mjs'), 'export const bad=1;\n');
  const unexpectedRes = runCli(['integrity', 'verify', dir, '--allow-unsigned']);
  assert.equal(unexpectedRes.code, 3, '--allow-unsigned must still catch unexpected files');
  await unlink(join(dir, 'scripts', 'chalko', 'injected.mjs'));

  await unlink(join(dir, 'scripts', 'chalko', 'core.mjs'));
  const missingRes = runCli(['integrity', 'verify', dir, '--allow-unsigned']);
  assert.equal(missingRes.code, 3, '--allow-unsigned must still catch missing files');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');

  // 5. Signed manifest with in-tree public key MUST fail closed (exit 3), external key passes (exit 0)
  const kp = generateSigningKeyPair();
  await writeFile(join(outsideKeys, 'priv.pem'), kp.privateKeyPem);
  await writeFile(join(outsideKeys, 'pub.pem'), kp.publicKeyPem);
  await writeFile(join(dir, 'pub.pem'), kp.publicKeyPem);

  const genSigned = runCli(['integrity', 'generate', dir, '--private-key', join(outsideKeys, 'priv.pem')]);
  assert.equal(genSigned.code, 0, genSigned.err);

  const inTreeKey = runCli(['integrity', 'verify', dir, '--public-key', join(dir, 'pub.pem')]);
  assert.equal(inTreeKey.code, 3, 'in-tree public key must fail closed with exit 3');
  assert.match(inTreeKey.out + inTreeKey.err, /outside the verified directory/i);

  // Remove in-tree pub.pem so external verification sees a clean tree
  await unlink(join(dir, 'pub.pem'));
  const extKey = runCli(['integrity', 'verify', dir, '--public-key', join(outsideKeys, 'pub.pem')]);
  assert.equal(extKey.code, 0, extKey.err || extKey.out);
  assert.match(extKey.out, /VERIFIED \| .* \| sig valid/);
  assert.ok(!extKey.out.includes('UNSIGNED: detects accidental corruption only'));

  // 6. Conflicting/invalid flag combinations MUST error (exit 1) and reject programmatically
  assert.throws(
    () => parseIntegrityArguments(['verify', dir, '--allow-unsigned', '--require-signature']),
    /allow-unsigned|conflict|cannot/i,
  );
  assert.throws(
    () => parseIntegrityArguments(['verify', dir, '--allow-unsigned', '--public-key', join(outsideKeys, 'pub.pem')]),
    /allow-unsigned|conflict|cannot/i,
  );
  assert.throws(
    () => parseIntegrityArguments(['generate', dir, '--allow-unsigned']),
    /apply only to verify|allow-unsigned/i,
  );

  assert.equal(runCli(['integrity', 'verify', dir, '--allow-unsigned', '--require-signature']).code, 1);
  assert.equal(
    runCli(['integrity', 'verify', dir, '--allow-unsigned', '--public-key', join(outsideKeys, 'pub.pem')]).code,
    1,
  );
  assert.equal(runCli(['integrity', 'generate', dir, '--allow-unsigned']).code, 1);

  await assert.rejects(
    () => verifyIntegrityManifest(dir, unsignedManifest, { allowUnsigned: true, requireSignature: true }),
    /allowUnsigned|conflict/i,
  );
  await assert.rejects(
    () => verifyIntegrityManifest(dir, unsignedManifest, { allowUnsigned: true, publicKeyPem: kp.publicKeyPem }),
    /allowUnsigned|conflict/i,
  );
});

test('explicit include ["."] unexpected-file scan walks the full tree and catches root loader.mjs and node_modules/playwright/index.js without breaking allowExtraFiles', async t => {
  const dir = await mk(t, 'chalko-integrity-rel-');
  const keyDir = await mk(t, 'chalko-integrity-rel-keys-');
  await mkdir(join(dir, 'scripts', 'chalko'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"rel-demo","version":"1.0.0"}\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');

  const kp = generateSigningKeyPair();
  await writeFile(join(keyDir, 'pub.pem'), kp.publicKeyPem);

  const manifest = await createIntegrityManifest(dir, {
    privateKeyPem: kp.privateKeyPem,
    include: ['.'],
  });
  await writeFile(join(dir, DEFAULT_MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n');

  // Clean signed full-tree manifest verifies
  const clean = await verifyIntegrityManifest(dir, manifest, { publicKeyPem: kp.publicKeyPem, include: ['.'] });
  assert.equal(clean.ok, true);

  // Drop root loader.mjs and node_modules/playwright/index.js
  await writeFile(join(dir, 'loader.mjs'), 'export const hijack=true;\n');
  await mkdir(join(dir, 'node_modules', 'playwright'), { recursive: true });
  await writeFile(join(dir, 'node_modules', 'playwright', 'index.js'), 'export default {};\n');

  const progFail = await verifyIntegrityManifest(dir, manifest, { publicKeyPem: kp.publicKeyPem, include: ['.'] });
  assert.equal(progFail.ok, false, 'full-tree include with dropped root and node_modules files must fail closed');
  assert.ok(
    progFail.unexpected.includes('loader.mjs'),
    'expected loader.mjs in unexpected: ' + JSON.stringify(progFail.unexpected),
  );
  assert.ok(
    progFail.unexpected.includes('node_modules/playwright/index.js'),
    'expected node_modules/playwright/index.js in unexpected: ' + JSON.stringify(progFail.unexpected),
  );

  // allowExtraFiles: true still succeeds when signature and tracked files are intact
  const allowExtra = await verifyIntegrityManifest(dir, manifest, {
    publicKeyPem: kp.publicKeyPem,
    allowExtraFiles: true,
  });
  assert.equal(allowExtra.ok, true, 'allowExtraFiles: true must remain functional');

  // CLI default scope: a signed default-scope manifest rejects a file injected into the runtime tree
  const defaultManifest = await createIntegrityManifest(dir, { privateKeyPem: kp.privateKeyPem });
  await writeFile(join(dir, DEFAULT_MANIFEST_FILE), JSON.stringify(defaultManifest, null, 2) + '\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'injected.mjs'), 'export const injected=true;\n');
  const cliFail = runCli(['integrity', 'verify', dir, '--public-key', join(keyDir, 'pub.pem'), '--json']);
  assert.equal(cliFail.code, 3, 'CLI verify with an injected runtime file must exit 3');
  assert.ok(JSON.parse(cliFail.out).unexpected.includes('scripts/chalko/injected.mjs'));
});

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
// Terminal escape / BiDi injection in chalko integrity
// ---------------------------------------------------------------------------
test('validateRelativePath rejects ESC and BiDi manifest keys and integrityCommand emits zero raw controls', async t => {
  const dir = await mk(t, 'chalko-integrity-controls-');
  await mkdir(join(dir, 'scripts', 'chalko'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"m1-demo","version":"1.0.0"}\n', 'utf8');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok = 1;\n', 'utf8');

  const baseManifest = await createIntegrityManifest(dir);
  const esc = String.fromCodePoint(0x1b);
  const csi = String.fromCodePoint(0x9b);
  const rlo = String.fromCodePoint(0x202e);

  // (a) Manifest key with ESC terminal spoof rejected by validateRelativePath
  const spoofKey = `${esc}[2K${esc}[1ACHALKO integrity VERIFIED | 1/1 file(s) | sig valid`;
  const escManifest = {
    ...baseManifest,
    files: {
      ...baseManifest.files,
      [spoofKey]: { sha256: 'a'.repeat(64), bytes: 1 },
    },
  };
  const escRes = await verifyIntegrityManifest(dir, escManifest);
  assert.equal(escRes.ok, false);
  assert.ok(
    escRes.errors.some(e => /Invalid protected file path/i.test(e)),
    'ESC manifest key must be rejected by validateRelativePath, got: ' + JSON.stringify(escRes),
  );
  assert.deepEqual(findUnsafeControls(escRes.errors.join('\n'), { allowNewline: true }), []);

  // (a2) Manifest key with BiDi override rejected by validateRelativePath
  const bidiManifest = {
    ...baseManifest,
    files: {
      ...baseManifest.files,
      [`scripts/chalko/evil${rlo}txt.mjs`]: { sha256: 'b'.repeat(64), bytes: 1 },
    },
  };
  const bidiRes = await verifyIntegrityManifest(dir, bidiManifest);
  assert.equal(bidiRes.ok, false);
  assert.ok(
    bidiRes.errors.some(e => /Invalid protected file path/i.test(e)),
    'BiDi manifest key must be rejected by validateRelativePath, got: ' + JSON.stringify(bidiRes),
  );
  assert.deepEqual(findUnsafeControls(bidiRes.errors.join('\n'), { allowNewline: true }), []);

  // (b) integrityCommand text output emits ZERO raw ESC/C1/BiDi bytes for error & unexpected paths
  await writeFile(join(dir, 'esc-manifest.json'), JSON.stringify(escManifest, null, 2), 'utf8');
  const errLines = [];
  const errCode = await integrityCommand(parseIntegrityArguments(['verify', dir, '--manifest', 'esc-manifest.json']), {
    print: line => errLines.push(String(line)),
  });
  assert.equal(errCode, 3);
  const errOut = errLines.join('\n');
  assert.deepEqual(
    findUnsafeControls(errOut, { allowNewline: true }),
    [],
    'error text output must contain zero raw control/BiDi chars',
  );
  assert.match(errOut, /CHALKO integrity BLOCKED/);

  // Unexpected file on disk containing C1 CSI (0x9B) + BiDi RLO (0x202E) (valid on Windows NTFS and POSIX)
  await writeFile(join(dir, 'clean-manifest.json'), JSON.stringify(baseManifest, null, 2), 'utf8');
  const dirtyUnexpected = join(dir, 'scripts', 'chalko', `drop${csi}31m${rlo}.mjs`);
  await writeFile(dirtyUnexpected, 'export const bad = 1;\n', 'utf8');
  const unexpLines = [];
  const unexpCode = await integrityCommand(
    parseIntegrityArguments(['verify', dir, '--manifest', 'clean-manifest.json']),
    { print: line => unexpLines.push(String(line)) },
  );
  assert.equal(unexpCode, 3);
  const unexpOut = unexpLines.join('\n');
  assert.deepEqual(
    findUnsafeControls(unexpOut, { allowNewline: true }),
    [],
    'unexpected text output must contain zero raw control/BiDi chars',
  );
  assert.match(unexpOut, /- Unexpected:/);
});
