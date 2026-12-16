import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rename, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { replaceFile, REPLACE_RETRY_WAITS_MS } from '../scripts/../src/platform/atomic-replace.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-atomic-replace-'));
  t.after(async () => {
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  const source = join(root, 'state.tmp'),
    target = join(root, 'state.json');
  await writeFile(source, 'new complete record');
  await writeFile(target, 'old complete record');
  return { source, target };
}
test('transient Windows replacement locks preserve the old record until one complete replacement succeeds', async t => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const f = await fixture(t);
    let attempts = 0;
    await replaceFile(f.source, f.target, {
      platform: 'win32',
      renameFile: async (...args) => {
        attempts++;
        assert.equal(await readFile(f.target, 'utf8'), 'old complete record');
        if (attempts < 3) throw Object.assign(Error('Sharing conflict'), { code });
        await rename(...args);
      },
    });
    assert.equal(await readFile(f.target, 'utf8'), 'new complete record');
    assert.equal(attempts, 3);
    await assert.rejects(access(f.source), { code: 'ENOENT' });
  }
});
test('persistent replacement failure stays bounded and never deletes the last checkpoint', async t => {
  const f = await fixture(t);
  let attempts = 0;
  const waits = [];
  await assert.rejects(
    replaceFile(f.source, f.target, {
      platform: 'win32',
      sleep: async ms => {
        waits.push(ms);
      },
      renameFile: async () => {
        attempts++;
        throw Object.assign(Error('Still locked'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(attempts, REPLACE_RETRY_WAITS_MS.length + 1);
  assert.deepEqual(waits, REPLACE_RETRY_WAITS_MS);
  assert.ok(waits.reduce((a, b) => a + b, 0) <= 6000, 'total wait is capped');
  assert.equal(await readFile(f.target, 'utf8'), 'old complete record');
  assert.equal(await readFile(f.source, 'utf8'), 'new complete record');
});
test('unrelated errors and other platforms are not hidden by replacement retries', async t => {
  for (const [platform, code] of [
    ['win32', 'EIO'],
    ['linux', 'EPERM'],
  ]) {
    const f = await fixture(t);
    let attempts = 0;
    await assert.rejects(
      replaceFile(f.source, f.target, {
        platform,
        renameFile: async () => {
          attempts++;
          throw Object.assign(Error('Permanent failure'), { code });
        },
      }),
      { code },
    );
    assert.equal(attempts, 1);
    assert.equal(await readFile(f.target, 'utf8'), 'old complete record');
  }
});
test('a Windows lock held for seconds, past the earlier 0.6 s budget, is outlasted without touching the old record', async t => {
  const f = await fixture(t);
  let attempts = 0,
    waited = 0;
  await replaceFile(f.source, f.target, {
    platform: 'win32',
    sleep: async ms => {
      waited += ms;
    },
    renameFile: async (...args) => {
      attempts++;
      assert.equal(await readFile(f.target, 'utf8'), 'old complete record');
      if (waited < 2000) throw Object.assign(Error('Held by a reader'), { code: 'EPERM' });
      await rename(...args);
    },
  });
  assert.ok(attempts > 7, 'needed more than the earlier 7 attempts: ' + attempts);
  assert.equal(await readFile(f.target, 'utf8'), 'new complete record');
});
