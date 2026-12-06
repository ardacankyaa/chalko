import { verificationPreview } from './preview.mjs';
import { navigatePanel } from './panel-navigation.mjs';
import { createRequire } from 'node:module';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createRun, nextJob, claimJob } from '../src/engine.mjs';
import { rememberDecision } from '../src/memory.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright');
let preview;
await mkdir('artifacts', { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const checks = [],
  errors = [];
try {
  preview = await verificationPreview();
  const root = preview.url;
  for (const [width, language] of [
    [1440, 'en'],
    [390, 'tr'],
    [320, 'en'],
  ]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    const demo = createRun();
    rememberDecision(demo, { topic: 'Existing demo', rule: 'Keep this decision.', source: 'QA fixture' });
    await context.addInitScript(saved => {
      if (!localStorage.getItem('chalko.state.v2')) localStorage.setItem('chalko.state.v2', JSON.stringify(saved));
    }, demo);
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text());
    });
    const snapshot = createRun({
      mode: 'adapter',
      project: { root: 'C:/Projects/Review App', baseUrl: 'http://localhost:3000/' },
      goal: 'Validate <img src=x onerror="window.unexpected=true"> as plain text.',
      areas: [{ id: 'one', label: 'Actual imported work', risk: 'low' }],
      policy: { autoRepair: false },
    });
    const job = nextJob(snapshot);
    claimJob(snapshot, job.id);
    await page.goto(new URL('?mode=demo#snapshots', root).href);
    await page.locator('#language').selectOption(language);
    await page.locator('#import-state').setInputFiles({
      name: 'actual-review.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(snapshot)),
    });
    await navigatePanel(page, 'overview');
    await page.locator('#review-context').waitFor({ state: 'visible' });
    assert.doesNotMatch(
      await page.locator('.demo-badge').textContent(),
      /DEMO/i,
      'A real imported review must not be labelled as a demo.',
    );
    assert.equal(await page.locator('.demo-notice').isVisible(), false);
    assert.equal(await page.locator('#review-target').textContent(), snapshot.project.root);
    assert.equal(await page.locator('#review-goal').textContent(), snapshot.goal);
    assert.equal(await page.locator('#review-context img').count(), 0);
    assert.equal(await page.evaluate(() => window.unexpected), undefined);
    assert.equal(await page.locator('#run').isVisible(), false);
    assert.equal(await page.locator('#step').isVisible(), false);
    await navigatePanel(page, 'decisions');
    assert.equal(await page.locator('#decision-form button').isDisabled(), true);
    await page.reload();
    await navigatePanel(page, 'overview');
    assert.equal(await page.locator('#review-goal').textContent(), snapshot.goal);
    assert.equal(await page.locator('#run').isDisabled(), true);
    await navigatePanel(page, 'snapshots');
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#export-state').click();
    const download = await downloadPromise;
    await download.saveAs('artifacts/snapshot-' + width + '.json');
    const exported = JSON.parse(await readFile('artifacts/snapshot-' + width + '.json', 'utf8'));
    assert.deepEqual(exported, snapshot, 'A read-only view must not recover or rewrite in-flight jobs.');
    const sibling = await context.newPage();
    await sibling.goto(new URL('?mode=demo', root).href);
    assert.equal(
      await sibling.locator('#review-context').isVisible(),
      false,
      'Snapshots must not leak into another tab.',
    );
    await sibling.close();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'Snapshot view overflow at ' + width,
    );
    await navigatePanel(page, 'overview');
    if (width !== 320) await page.screenshot({ path: 'artifacts/snapshot-' + width + '.png', fullPage: true });
    await page.locator('#reset').click();
    assert.equal(await page.locator('#review-context').isVisible(), false);
    await navigatePanel(page, 'decisions');
    assert.match(await page.locator('#decisions-list').textContent(), /Keep this decision/);
    await page.reload();
    assert.match(await page.locator('#decisions-list').textContent(), /Keep this decision/);
    checks.push(
      'Snapshot labels, text rendering, reload, read-only export and return to demo at ' + width + 'px / ' + language,
    );
    await context.close();
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  const fetched = createRun({
    mode: 'adapter',
    project: { root: 'C:/Fetched', baseUrl: 'http://localhost:3000' },
    goal: 'Fetched snapshot',
  });
  await page.route('https://raw.githubusercontent.com/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fetched) }),
  );
  await page.goto(new URL('?mode=demo#snapshots', root).href);
  await page.locator('#github-demo > summary').click();
  await page.locator('#repo').fill('example/review');
  await page.locator('#fetch-github').click();
  await navigatePanel(page, 'overview');
  await page.locator('#review-context').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#review-goal').textContent(), 'Fetched snapshot');
  assert.match(await page.locator('#review-source').textContent(), /example\/review/);
  await page.reload();
  assert.equal(await page.locator('#review-goal').textContent(), 'Fetched snapshot');
  await page.evaluate(() => sessionStorage.setItem('chalko.snapshot.v1', '{"bad":"state"}'));
  await page.reload();
  assert.equal(await page.locator('#review-context').isVisible(), false);
  checks.push('A fetched snapshot restores read-only; invalid session storage falls back to the demo.');
  await context.close();
  const blockedContext = await browser.newContext();
  await blockedContext.addInitScript(() =>
    Object.defineProperty(window, 'sessionStorage', {
      value: {
        getItem() {
          return null;
        },
        setItem() {
          throw Error('Storage denied');
        },
        removeItem() {},
      },
    }),
  );
  const blockedPage = await blockedContext.newPage();
  await blockedPage.goto(new URL('?mode=demo#snapshots', root).href);
  await blockedPage.locator('#import-state').setInputFiles({
    name: 'temporary.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(fetched)),
  });
  await navigatePanel(blockedPage, 'overview');
  await blockedPage.locator('#review-context').waitFor();
  assert.match(await blockedPage.locator('#snapshot-retention').textContent(), /Temporary view/);
  assert.equal(await blockedPage.locator('#run').isDisabled(), true);
  await blockedPage.reload();
  assert.equal(await blockedPage.locator('#review-context').isVisible(), false);
  checks.push('Unavailable session storage is explicitly labelled temporary and stays read-only.');
  await blockedContext.close();
  assert.deepEqual(errors, []);
  await writeFile('artifacts/snapshot-report.json', JSON.stringify({ checks, errors }, null, 2));
  console.log(JSON.stringify({ passed: checks.length, checks, errors }, null, 2));
} finally {
  try {
    await browser.close();
  } finally {
    await preview?.close();
  }
}
