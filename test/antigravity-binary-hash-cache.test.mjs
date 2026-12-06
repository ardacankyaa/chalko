import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rename, rm, stat, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyAntigravityBuild, clearAntigravityDigestCache } from '../scripts/chalko/antigravity.mjs';

async function fixture(t, bytes = Buffer.from('fake antigravity binary')) {
  const dir = await mkdtemp(path.join(tmpdir(), 'chalko-agy-hash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'agy.exe');
  await writeFile(executable, bytes);
  // A whole-second mtime survives the round trip through a Date, so restoring it later is exact.
  const whole = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);
  await utimes(executable, whole, whole);
  const expected = {
    version: '1.5.3',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  let reads = 0;
  const createStream = (file, options) => {
    reads += 1;
    return createReadStream(file, options);
  };
  const verify = (expectedBuild = expected, extra = {}) =>
    verifyAntigravityBuild(
      { executable, deadline: Date.now() + 30000 },
      { expected: expectedBuild, createStream, ...extra },
    );
  clearAntigravityDigestCache();
  return { executable, expected, verify, reads: () => reads };
}

test('same path, size and mtime hash the binary once', async t => {
  const { expected, verify, reads } = await fixture(t);
  for (let i = 0; i < 3; i++) {
    const result = await verify();
    assert.equal(result.qualified, true);
    assert.equal(result.sha256, expected.sha256);
    assert.equal(result.size, expected.size);
  }
  assert.equal(reads(), 1);
});

test('a changed mtime forces a fresh hash', async t => {
  const { executable, verify, reads } = await fixture(t);
  assert.equal((await verify()).qualified, true);
  const later = new Date(Date.now() + 60000);
  await utimes(executable, later, later);
  assert.equal((await verify()).qualified, true);
  assert.equal(reads(), 2);
});

test('adjacent inode values above JavaScript number precision use different digests', async t => {
  const { verify, reads } = await fixture(t);
  let inode = 2n ** 53n;
  const observedTypes = new Set();
  const normalizeStat = st => {
    observedTypes.add(typeof st.ino);
    return new Proxy(st, {
      get(target, key) {
        if (key === 'ino') return inode;
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  for (let i = 0; i < 2; i++) assert.equal((await verify(undefined, { normalizeStat })).qualified, true);
  assert.deepEqual([...observedTypes], ['bigint']);
  assert.equal(reads(), 1, 'an unchanged large inode is cached');
  assert.equal(Number(inode), Number(inode + 1n));
  inode++;
  assert.equal((await verify(undefined, { normalizeStat })).qualified, true);
  assert.equal(reads(), 2, 'the other inode needs a fresh hash even though all other metadata matches');
});

test('a changed size forces a fresh hash and is rejected against the pinned size', async t => {
  const { executable, expected, verify, reads } = await fixture(t);
  assert.equal((await verify()).qualified, true);
  await writeFile(executable, Buffer.from('fake antigravity binary, longer'));
  assert.deepEqual(await verify(), { qualified: false, reason: 'antigravity_build_unqualified' });
  // The size check fails before any read; the new size is re-hashed against its own pin.
  const bytes = Buffer.from('fake antigravity binary, longer');
  const repinned = { ...expected, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.equal((await verify(repinned)).qualified, true);
  assert.equal(reads(), 2);
});

test('a mismatching hash is still rejected, including on a repeat call', async t => {
  const { executable, expected, verify } = await fixture(t);
  const wrong = { ...expected, sha256: '0'.repeat(64) };
  const blocked = { qualified: false, reason: 'antigravity_build_unqualified' };
  assert.deepEqual(await verify(wrong), blocked);
  assert.deepEqual(await verify(wrong), blocked);
  // A cached good digest never vouches for a different pinned digest.
  assert.equal((await verify()).qualified, true);
  assert.deepEqual(await verify(wrong), blocked);
  // Same-size replacement bytes bump the mtime, so the stale digest is not reused.
  await writeFile(executable, Buffer.from('FAKE antigravity binary'));
  const later = new Date(Date.now() + 60000);
  await utimes(executable, later, later);
  assert.deepEqual(await verify(), blocked);
});

const blockedResult = { qualified: false, reason: 'antigravity_build_unqualified' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a replacement file with the same size and restored mtime is hashed again', async t => {
  const { executable, verify, reads } = await fixture(t);
  assert.equal((await verify()).qualified, true);
  const first = await stat(executable);
  await pause(25);
  const other = executable + '.new';
  await writeFile(other, Buffer.from('FAKE antigravity binary')); // same length as the original
  await rename(other, executable);
  await utimes(executable, first.atime, first.mtime);
  const second = await stat(executable);
  assert.equal(second.mtimeMs, first.mtimeMs);
  assert.equal(second.size, first.size);
  assert.deepEqual(await verify(), blockedResult);
  assert.equal(reads(), 2);
});

test('an in-place edit with the original mtime restored is hashed again', async t => {
  const { executable, verify, reads } = await fixture(t);
  assert.equal((await verify()).qualified, true);
  const first = await stat(executable);
  await pause(25);
  await writeFile(executable, Buffer.from('FAKE antigravity binary'));
  await utimes(executable, first.atime, first.mtime); // ctime still moves even though mtime is restored
  const second = await stat(executable);
  assert.equal(second.mtimeMs, first.mtimeMs);
  assert.equal(second.size, first.size);
  assert.deepEqual(await verify(), blockedResult);
  assert.equal(reads(), 2);
});

test('a file without a stable identity (ino 0) is never served from the cache', async t => {
  const { verify, reads } = await fixture(t);
  const noIdentity = st =>
    new Proxy(st, {
      get: (target, key) => {
        if (key === 'ino') return 0n;
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  for (let i = 0; i < 3; i++) {
    const result = await verify(undefined, { normalizeStat: noIdentity });
    assert.equal(result.qualified, true);
  }
  assert.equal(reads(), 3);
});

test('a missing dev is also treated as no stable identity', async t => {
  const { verify, reads } = await fixture(t);
  const noDev = st =>
    new Proxy(st, {
      get: (target, key) => {
        if (key === 'dev') return undefined;
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  for (let i = 0; i < 2; i++) assert.equal((await verify(undefined, { normalizeStat: noDev })).qualified, true);
  assert.equal(reads(), 2);
});
