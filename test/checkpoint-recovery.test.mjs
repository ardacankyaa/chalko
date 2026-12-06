import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { ownCheckpoint } from '../scripts/lib/checkpoint-lock.mjs';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-lock-race-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(dir));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(dir, { recursive: true, force: true });
  });
  return join(dir, 'checkpoint.json');
}
async function deadPid() {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await new Promise((ok, bad) => {
    child.once('error', bad);
    child.once('exit', ok);
  });
  return child.pid;
}
test('two stale-owner observers cannot both acquire the same checkpoint', async t => {
  const path = await fixture(t),
    pid = await deadPid();
  await writeFile(path + '.lock', JSON.stringify({ pid, nonce: 'dead-owner' }));
  let seen = 0,
    allObserved,
    firstAcquired;
  const both = new Promise(r => (allObserved = r)),
    acquired = new Promise(r => (firstAcquired = r));
  const first = ownCheckpoint(path, {
    onStaleOwner: async () => {
      if (++seen === 2) allObserved();
      await both;
    },
  }).then(release => {
    firstAcquired();
    return release;
  });
  const second = ownCheckpoint(path, {
    onStaleOwner: async () => {
      if (++seen === 2) allObserved();
      await both;
      await acquired;
    },
  });
  const results = await Promise.allSettled([first, second]);
  try {
    assert.equal(
      results.filter(r => r.status === 'fulfilled').length,
      1,
      'Stale recovery granted two simultaneous owners',
    );
    const owner = JSON.parse(await readFile(path + '.lock', 'utf8'));
    assert.equal(owner.pid, process.pid);
  } finally {
    for (const r of results) if (r.status === 'fulfilled') await r.value();
  }
});
test('a definitely dead recovery guard is reclaimed without granting two owners', async t => {
  const path = await fixture(t),
    pid = await deadPid(),
    stale = JSON.stringify({ pid, nonce: 'dead-owner' });
  await writeFile(path + '.lock', stale);
  await writeFile(path + '.lock.recovery', stale);
  const results = await Promise.allSettled([ownCheckpoint(path), ownCheckpoint(path)]);
  try {
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(JSON.parse(await readFile(path + '.lock', 'utf8')).pid, process.pid);
    await assert.rejects(access(path + '.lock.recovery'), { code: 'ENOENT' });
  } finally {
    for (const r of results) if (r.status === 'fulfilled') await r.value();
  }
});

test('a live or ambiguous recovery guard is preserved', async t => {
  const path = await fixture(t),
    pid = await deadPid(),
    stale = JSON.stringify({ pid, nonce: 'dead-owner' });
  await writeFile(path + '.lock', stale);
  for (const guard of [JSON.stringify({ pid: process.pid, nonce: 'live-reaper' }), '{']) {
    await writeFile(path + '.lock.recovery', guard);
    await assert.rejects(ownCheckpoint(path), /recovery guard/i);
    assert.equal(await readFile(path + '.lock', 'utf8'), stale);
    assert.equal(await readFile(path + '.lock.recovery', 'utf8'), guard);
  }
});
