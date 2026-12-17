import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadChromium, PLAYWRIGHT_MISSING } from '../src/checks/ui/playwright.mjs';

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
