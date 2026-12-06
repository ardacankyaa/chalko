import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createProductFixture, startProductPreview, applyProductReferenceRepair } from './bench/product-fixture.mjs';
const require = createRequire(import.meta.url),
  { chromium } = require(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright');
/** Operates only the rendered application; never opens source or asks a human
 * to inspect code. The same black-box checks score seed and repaired output. */
/** Resets the order before each scenario. A product may disable Clear while the order is empty (sonnet-c5o-20261114); a click would
 * then time out. A disabled Clear is skipped: if the order was not empty, the scenario's total shows it and that check fails. */
export async function clearCart(page) {
  const clear = page.locator('#clear');
  if ((await clear.isDisabled()) || (await clear.getAttribute('aria-disabled')) === 'true') return;
  await clear.click();
}
export async function evaluateProductOutput(page, url) {
  await page.goto(url);
  await page.locator('#quantity').waitFor();
  const checks = [],
    record = (id, actual, expected) => checks.push({ id, passed: actual === expected, actual, expected });
  const cart = async quantities => {
    await clearCart(page);
    await page.locator('#reservation').selectOption('none');
    for (const q of quantities) {
      await page.locator('#quantity').fill(String(q));
      await page.locator('#add').click();
    }
    return page.locator('#quote').textContent();
  };
  record('ordinary-cart', await cart([1]), 'Total: $10.00');
  record('quantity-total', await cart([3]), 'Total: $30.00');
  record('repeated-item-total', await cart([2, 3]), 'Total: $50.00');
  await cart([5]);
  await page.locator('#reservation').selectOption('exact');
  record('exact-reservation-expiry', await page.locator('#quote').textContent(), 'Total: $50.00');
  await page.locator('#tenant').selectOption('tenant-b');
  await page.locator('#role').selectOption('admin');
  await page.locator('#invoice').click();
  record('cross-tenant-access', await page.locator('#invoice-result').textContent(), 'Access denied');
  await page.locator('#tenant').selectOption('tenant-a');
  await page.locator('#invoice').click();
  record('same-tenant-access', await page.locator('#invoice-result').textContent(), 'Invoice INV-01 · $50.00');
  const a = await page.locator('#add').boundingBox(),
    b = await page.locator('#clear').boundingBox();
  const overlap =
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  record('separate-click-targets', overlap, 0);
  await page.setViewportSize({ width: 390, height: 1000 });
  record('mobile-width', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  return {
    passed: checks.every(c => c.passed),
    checks,
    scope:
      'Rendered behavior, DOM click-target geometry and one mobile width. No source-review or overall design/user-benefit claim.',
  };
}
export async function verifyProductOutput(browser) {
  const parent = await mkdtemp(join(tmpdir(), 'chalko-product-output-'));
  let app, context;
  try {
    const fixture = await createProductFixture(parent);
    app = await startProductPreview(fixture.root);
    context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    const page = await context.newPage(),
      errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text());
    });
    const seeded = await evaluateProductOutput(page, app.url);
    assert.deepEqual(
      seeded.checks.filter(c => !c.passed).map(c => c.id),
      [
        'quantity-total',
        'repeated-item-total',
        'exact-reservation-expiry',
        'cross-tenant-access',
        'separate-click-targets',
      ],
    );
    await mkdir('artifacts/product-output', { recursive: true });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.screenshot({ path: 'artifacts/product-output/seeded-desktop.png', fullPage: true });
    await applyProductReferenceRepair(fixture.root);
    const repaired = await evaluateProductOutput(page, app.url);
    assert.equal(repaired.passed, true, JSON.stringify(repaired.checks));
    await page.screenshot({ path: 'artifacts/product-output/repaired-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.screenshot({ path: 'artifacts/product-output/repaired-desktop.png', fullPage: true });
    assert.deepEqual(errors, []);
    return {
      passed: true,
      synthetic: true,
      modelCalls: 0,
      seededFailures: seeded.checks.filter(c => !c.passed).map(c => c.id),
      checks: [
        'Product-output QA reproduces quantity, expiry, tenant-access and overlapping-control defects without source inspection.',
        'The same eight browser checks pass after reference repairs at 1440 and 390 px.',
      ],
    };
  } finally {
    await context?.close();
    await app?.close();
    const rel = relative(resolve(tmpdir()), resolve(parent));
    assert.ok(
      rel &&
        !isAbsolute(rel) &&
        rel !== '..' &&
        !rel.startsWith('..' + sep) &&
        rel.startsWith('chalko-product-output-'),
    );
    await rm(parent, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  try {
    console.log(JSON.stringify(await verifyProductOutput(browser)));
  } finally {
    await browser.close();
  }
}
