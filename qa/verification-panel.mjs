import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from '../scripts/serve.mjs';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import { navigatePanel } from './panel-navigation.mjs';
const require = createRequire(import.meta.url),
  { chromium } = require(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright');
const root = await mkdtemp(join(tmpdir(), 'chalko-panel-')),
  checks = [],
  errors = [];
let app, browser;
await mkdir('artifacts', { recursive: true });
try {
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const value=1;');
  const config = {
    mode: 'adapter',
    project: { root: root.replaceAll('\\', '/'), baseUrl: 'http://127.0.0.1/' },
    goal: 'Isolated status view fixture',
    areas: [{ id: 'home', label: 'Home', path: '/#overview' }],
    policy: { cleanPasses: 2, maxCalls: 20, autoRepair: false },
  };
  app = await startServer({
    projectRoot: root,
    staticRoot: resolve('dist'),
    port: 0,
    local: true,
    config,
    inspector: { inspect: async () => ({ findings: [] }), close: async () => {} },
  });
  browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } }),
    page = await context.newPage();
  let offline = false;
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && !offline) errors.push(message.text());
  });
  let releaseFirstPoll;
  const firstPoll = new Promise(done => (releaseFirstPoll = done));
  await page.route('**/api/local/session', async route => {
    await firstPoll;
    await route.continue();
  });
  try {
    await page.goto(app.url + '?mode=live');
    assert.equal(await page.locator('#overview-service-steps').isVisible(), false);
  } finally {
    releaseFirstPoll();
  }
  await page.locator('#local-project').waitFor();
  assert.equal(app.controller.snapshot().state.calls, 0);
  assert.equal(await page.locator('#review-context').isVisible(), false);
  assert.equal(await page.locator('#local-goal').textContent(), config.goal);
  assert.equal(await page.locator('#page-overview h1').textContent(), 'Overview');
  assert.match(await page.locator('#overview-title').textContent(), /Browser review queue/);
  assert.equal(await page.locator('#page-overview h2').first().textContent(), 'Repository verification');
  await page.locator('#overview-verification-gate').filter({ hasText: 'No CLI task' }).waitFor();
  const nextCommands = ['chalko preflight . --agent claude', 'chalko audit . --checks-only --trust-checks'].join(
    String.fromCharCode(10),
  );
  assert.equal(await page.locator('#overview-next-steps code').textContent(), nextCommands);
  assert.equal(
    await page.locator('#overview-service-steps').isVisible(),
    false,
    'A running service needs no start steps.',
  );
  assert.equal(await page.locator('#overview-verification-link').isVisible(), true);
  assert.match(
    await page.locator('#overview-next-steps').textContent(),
    /--trust-checks authorizes.*execute project code/,
  );
  assert.match(
    await page.locator('#overview-verification-detail').textContent(),
    /Run these two commands from the project folder/,
  );
  assert.equal(await page.locator('#run').isVisible(), false);
  assert.equal(await page.locator('#step').isVisible(), false);
  assert.equal(await page.locator('#local-start').isVisible(), true);
  assert.equal(await page.locator('#verification-project').isVisible(), false);
  await navigatePanel(page, 'verification');
  await page.locator('#verification-gate').filter({ hasText: 'No CLI task' }).waitFor();
  assert.equal(await page.locator('#verification-next-steps code').textContent(), nextCommands);
  assert.equal(
    await page.locator('#verification-detail').textContent(),
    await page.locator('#overview-verification-detail').textContent(),
  );
  assert.equal(await page.locator('#local-project').isVisible(), false);
  checks.push('Browser actions and CLI evidence are in separate views without starting a review or an agent.');
  // Real npm command; deterministic injected reviewer controls only source-report
  // states for this view test. This is not native provider/source-quality evidence.
  const task = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(task, {
    invokeAgent: async o => ({
      status: 'completed',
      exitCode: 0,
      usage: { inputTokens: 10, outputTokens: 5 },
      text: JSON.stringify({
        findings: [],
        reviewedFiles: JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
      }),
    }),
  });
  const refresh = async expected => {
    await page.locator('#verification-refresh').click();
    await page
      .locator('#verification-gate')
      .filter({ hasText: new RegExp('^' + expected + '$') })
      .waitFor();
    await page.waitForFunction(() => !document.getElementById('verification-refresh').disabled);
  };
  await refresh('Verified');
  assert.equal(await page.locator('#verification-checks').textContent(), '1 / 1');
  assert.equal(await page.locator('#overview-verification-checks').textContent(), '1 / 1');
  assert.equal(await page.locator('#overview-verification-scopes').textContent(), '2 / 2');
  assert.equal(await page.locator('#verification-next-steps').isVisible(), false);
  assert.equal(await page.locator('#overview-next-steps').isVisible(), false);
  assert.equal(await page.locator('#verification-scopes').textContent(), '2 / 2');
  checks.push('Stored controlled task shows actual current command evidence and declared source coverage.');
  await writeFile(join(root, 'app.js'), 'export const value=2;');
  await refresh('Needs review');
  assert.equal(await page.locator('#verification-scopes').textContent(), '0 / 2');
  assert.equal(await page.locator('#verification-checks').textContent(), '0 / 1');
  assert.equal(JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8')).calls, task.calls);
  assert.equal(app.controller.snapshot().state.calls, 0);
  await page.screenshot({ path: 'artifacts/verification-desktop.png', fullPage: true });
  checks.push('Explicit refresh invalidates old checks/reviews after an edit without dispatching more work.');
  await page.locator('#language').selectOption('tr');
  assert.equal(await page.locator('#verification-gate').textContent(), 'İnceleme gerekli');
  assert.match(await page.locator('#verification-state').textContent(), /İnceleme gerekli/);
  assert.doesNotMatch(await page.locator('#verification-state').textContent(), /needs_review/);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'artifacts/verification-mobile.png', fullPage: true });
  checks.push('English/Turkish status and refresh controls fit desktop and 390/320px mobile layouts.');
  const broken = '{"private":"MUST-NOT-LEAK"}';
  await writeFile(join(root, '.chalko/task.json'), broken);
  await refresh('Kanıt okunamadı');
  assert.equal(await page.locator('#verification-body').isVisible(), false);
  assert.ok(!(await page.locator('body').textContent()).includes('MUST-NOT-LEAK'));
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), broken);
  checks.push('Corrupt private state becomes a generic unavailable view without changing or exposing its payload.');
  offline = true;
  await context.setOffline(true);
  await page.locator('#verification-gate').filter({ hasText: 'Bağlantı kesildi' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('#verification-refresh').isDisabled(), true);
  assert.equal(
    await page.locator('#verification-service-steps').isVisible(),
    true,
    'An offline service shows how to start it.',
  );
  assert.equal(await page.locator('#verification-next-steps').isVisible(), false);
  checks.push('Disconnected view identifies the last snapshot and disables refresh until reconnection.');
  assert.deepEqual(errors, []);
  await writeFile(
    'artifacts/verification-panel-report.json',
    JSON.stringify(
      {
        checks,
        errors,
        fixture: 'Injected source reviewer; real local command and HTTP/browser execution; no provider calls.',
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed: checks.length, checks, errors }, null, 2));
} finally {
  await browser?.close();
  await app?.close();
  const rel = relative(resolve(tmpdir()), resolve(root));
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || !rel.startsWith('chalko-panel-'))
    throw Error('Unsafe cleanup target');
  await rm(root, { recursive: true, force: true });
}
