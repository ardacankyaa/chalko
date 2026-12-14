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
  const video = page.locator('#story');
  assert.equal(await video.getAttribute('aria-describedby'), 'transcript');
  assert.match(await page.innerText('#transcript'), /same agent/);
  assert.equal(await page.locator('#real-run video').isVisible(), false);
  await page.goto(new URL('../../site/index.html#real-run', import.meta.url).href);
  await page.locator('#real-run video').waitFor({ state: 'visible' });
  assert.match(await page.innerText('#terminal-note'), /simulated Claude Code Stop events/);
  assert.match(await page.innerText('#real-run'), /regression test/);
  await page.locator('#real-run video').evaluate(element => element.play());
  await page.locator('#real-run summary').click();
  await page.waitForFunction(() => document.querySelector('#real-run video').paused);
  assert.ok(await page.locator('#real-run video').evaluate(element => Math.abs(element.duration - 63) < 0.5));
  await page.locator('#audit-example summary').click();
  assert.match(await page.innerText('#evidence'), /Needs review/);
  assert.match(await page.innerText('#audit-example'), /expected 20, received 4/);
  await page.locator('#audit-example video').evaluate(element => element.play());
  await page.locator('#audit-example summary').click();
  await page.waitForFunction(() => document.querySelector('#audit-example video').paused);
  await video.evaluate(async element => {
    await element.play();
    element.pause();
  });
  assert.ok(
    await video.evaluate(
      element =>
        element.duration > 19 && element.duration < 21 && element.videoWidth === 1920 && element.videoHeight === 1080,
    ),
  );
  await page.locator('#install summary').click();
  assert.equal(await page.locator('#install a[href="https://github.com/ardacankyaa/chalko/issues/1"]').count(), 1);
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
  await page.locator('#workflow summary').nth(1).press('Enter');
  await page.getByText('Repair requested', { exact: true }).waitFor({ timeout: 4000 });
  await page.locator('#workflow summary').nth(2).press('Enter');
  await page.getByText('Verified', { exact: true }).waitFor({ timeout: 4000 });
  assert.equal(await page.locator('#workflow details[open]').count(), 1);
  assert.deepEqual(errors, []);
});
