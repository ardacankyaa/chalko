import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, unlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  createIntegrityManifest,
  verifyIntegrityManifest,
  generateSigningKeyPair,
  parseIntegrityArguments,
} from '../scripts/chalko/integrity.mjs';

const CLI = join(process.cwd(), 'scripts/chalko.mjs');
function runCli(args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }), err: '' };
  } catch (e) {
    return { code: e.status, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
}

async function mk(t, prefix = 'chalko-int-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('parseIntegrityArguments enforces operation-specific flags', () => {
  assert.equal(parseIntegrityArguments(['generate', '.', '--key-id', 'rel-1', '--json']).operation, 'generate');
  assert.equal(parseIntegrityArguments(['verify', '.', '--require-signature', '--allow-extra']).requireSignature, true);
  assert.throws(() => parseIntegrityArguments(['generate', '.', '--require-signature']), /apply only to verify/);
  assert.throws(() => parseIntegrityArguments(['verify', '.', '--private-key', 'k.pem']), /apply only to generate/);
  assert.throws(() => parseIntegrityArguments(['status', '.']), /Usage:/);
});

test('integrity manifest detects 1-byte tampering, missing files, unexpected injections, and merkle tampering', async t => {
  const dir = await mk(t);
  await mkdir(join(dir, 'scripts', 'chalko'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');

  const manifest = await createIntegrityManifest(dir);
  assert.equal(manifest.fileCount, 2);
  const clean = await verifyIntegrityManifest(dir, manifest, {
    allowUnsigned: true,
    include: ['package.json', 'scripts/chalko'],
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.merkleValid, true);
  assert.equal(clean.verifiedCount, 2);

  // 1-byte tamper
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=false;\n');
  const tampered = await verifyIntegrityManifest(dir, manifest, { allowUnsigned: true });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.mismatches.length, 1);
  assert.equal(tampered.mismatches[0].path, 'scripts/chalko/core.mjs');

  // Restore and test unexpected dropped file
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'evil.mjs'), 'export const backdoor=1;\n');
  const injected = await verifyIntegrityManifest(dir, manifest, {
    allowUnsigned: true,
    include: ['package.json', 'scripts/chalko'],
  });
  assert.equal(injected.ok, false);
  assert.deepEqual(injected.unexpected, ['scripts/chalko/evil.mjs']);

  // Remove injected, delete protected file -> missing
  await unlink(join(dir, 'scripts', 'chalko', 'evil.mjs'));
  await unlink(join(dir, 'scripts', 'chalko', 'core.mjs'));
  const missing = await verifyIntegrityManifest(dir, manifest, { allowUnsigned: true });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['scripts/chalko/core.mjs']);
});

test('Ed25519 signature verification fails closed on wrong key, missing signature, or modified manifest', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'package.json'), '{"name":"signed"}\n');
  const kp1 = generateSigningKeyPair();
  const kp2 = generateSigningKeyPair();
  const signed = await createIntegrityManifest(dir, {
    privateKeyPem: kp1.privateKeyPem,
    keyId: 'ci-2026',
    include: ['package.json'],
  });

  const ok = await verifyIntegrityManifest(dir, signed, { publicKeyPem: kp1.publicKeyPem, requireSignature: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.signatureStatus, 'valid');

  const wrongKey = await verifyIntegrityManifest(dir, signed, {
    publicKeyPem: kp2.publicKeyPem,
    requireSignature: true,
  });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.signatureStatus, 'invalid');

  const unsigned = await createIntegrityManifest(dir, { include: ['package.json'] });
  const missingSig = await verifyIntegrityManifest(dir, unsigned, {
    publicKeyPem: kp1.publicKeyPem,
    requireSignature: true,
  });
  assert.equal(missingSig.ok, false);
  assert.equal(missingSig.signatureStatus, 'missing');

  const noPubKey = await verifyIntegrityManifest(dir, signed, { requireSignature: true });
  assert.equal(noPubKey.ok, false);
  assert.equal(noPubKey.signatureStatus, 'missing_public_key');

  // Mutating manifest content invalidates signature
  const mutated = { ...signed, label: 'tampered-label' };
  const mutatedRes = await verifyIntegrityManifest(dir, mutated, {
    publicKeyPem: kp1.publicKeyPem,
    requireSignature: true,
  });
  assert.equal(mutatedRes.ok, false);
  assert.equal(mutatedRes.signatureStatus, 'invalid');
});

test('CLI integrity generate/verify returns exit 0 when clean and exit 3 when tampered or escaping', async t => {
  const dir = await mk(t, 'chalko-int-cli-');
  const keyDir = await mk(t, 'chalko-int-keys-');
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"cli-int"}\n');
  await writeFile(join(dir, 'src', 'engine.mjs'), 'export const v=1;\n');
  const kp = generateSigningKeyPair();
  await writeFile(join(keyDir, 'priv.pem'), kp.privateKeyPem);
  await writeFile(join(keyDir, 'pub.pem'), kp.publicKeyPem);

  const gen = runCli([
    'integrity',
    'generate',
    dir,
    '--private-key',
    join(keyDir, 'priv.pem'),
    '--key-id',
    'k1',
    '--json',
  ]);
  assert.equal(gen.code, 0, gen.err);
  assert.equal(JSON.parse(gen.out).signed, true);

  const verClean = runCli([
    'integrity',
    'verify',
    dir,
    '--public-key',
    join(keyDir, 'pub.pem'),
    '--require-signature',
    '--json',
  ]);
  assert.equal(verClean.code, 0, verClean.err);
  assert.equal(JSON.parse(verClean.out).ok, true);

  // Symlinked manifest is rejected fail-closed
  const outside = await mk(t, 'chalko-int-sym-');
  await writeFile(join(outside, 'fake.json'), await readFile(join(dir, 'integrity-manifest.json'), 'utf8'));
  let symOk = true;
  try {
    await symlink(join(outside, 'fake.json'), join(dir, 'sym-manifest.json'), 'file');
  } catch {
    symOk = false;
  }
  if (symOk) {
    const symRes = runCli(['integrity', 'verify', dir, '--manifest', 'sym-manifest.json']);
    assert.notEqual(symRes.code, 0);
  }

  // Mutate protected file -> Blocked (exit 3)
  await writeFile(join(dir, 'src', 'engine.mjs'), 'export const v=2;\n');
  const verTampered = runCli([
    'integrity',
    'verify',
    dir,
    '--public-key',
    join(keyDir, 'pub.pem'),
    '--require-signature',
    '--json',
  ]);
  assert.equal(verTampered.code, 3);
  assert.equal(JSON.parse(verTampered.out).ok, false);
});

test('integrity fails closed on default unexpected files, malformed array digests, wrong key algorithm, duplicate CLI flags, and dir manifests', async t => {
  const dir = await mk(t, 'chalko-int-adv-');
  await mkdir(join(dir, 'scripts', 'chalko'), { recursive: true });
  await mkdir(join(dir, 'existing-dir'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"int-adv"}\n');
  await writeFile(join(dir, 'scripts', 'chalko', 'core.mjs'), 'export const ok=true;\n');

  const kp = generateSigningKeyPair();
  const manifest = await createIntegrityManifest(dir, { privateKeyPem: kp.privateKeyPem });

  // Default include automatically catches injected runtime file
  await writeFile(join(dir, 'scripts', 'chalko', 'backdoor.mjs'), 'export const x=1;\n');
  const extraRes = await verifyIntegrityManifest(dir, manifest, {
    publicKeyPem: kp.publicKeyPem,
    requireSignature: true,
  });
  assert.equal(extraRes.ok, false);
  assert.deepEqual(extraRes.unexpected, ['scripts/chalko/backdoor.mjs']);
  await unlink(join(dir, 'scripts', 'chalko', 'backdoor.mjs'));

  // Array sha256 fails closed without throwing RangeError
  const arrManifest = {
    ...manifest,
    files: { ...manifest.files, 'package.json': { sha256: ['a'.repeat(64)], bytes: 19 } },
  };
  const arrRes = await verifyIntegrityManifest(dir, arrManifest);
  assert.equal(arrRes.ok, false);

  // Non-Ed25519 (RSA) key fails closed
  const rsa = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const rsaRes = await verifyIntegrityManifest(dir, manifest, { publicKeyPem: rsa.publicKey, requireSignature: true });
  assert.equal(rsaRes.ok, false);
  assert.equal(rsaRes.signatureStatus, 'invalid');

  // Duplicate flags rejected
  assert.throws(
    () => parseIntegrityArguments(['verify', '.', '--manifest', 'a.json', '--manifest', 'b.json']),
    /Usage:/,
  );

  // Existing directory target for --manifest fails without leaving orphan .tmp
  const keyDir = await mk(t, 'chalko-int-adv-k-');
  const dirGen = runCli(['integrity', 'generate', dir, '--manifest', 'existing-dir']);
  assert.equal(dirGen.code, 1);
  assert.deepEqual(
    (await readdir(dir)).filter(n => n.includes('.tmp')),
    [],
  );
});
