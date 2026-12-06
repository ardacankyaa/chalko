import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { clearCart } from '../../qa/product-output.mjs';
// A product may disable Clear order on an empty cart (aria-disabled); the black-box evaluator's reset step must not time out
// clicking it. The reset skips a disabled Clear; nothing else is relaxed: an order that Clear cannot empty still reaches the
// totals checks and fails them.
test('the evaluator reset clicks an enabled Clear and skips a disabled one instead of timing out', async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright'),
    browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<button id="clear" onclick="this.dataset.clicked=1">Clear order</button>');
  await clearCart(page);
  assert.equal(await page.locator('#clear').getAttribute('data-clicked'), '1');
  for (const attr of ['aria-disabled="true"', 'disabled']) {
    await page.setContent('<button id="clear" ' + attr + ' onclick="this.dataset.clicked=1">Clear order</button>');
    const started = Date.now();
    await clearCart(page);
    assert.ok(Date.now() - started < 5000, 'no click timeout');
    assert.equal(await page.locator('#clear').getAttribute('data-clicked'), null);
  }
});
