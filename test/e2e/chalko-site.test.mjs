import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { browserUnavailable } from '../../scripts/chalko/ui-check.mjs';
import { loadChromium } from '../../scripts/chalko/playwright-loader.mjs';
import { parseInstallArguments } from '../../scripts/chalko/hooks.mjs';

test('the local product page previews a checks-only hook for every agent without network access', async t => {
  const unavailable = browserUnavailable();
  if (unavailable) return t.skip(unavailable);
  const browser = await loadChromium().launch({
    channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome',
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => errors.push(request.url()));
  await page.route(/^https?:/, route => route.abort());
  await page.goto(new URL('../../site/index.html', import.meta.url).href);
  await page.evaluate(() => document.fonts.ready);
  for (const agent of ['codex', 'antigravity', 'claude']) {
    await page.selectOption('#client', agent);
    assert.equal(
      await page.innerText('#preview'),
      'chalko preflight . --entry gate --agent ' + agent + ' --checks-only',
    );
    const command = (await page.innerText('#hook')).split(' ');
    assert.deepEqual(command.splice(0, 2), ['chalko', 'install-hooks']);
    const parsed = parseInstallArguments(command);
    assert.equal(parsed.harness, agent);
    assert.equal(parsed.flags.dryRun, true);
    assert.equal(parsed.options.checksOnly, true);
    assert.equal(parsed.options.trustChecks, true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  await page.locator('summary').nth(1).press('Enter');
  await page.getByText('Repair requested', { exact: true }).waitFor({ timeout: 4000 });
  await page.locator('summary').nth(2).press('Enter');
  await page.getByText('Verified', { exact: true }).waitFor({ timeout: 4000 });
  assert.equal(await page.locator('details[open]').count(), 1);
  assert.deepEqual(errors, []);
});
