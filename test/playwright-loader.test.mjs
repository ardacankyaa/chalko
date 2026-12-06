import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadChromium, PLAYWRIGHT_MISSING } from '../scripts/chalko/playwright-loader.mjs';
import { runUiCheck, browserUnavailable } from '../scripts/chalko/ui-check.mjs';
// Offline: no browser is launched; only module resolution and the UI check's failure path are exercised.
const absent = join(tmpdir(), 'chalko-no-playwright-' + process.pid, 'playwright');

test('a CHALKO_PLAYWRIGHT_PATH that cannot be resolved yields the coded, actionable error', () => {
  assert.throws(
    () => loadChromium({ env: { CHALKO_PLAYWRIGHT_PATH: absent } }),
    e => {
      assert.equal(e.code, PLAYWRIGHT_MISSING);
      assert.equal(PLAYWRIGHT_MISSING, 'CHALKO_PLAYWRIGHT_MISSING');
      assert.equal(e.specifier, absent);
      assert.match(e.message, /npm install playwright/);
      assert.match(e.message, /CHALKO_PLAYWRIGHT_PATH/);
      assert.match(e.message, /UI checks and visual review are unavailable/);
      assert.equal(e.cause?.code, 'MODULE_NOT_FOUND');
      return true;
    },
  );
});
test('the bare playwright package is resolved by default and a module without chromium is refused with the same code', () => {
  const fake = { chromium: { launch() {} } };
  assert.equal(
    loadChromium({
      env: {},
      require: id => {
        assert.equal(id, 'playwright');
        return fake;
      },
    }),
    fake.chromium,
  );
  assert.equal(
    loadChromium({
      env: { CHALKO_PLAYWRIGHT_PATH: '/x/pw' },
      require: id => {
        assert.equal(id, '/x/pw');
        return fake;
      },
    }),
    fake.chromium,
  );
  assert.throws(
    () => loadChromium({ env: {}, require: () => ({}) }),
    e => e.code === PLAYWRIGHT_MISSING && /exports no chromium launcher/.test(e.message),
  );
  const broken = Object.assign(Error('syntax'), { code: 'ERR_BROKEN' });
  assert.throws(
    () =>
      loadChromium({
        env: {},
        require: () => {
          throw broken;
        },
      }),
    e => e === broken,
    'other load failures are not disguised as a missing install',
  );
});
test('without Playwright the UI check reports a failed check with the clear message instead of crashing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko pw missing '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>x</title><main><h1>x</h1></main></html>',
  );
  const saved = process.env.CHALKO_PLAYWRIGHT_PATH;
  process.env.CHALKO_PLAYWRIGHT_PATH = absent;
  t.after(() => {
    if (saved === undefined) delete process.env.CHALKO_PLAYWRIGHT_PATH;
    else process.env.CHALKO_PLAYWRIGHT_PATH = saved;
  });
  const blocked = browserUnavailable();
  assert.match(blocked, /^Playwright is not installed/, 'the built-in check is listed as blocked before it runs');
  assert.match(
    blocked,
    /CHALKO_PLAYWRIGHT_PATH/,
    'the blocked reason carries the loader guidance, not the stale npm ci hint',
  );
  assert.doesNotMatch(blocked, /run npm ci there/);
  const result = await runUiCheck(root, { config: null });
  assert.equal(result.passed, false);
  assert.deepEqual(result.views, []);
  assert.match(result.error, /^Playwright is not installed/);
  assert.match(result.error, /npm install playwright/);
  assert.match(result.text, /Playwright is not installed/);
});
test('browserUnavailable returns the coded loader message and keeps the generic reason for uncoded failures', () => {
  const coded = Object.assign(Error('Playwright is not installed for CHALKO (custom). Set CHALKO_PLAYWRIGHT_PATH.'), {
    code: PLAYWRIGHT_MISSING,
  });
  assert.equal(
    browserUnavailable({
      env: {},
      platform: 'linux',
      exists: () => true,
      load: () => {
        throw coded;
      },
    }),
    coded.message,
  );
  assert.match(
    browserUnavailable({
      env: {},
      platform: 'linux',
      exists: () => true,
      load: () => {
        throw Error('x');
      },
    }),
    /^Playwright is not installed/,
  );
  let seen;
  browserUnavailable({
    env: { CHALKO_PLAYWRIGHT_PATH: absent },
    platform: 'linux',
    exists: () => true,
    load: o => {
      seen = o?.env;
      return {};
    },
  });
  assert.equal(seen?.CHALKO_PLAYWRIGHT_PATH, absent, 'the injected environment reaches the loader');
});
