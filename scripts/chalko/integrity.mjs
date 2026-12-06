import { createHash, createPublicKey, generateKeyPairSync, sign, verify, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWrite } from '../lib/atomic-write.mjs';
import { hasUnsafeControlChars, sanitizeReportPath, sanitizeReportText } from './scan-sanitize.mjs';

export const INTEGRITY_SCHEMA = 1;
export const DEFAULT_MANIFEST_FILE = 'integrity-manifest.json';
export const RUNTIME_INCLUDE_PATHS = Object.freeze([
  'package.json',
  'scripts/chalko.mjs',
  'scripts/mcp-server.mjs',
  'scripts/runner.mjs',
  'scripts/lib',
  'scripts/chalko',
  'src',
  'skills/harness-review/SKILL.md',
  'adapters/antigravity/bridge.py',
  'adapters/antigravity/file_scope.py',
  'adapters/antigravity/requirements.txt',
]);

const SHA256_RE = /^[a-f0-9]{64}$/;
const INTEGRITY_USAGE =
  'Usage: chalko integrity <generate|verify> [folder] [--manifest PATH] [--private-key PATH] [--public-key PATH] [--key-id ID] [--require-signature] [--allow-unsigned] [--allow-extra] [--json]';

const lexCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function validateRelativePath(relPath) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.includes('\\') ||
    relPath.includes(':') ||
    hasUnsafeControlChars(relPath) ||
    isAbsolute(relPath)
  )
    return null;
  const norm = relPath.replace(/\/+/g, '/').replace(/\/$/, '');
  if (!norm) return null;
  if (norm === '.') return '.';
  const parts = norm.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..' || seg === '__proto__')) return null;
  return norm;
}

const normCase = p => (process.platform === 'win32' ? p.toLowerCase() : p);

function isPathInsideRoot(realRoot, candidatePath) {
  const rel = relative(normCase(realRoot), normCase(candidatePath));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

async function resolveNoSymlinkPath(realRoot, relPath) {
  const norm = validateRelativePath(relPath);
  if (!norm) return { ok: false, reason: 'Invalid relative path: ' + sanitizeReportText(relPath) };
  if (norm === '.') return { ok: true, norm: '.', target: realRoot, info: await lstat(realRoot) };
  let cur = realRoot;
  for (const seg of norm.split('/')) {
    cur = join(cur, seg);
    const info = await lstat(cur).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (!info) return { ok: false, missing: true, reason: 'Missing path: ' + norm };
    if (info.isSymbolicLink()) return { ok: false, symlink: true, reason: 'Refusing symlink or junction: ' + norm };
  }
  const target = resolve(realRoot, norm);
  const rel = relative(normCase(realRoot), normCase(target));
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    return { ok: false, reason: 'Path escaped root: ' + norm };
  const realTarget = await realpath(target).catch(() => null);
  if (!realTarget || normCase(realTarget) !== normCase(target))
    return { ok: false, symlink: true, reason: 'Real path escaped root: ' + norm };
  const info = await lstat(realTarget);
  if (info.isFile() && info.nlink !== 1)
    return { ok: false, hardlink: true, reason: 'Refusing hardlinked file: ' + norm };
  return { ok: true, norm, target: realTarget, info };
}

/** Collect deterministic SHA-256 digests and byte lengths for allowlisted files inside root. */
export async function collectIntegrityFiles(
  root,
  { include = RUNTIME_INCLUDE_PATHS, maxFiles = 5000, maxFileBytes = 16 * 1024 * 1024, excludeFiles = [] } = {},
) {
  const realRoot = await realpath(resolve(root));
  const excluded = new Set(excludeFiles);
  const files = Object.create(null);
  const queue = [];
  for (const entry of include) {
    const norm = validateRelativePath(entry);
    if (!norm) throw Error('Invalid include path in integrity scan: ' + sanitizeReportText(entry));
    queue.push(norm);
  }
  let count = 0;
  const visitDir = async dirRel => {
    if (count >= maxFiles) throw Error('Integrity scan file limit exceeded (' + maxFiles + ')');
    const dirFull = dirRel === '.' ? realRoot : join(realRoot, dirRel);
    const entries = await readdir(dirFull, { withFileTypes: true });
    entries.sort((a, b) => lexCompare(a.name, b.name));
    for (const entry of entries) {
      const childRel = dirRel === '.' ? entry.name : dirRel + '/' + entry.name;
      if (excluded.has(childRel)) continue;
      const full = join(realRoot, childRel);
      const info = await lstat(full);
      if (info.isSymbolicLink())
        throw Error('Refusing symlink or junction inside protected surface: ' + sanitizeReportPath(childRel));
      if (info.isDirectory()) {
        await visitDir(childRel);
      } else if (info.isFile()) {
        if (info.nlink !== 1)
          throw Error('Refusing hardlinked file inside protected surface: ' + sanitizeReportPath(childRel));
        if (++count > maxFiles) throw Error('Integrity scan file limit exceeded (' + maxFiles + ')');
        if (info.size > maxFileBytes) throw Error('Protected file exceeds size bound: ' + sanitizeReportPath(childRel));
        const bytes = await readFile(full);
        files[childRel] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
      } else {
        throw Error('Refusing unsupported non-file entry inside protected surface: ' + childRel);
      }
    }
  };

  for (const item of queue) {
    if (excluded.has(item)) continue;
    const resolved = await resolveNoSymlinkPath(realRoot, item);
    if (!resolved.ok) {
      if (resolved.missing) continue;
      throw Error(resolved.reason);
    }
    if (resolved.info.isDirectory()) {
      await visitDir(resolved.norm);
    } else if (resolved.info.isFile()) {
      if (++count > maxFiles) throw Error('Integrity scan file limit exceeded (' + maxFiles + ')');
      if (resolved.info.size > maxFileBytes) throw Error('Protected file exceeds size bound: ' + resolved.norm);
      const bytes = await readFile(resolved.target);
      files[resolved.norm] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
    }
  }

  const sorted = Object.create(null);
  for (const key of Object.keys(files).sort(lexCompare)) sorted[key] = files[key];
  return { root: realRoot, files: sorted };
}

/** Deterministic SHA-256 commitment over all sorted file digests and sizes. */
export function computeMerkleRoot(filesMap) {
  const h = createHash('sha256');
  for (const key of Object.keys(filesMap ?? {}).sort(lexCompare)) {
    const entry = filesMap[key];
    h.update(key + '\0' + String(entry?.sha256 ?? '') + '\0' + String(entry?.bytes ?? 0) + '\n');
  }
  return h.digest('hex');
}

/** Canonical JSON commitment string for Ed25519 signing/verification. */
export function canonicalManifestPayload(manifest) {
  const sortedFiles = Object.create(null);
  for (const key of Object.keys(manifest.files ?? {}).sort(lexCompare)) {
    const e = manifest.files[key];
    sortedFiles[key] = { bytes: Number(e.bytes), sha256: String(e.sha256) };
  }
  return JSON.stringify({
    algorithm: 'sha256',
    files: sortedFiles,
    label: String(manifest.label ?? 'chalko-runtime'),
    merkleRoot: String(manifest.merkleRoot ?? ''),
    schema: INTEGRITY_SCHEMA,
  });
}

/** Generate a fresh Ed25519 SPKI/PKCS8 PEM signing keypair using Node built-in crypto. */
export function generateSigningKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

/** Build an integrity manifest (optionally Ed25519-signed) for root. */
export async function createIntegrityManifest(
  root,
  {
    privateKeyPem = null,
    keyId = null,
    label = 'chalko-runtime',
    include = RUNTIME_INCLUDE_PATHS,
    excludeFiles = [],
  } = {},
) {
  const { files } = await collectIntegrityFiles(root, { include, excludeFiles });
  const keys = Object.keys(files);
  if (!keys.length) throw Error('No protected files found under integrity include paths');
  const merkleRoot = computeMerkleRoot(files);
  const manifest = {
    schema: INTEGRITY_SCHEMA,
    algorithm: 'sha256',
    label: String(label),
    generatedAt: new Date().toISOString(),
    fileCount: keys.length,
    merkleRoot,
    files,
  };
  if (privateKeyPem) {
    const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8');
    const sig = sign(null, payload, privateKeyPem).toString('base64');
    manifest.signature = {
      algorithm: 'ed25519',
      ...(keyId ? { keyId: String(keyId) } : {}),
      value: sig,
    };
  }
  return manifest;
}

/** Fail-closed verification of files on disk against a saved/signed integrity manifest. */
export async function verifyIntegrityManifest(
  root,
  manifest,
  {
    publicKeyPem = null,
    requireSignature = undefined,
    allowUnsigned = false,
    allowExtraFiles = false,
    include = null,
    excludeFiles = [DEFAULT_MANIFEST_FILE],
  } = {},
) {
  if (allowUnsigned && requireSignature === true)
    throw Error('Conflicting options: allowUnsigned cannot be combined with requireSignature');
  if (allowUnsigned && publicKeyPem)
    throw Error('Conflicting options: allowUnsigned cannot be combined with publicKeyPem');
  const mustVerifySignature = requireSignature !== undefined ? Boolean(requireSignature) : !allowUnsigned;
  const unsignedAllowed = Boolean(allowUnsigned && !publicKeyPem);
  const realRoot = await realpath(resolve(root));
  const errors = [],
    missing = [],
    mismatches = [],
    unexpected = [];
  let merkleValid = false,
    signatureStatus = 'unsigned',
    verifiedCount = 0,
    totalExpected = 0;

  const failResult = (sigStatus = signatureStatus) => ({
    ok: false,
    schema: INTEGRITY_SCHEMA,
    label: String(manifest?.label ?? 'chalko-runtime'),
    root: realRoot,
    verifiedCount,
    totalExpected,
    merkleValid,
    signatureStatus: sigStatus,
    unsignedAllowed,
    mismatches,
    missing,
    unexpected,
    errors,
  });

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push('Integrity manifest is not a JSON object.');
    return failResult('invalid');
  }
  if (
    manifest.schema !== INTEGRITY_SCHEMA ||
    manifest.algorithm !== 'sha256' ||
    typeof manifest.merkleRoot !== 'string' ||
    !SHA256_RE.test(manifest.merkleRoot)
  ) {
    errors.push('Integrity manifest schema, algorithm or merkleRoot is invalid.');
    return failResult('invalid');
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    errors.push('Integrity manifest files map is missing or invalid.');
    return failResult('invalid');
  }

  const entries = Object.entries(manifest.files);
  totalExpected = entries.length;
  for (const [relPath, entry] of entries) {
    if (!validateRelativePath(relPath) || relPath === '.') {
      errors.push('Invalid protected file path in manifest: ' + sanitizeReportText(relPath));
      return failResult('invalid');
    }
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof entry.sha256 !== 'string' ||
      !SHA256_RE.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0
    ) {
      errors.push('Invalid file digest entry for: ' + sanitizeReportPath(relPath));
      return failResult('invalid');
    }
  }

  const expectedMerkle = computeMerkleRoot(manifest.files);
  const merkleA = Buffer.from(expectedMerkle, 'hex'),
    merkleB = Buffer.from(manifest.merkleRoot, 'hex');
  merkleValid = merkleA.length === 32 && merkleB.length === 32 && timingSafeEqual(merkleA, merkleB);
  if (!merkleValid) errors.push('Manifest merkleRoot does not match its file entries.');

  if (mustVerifySignature && !publicKeyPem) {
    signatureStatus = 'missing_public_key';
    errors.push(
      'A public key is required to verify the manifest signature (pass --public-key <outside-path>, or --allow-unsigned for corruption-only verification).',
    );
  } else if (publicKeyPem) {
    const sig = manifest.signature;
    if (!sig || typeof sig !== 'object' || sig.algorithm !== 'ed25519' || typeof sig.value !== 'string' || !sig.value) {
      signatureStatus = 'missing';
      errors.push('Integrity manifest has no Ed25519 signature.');
    } else {
      let verified = false;
      try {
        const keyObj = createPublicKey(publicKeyPem);
        if (keyObj.asymmetricKeyType === 'ed25519') {
          verified = verify(
            null,
            Buffer.from(canonicalManifestPayload(manifest), 'utf8'),
            keyObj,
            Buffer.from(sig.value, 'base64'),
          );
        }
      } catch {
        verified = false;
      }
      signatureStatus = verified ? 'valid' : 'invalid';
      if (!verified) errors.push('Integrity manifest Ed25519 signature verification failed.');
    }
  } else {
    signatureStatus = manifest.signature ? 'unverified_no_key' : 'unsigned';
  }

  for (const [relPath, expected] of entries.sort(([a], [b]) => lexCompare(a, b))) {
    const check = await resolveNoSymlinkPath(realRoot, relPath);
    if (!check.ok) {
      if (check.symlink || check.hardlink) errors.push(check.reason);
      else if (check.missing) missing.push(relPath);
      else errors.push(check.reason);
      continue;
    }
    if (!check.info.isFile()) {
      mismatches.push({
        path: relPath,
        reason: 'Not a regular file',
        expectedSha256: expected.sha256,
        actualSha256: null,
        expectedBytes: expected.bytes,
        actualBytes: null,
      });
      continue;
    }
    const bytes = await readFile(check.target);
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    const bufActual = Buffer.from(actualSha256, 'hex'),
      bufExpected = Buffer.from(expected.sha256, 'hex');
    const hashMatch = bufActual.length === 32 && bufExpected.length === 32 && timingSafeEqual(bufActual, bufExpected);
    if (!hashMatch || bytes.length !== expected.bytes) {
      mismatches.push({
        path: relPath,
        reason: bytes.length !== expected.bytes ? 'Byte length mismatch' : 'SHA-256 digest mismatch',
        expectedSha256: expected.sha256,
        actualSha256,
        expectedBytes: expected.bytes,
        actualBytes: bytes.length,
      });
      continue;
    }
    verifiedCount++;
  }

  const defaultUnexpectedInclude = () => [
    ...new Set([
      ...RUNTIME_INCLUDE_PATHS,
      ...(Object.keys(manifest.files).some(k => k.startsWith('web/')) ? ['web'] : []),
      ...(Object.keys(manifest.files).some(k => k.startsWith('docs/')) ? ['docs'] : []),
    ]),
  ];
  const unexpectedInclude = allowExtraFiles ? null : Array.isArray(include) ? include : defaultUnexpectedInclude();
  if (!allowExtraFiles && Array.isArray(unexpectedInclude) && unexpectedInclude.length) {
    try {
      const present = await collectIntegrityFiles(realRoot, {
        include: unexpectedInclude,
        excludeFiles,
        maxFiles: Math.max(5000, entries.length + 5000),
      });
      for (const path of Object.keys(present.files)) {
        if (!Object.hasOwn(manifest.files, path)) unexpected.push(path);
      }
    } catch (error) {
      errors.push('Unexpected-file scan failed: ' + sanitizeReportText(error.message));
    }
  }

  const sigOk = mustVerifySignature ? signatureStatus === 'valid' : !publicKeyPem || signatureStatus === 'valid';
  const ok =
    errors.length === 0 &&
    merkleValid &&
    sigOk &&
    missing.length === 0 &&
    mismatches.length === 0 &&
    unexpected.length === 0;
  return {
    ok,
    schema: INTEGRITY_SCHEMA,
    label: String(manifest.label ?? 'chalko-runtime'),
    root: realRoot,
    verifiedCount,
    totalExpected,
    merkleValid,
    signatureStatus,
    unsignedAllowed,
    mismatches,
    missing,
    unexpected,
    errors,
  };
}

export function parseIntegrityArguments(args) {
  const [operation, ...rest] = args;
  if (!['generate', 'verify'].includes(operation)) throw Error(INTEGRITY_USAGE);
  let folder = null,
    manifest = null,
    privateKey = null,
    publicKey = null,
    keyId = null,
    requireSignature = false,
    allowUnsigned = false,
    allowExtra = false,
    json = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--manifest') {
      if (manifest !== null) throw Error(INTEGRITY_USAGE);
      manifest = rest[++i];
      if (!manifest || manifest.startsWith('-')) throw Error(INTEGRITY_USAGE);
    } else if (arg === '--private-key') {
      if (privateKey !== null) throw Error(INTEGRITY_USAGE);
      privateKey = rest[++i];
      if (!privateKey || privateKey.startsWith('-')) throw Error(INTEGRITY_USAGE);
    } else if (arg === '--public-key') {
      if (publicKey !== null) throw Error(INTEGRITY_USAGE);
      publicKey = rest[++i];
      if (!publicKey || publicKey.startsWith('-')) throw Error(INTEGRITY_USAGE);
    } else if (arg === '--key-id') {
      if (keyId !== null) throw Error(INTEGRITY_USAGE);
      keyId = rest[++i];
      if (!keyId || keyId.startsWith('-')) throw Error(INTEGRITY_USAGE);
    } else if (arg === '--require-signature') {
      if (requireSignature) throw Error(INTEGRITY_USAGE);
      requireSignature = true;
    } else if (arg === '--allow-unsigned') {
      if (allowUnsigned) throw Error(INTEGRITY_USAGE);
      allowUnsigned = true;
    } else if (arg === '--allow-extra') {
      if (allowExtra) throw Error(INTEGRITY_USAGE);
      allowExtra = true;
    } else if (arg === '--json') {
      if (json) throw Error(INTEGRITY_USAGE);
      json = true;
    } else if (arg.startsWith('-') || folder !== null) throw Error(INTEGRITY_USAGE);
    else folder = arg;
  }
  if (operation === 'generate' && (publicKey || requireSignature || allowUnsigned || allowExtra))
    throw Error('--public-key, --require-signature, --allow-unsigned and --allow-extra apply only to verify');
  if (operation === 'verify' && (privateKey || keyId)) throw Error('--private-key and --key-id apply only to generate');
  if (allowUnsigned && requireSignature)
    throw Error('Conflicting options: --allow-unsigned cannot be combined with --require-signature');
  if (allowUnsigned && publicKey)
    throw Error('Conflicting options: --allow-unsigned cannot be combined with --public-key');
  return {
    command: 'integrity',
    operation,
    root: resolve(folder ?? process.cwd()),
    manifest: manifest ?? DEFAULT_MANIFEST_FILE,
    privateKey,
    publicKey,
    keyId,
    requireSignature,
    allowUnsigned,
    allowExtra,
    json,
  };
}

async function readKeyPem(keyPath) {
  const resolved = resolve(keyPath);
  const info = await lstat(resolved);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size > 65536)
    throw Error('Key file must be a bounded regular non-symlink file: ' + keyPath);
  return readFile(resolved, 'utf8');
}

async function resolveContainedManifestPath(realRoot, manifestArg, { forWrite = false } = {}) {
  if (
    typeof manifestArg !== 'string' ||
    !manifestArg ||
    manifestArg.includes(':') ||
    /^[A-Za-z]:/.test(manifestArg) ||
    isAbsolute(manifestArg)
  )
    throw Error('--manifest must be a relative path inside the target root');
  const target = resolve(realRoot, manifestArg);
  const rel = relative(normCase(realRoot), normCase(target));
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    throw Error('--manifest escaped target root');
  const parts = rel.split(sep);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const info = await lstat(cur).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (info && info.isSymbolicLink()) throw Error('Refusing symlink or junction on manifest path: ' + cur);
    if (i < parts.length - 1 && info && !info.isDirectory()) throw Error('Manifest parent is not a directory: ' + cur);
    if (forWrite && i === parts.length - 1 && info && info.isDirectory())
      throw Error('--manifest points to an existing directory: ' + cur);
  }
  if (forWrite) await mkdir(dirname(target), { recursive: true });
  const realParent = await realpath(dirname(target));
  const parentRel = relative(normCase(realRoot), normCase(realParent));
  if (isAbsolute(parentRel) || parentRel === '..' || parentRel.startsWith('..' + sep))
    throw Error('--manifest parent escaped target root');
  return { target, relPosix: rel.replaceAll('\\', '/') };
}

export async function integrityCommand(parsed, { print = console.log } = {}) {
  const realRoot = await realpath(parsed.root);
  if (parsed.operation === 'generate') {
    const privateKeyPem = parsed.privateKey ? await readKeyPem(parsed.privateKey) : null;
    const { target, relPosix } = await resolveContainedManifestPath(realRoot, parsed.manifest, { forWrite: true });
    const manifest = await createIntegrityManifest(realRoot, {
      privateKeyPem,
      keyId: parsed.keyId,
      excludeFiles: [relPosix],
    });
    await atomicWrite(target, JSON.stringify(manifest, null, 2) + '\n', 'utf8', { removeTempOnError: true });
    if (parsed.json) {
      print(
        JSON.stringify(
          {
            ok: true,
            manifestPath: target,
            fileCount: manifest.fileCount,
            merkleRoot: manifest.merkleRoot,
            signed: Boolean(manifest.signature),
          },
          null,
          2,
        ),
      );
    } else {
      print(
        'CHALKO integrity manifest written | ' +
          sanitizeReportText(target) +
          ' | ' +
          manifest.fileCount +
          ' file(s) | merkle ' +
          manifest.merkleRoot.slice(0, 16) +
          (manifest.signature ? ' [ed25519 signed]' : ' [unsigned]'),
      );
    }
    return 0;
  }
  const { target, relPosix } = await resolveContainedManifestPath(realRoot, parsed.manifest, { forWrite: false });
  const info = await lstat(target).catch(e => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size > 8 * 1024 * 1024) {
    const failed = {
      ok: false,
      schema: INTEGRITY_SCHEMA,
      root: realRoot,
      verifiedCount: 0,
      totalExpected: 0,
      merkleValid: false,
      signatureStatus: 'missing',
      mismatches: [],
      missing: [],
      unexpected: [],
      errors: ['Integrity manifest missing or invalid: ' + sanitizeReportText(parsed.manifest)],
    };
    print(
      parsed.json
        ? JSON.stringify(failed, null, 2)
        : 'CHALKO integrity TAMPER/MISSING | ' + sanitizeReportText(failed.errors[0]),
    );
    return 3;
  }
  let manifest;
  try {
    manifest = JSON.parse(await readFile(target, 'utf8'));
  } catch {
    const failed = {
      ok: false,
      schema: INTEGRITY_SCHEMA,
      root: realRoot,
      verifiedCount: 0,
      totalExpected: 0,
      merkleValid: false,
      signatureStatus: 'invalid',
      mismatches: [],
      missing: [],
      unexpected: [],
      errors: ['Integrity manifest is not valid JSON'],
    };
    print(
      parsed.json
        ? JSON.stringify(failed, null, 2)
        : 'CHALKO integrity TAMPER/INVALID | ' + sanitizeReportText(failed.errors[0]),
    );
    return 3;
  }
  if (parsed.publicKey) {
    const resolvedKey = resolve(parsed.publicKey);
    const realKey = await realpath(resolvedKey).catch(() => resolvedKey);
    if (isPathInsideRoot(realRoot, resolvedKey) || isPathInsideRoot(realRoot, realKey)) {
      const failed = {
        ok: false,
        schema: INTEGRITY_SCHEMA,
        root: realRoot,
        verifiedCount: 0,
        totalExpected: 0,
        merkleValid: false,
        signatureStatus: 'invalid_key_location',
        unsignedAllowed: false,
        mismatches: [],
        missing: [],
        unexpected: [],
        errors: ['Public key must be stored outside the verified directory'],
      };
      print(parsed.json ? JSON.stringify(failed, null, 2) : 'CHALKO integrity BLOCKED | ' + failed.errors[0]);
      return 3;
    }
  }
  const publicKeyPem = parsed.publicKey ? await readKeyPem(parsed.publicKey) : null;
  const result = await verifyIntegrityManifest(realRoot, manifest, {
    publicKeyPem,
    requireSignature: parsed.requireSignature ? true : undefined,
    allowUnsigned: Boolean(parsed.allowUnsigned),
    allowExtraFiles: parsed.allowExtra,
    include: null,
    excludeFiles: [relPosix],
  });
  if (parsed.json) {
    print(JSON.stringify(result, null, 2));
  } else {
    const statusLabel = result.ok
      ? result.unsignedAllowed
        ? 'VERIFIED (UNSIGNED: detects accidental corruption only)'
        : 'VERIFIED'
      : 'BLOCKED';
    print(
      'CHALKO integrity ' +
        statusLabel +
        ' | ' +
        result.verifiedCount +
        '/' +
        result.totalExpected +
        ' file(s) | sig ' +
        sanitizeReportText(result.signatureStatus),
    );
    for (const m of result.mismatches)
      print('- Mismatch: ' + sanitizeReportPath(m.path) + ' (' + sanitizeReportText(m.reason) + ')');
    for (const m of result.missing) print('- Missing: ' + sanitizeReportPath(m));
    for (const u of result.unexpected) print('- Unexpected: ' + sanitizeReportPath(u));
    for (const e of result.errors) print('- Error: ' + sanitizeReportText(e));
  }
  return result.ok ? 0 : 3;
}
