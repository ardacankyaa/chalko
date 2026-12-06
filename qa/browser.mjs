import { verifyReadability } from './readability.mjs';
import { verifyVisualRepair } from './visual-repair.mjs';
import { verifyCaptureMetrics } from './capture-metrics.mjs';
import { publishPanelCapture } from './visual-capture.mjs';
import { verificationPreview } from './preview.mjs';
import { navigatePanel } from './panel-navigation.mjs';
import { verifyBrowserEvidence } from './browser-evidence.mjs';
import { createRun } from '../src/engine.mjs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright');
await mkdir('artifacts', { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1100 },
  locale: 'tr-TR',
  timezoneId: 'Europe/Istanbul',
  permissions: ['clipboard-read', 'clipboard-write'],
});
const page = await context.newPage();
const errors = [];
const checks = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.clock.install({ time: new Date('2026-10-21T12:00:00+03:00') });
let preview;
try {
  preview = await verificationPreview();
  const root = preview.url;
  await page.goto(new URL('?mode=demo', root).href);
  await page.locator('#pipeline .phase').first().waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.equal(await page.locator('#page-overview h1').textContent(), 'Overview');
  assert.equal(await page.locator('#breadcrumb').textContent(), 'Overview');
  assert.equal(await page.locator('#overview-title').textContent(), 'Review demo');
  assert.match(await page.locator('#overview-intro').textContent(), /simulated findings.*No model calls/);
  const overviewHeadings = await page.locator('#page-overview h2').allTextContents();
  assert.equal(overviewHeadings[0], 'Repository verification', 'Repository verification leads the overview.');
  assert.equal(await page.locator('#overview-verification-gate').textContent(), 'Not connected');
  // Without a local service the panel shows how to start it, not audit commands that would not start it.
  assert.equal(await page.locator('#overview-service-steps').isVisible(), true);
  assert.equal(
    await page.locator('#overview-service-steps code').textContent(),
    ['npm run build', 'npm run dev'].join(String.fromCharCode(10)),
  );
  assert.equal(await page.locator('#overview-next-steps').isVisible(), false);
  assert.equal(await page.locator('#overview-verification-link').isVisible(), false);
  assert.equal(await page.locator('#overview-verification-gate').getAttribute('role'), null);
  await page.evaluate(() => (location.hash = '#verification'));
  await page.locator('#page-verification h1').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#page-verification h1').textContent(), 'Repository verification');
  assert.equal(await page.locator('#verification-service-steps').isVisible(), true);
  assert.equal(
    await page.locator('#verification-service-steps code').textContent(),
    ['npm run build', 'npm run dev'].join(String.fromCharCode(10)),
  );
  assert.equal(await page.locator('#verification-next-steps').isVisible(), false);
  await page.evaluate(() => (location.hash = '#overview'));
  await page.locator('#page-overview h1').waitFor({ state: 'visible' });
  checks.push('English is the default even in a Turkish browser locale.');
  await page.locator('#step').click();
  assert.equal(await page.locator('#nav-count').textContent(), '1');
  await page.locator('#language').selectOption('tr');
  assert.equal(await page.locator('html').getAttribute('lang'), 'tr');
  await page.locator('[data-page=findings]').click();
  assert.match(await page.locator('#findings-list').textContent(), /çift ödeme/);
  assert.match(await page.locator('#metric-calls').textContent(), /^1 /);
  await page.reload();
  assert.equal(await page.locator('#language').inputValue(), 'tr');
  await page.locator('#language').selectOption('en');
  assert.match(await page.locator('#findings-list').textContent(), /duplicate payments/);
  checks.push('Turkish is optional and persistent; switching locale preserves the queue and localizes demo findings.');
  await page.locator('[data-page=coverage]').click();
  assert.equal(await page.locator('#job-rows tr').count(), 6);
  assert.equal(await page.locator('#job-rows').getByText('Repair', { exact: true }).count(), 0);
  checks.push('Finding does not end discovery; six coverage rows remain.');
  await page.locator('[data-page=overview]').click();
  await page.locator('#run').click();
  await page.clock.runFor(22000);
  assert.equal(await page.locator('#status').textContent(), 'Complete');
  assert.match(await page.locator('#metric-resolved').textContent(), /^3/);
  assert.match(await page.locator('#metric-clean').textContent(), /^2/);
  checks.push('Full demo resolves three faults and completes two clean passes.');
  await page.locator('[data-page=decisions]').click();
  await page.locator('input[name=topic]').fill('Yuvarlama');
  await page.locator('textarea[name=rule]').fill('Yuvarlama farkını ödeme öncesi açıkça göster.');
  await page.locator('#decision-form button').click();
  assert.match(await page.locator('#decisions-list').textContent(), /Yuvarlama/);
  await page.reload();
  assert.match(await page.locator('#decisions-list').textContent(), /Yuvarlama/);
  await page.locator('#language').selectOption('tr');
  assert.match(await page.locator('#decisions-list').textContent(), /Yuvarlama/);
  await page.locator('#language').selectOption('en');
  checks.push('Decision and completed run survive reload.');
  await page.locator('[data-page=skills]').click();
  const cursorFormat = page.locator('[data-format=cursor]');
  await cursorFormat.focus();
  await cursorFormat.press('Enter');
  assert.equal(await cursorFormat.evaluate(el => el === document.activeElement), true);
  assert.equal(await cursorFormat.getAttribute('aria-pressed'), 'true');
  assert.match(await page.locator('#skill-code').textContent(), /alwaysApply: false/);
  await page.locator('[data-format=codex]').click();
  await page.locator('#copy-skill').click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^---\r?\nname: harness-review/);
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#download-skill').click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), 'SKILL.md');
  await download.saveAs('artifacts/downloaded-SKILL.md');
  await page.locator('[data-format=mcp]').click();
  assert.equal(JSON.parse(await page.locator('#skill-code').textContent()).mcpServers.chalko.command, 'node');
  await page.screenshot({ path: 'artifacts/desktop-skills.png', fullPage: true });
  checks.push('Native export, clipboard, actual file download and MCP configuration work.');
  await page.locator('[data-page=setup]').click();
  assert.equal(await page.locator('#setup-harness').inputValue(), 'claude');
  assert.deepEqual(
    await page
      .locator('#setup-harness optgroup')
      .evaluateAll(groups => groups.map(g => [g.label, [...g.querySelectorAll('option')].map(o => o.value)])),
    [
      ['Primary harnesses', ['claude', 'codex', 'codex-exec', 'antigravity', 'antigravity-desktop']],
      ['Other harnesses (experimental)', ['opencode', 'cursor', 'opencode-v2', 'deepseek', 'omp', 'generic']],
    ],
  );
  assert.equal(await page.locator('#setup-cli-hint').innerText(), 'chalko preflight <project> --agent claude');
  await page.locator('#setup-harness').selectOption('codex');
  assert.equal(
    await page.locator('#setup-cli-hint').innerText(),
    'chalko preflight <project> --agent codex --client-mode codex-interactive',
  );
  assert.match(await page.locator('#page-setup [data-i18n="setup.cliFallback"]').innerText(), /scripts\/chalko\.mjs/);
  assert.equal(await page.locator('input[name=hubRoot]').inputValue(), '');
  assert.equal(await page.locator('input[name=projectRoot]').inputValue(), '');
  await page.locator('#setup-form button[type=submit]').click();
  assert.equal(await page.locator('#setup-output').isVisible(), false);
  assert.equal(await page.locator('#download-setup-guide').isDisabled(), true);
  await page.locator('#setup-form input[name=hubRoot]').fill('C:/Tools/CHALKO');
  await page.locator('#setup-form input[name=projectRoot]').fill('C:/Projects/Shop App');
  await page.locator('#setup-form input[name=route]').fill('/checkout');
  await page.locator('#setup-form button[type=submit]').click();
  const contract = JSON.parse(await page.locator('#setup-code').textContent());
  assert.equal(contract.policy.autoRepair, false);
  assert.equal(contract.project.root, 'C:/Projects/Shop App');
  const mcpSelector = page.locator('[data-setup-file=mcp]');
  await mcpSelector.focus();
  await mcpSelector.press('Enter');
  assert.equal(await mcpSelector.evaluate(el => el === document.activeElement), true);
  assert.equal(await mcpSelector.getAttribute('aria-pressed'), 'true');
  assert.ok((await page.locator('#setup-code').textContent()).includes('[mcp_servers.chalko]'));
  assert.equal(await page.locator('#setup-path').textContent(), '.codex/config.toml');
  const guideDownload = page.waitForEvent('download');
  await page.locator('#download-setup-guide').click();
  const guide = await guideDownload;
  assert.equal(guide.suggestedFilename(), 'chalko-setup.md');
  const guideText = await readFile(await guide.path(), 'utf8');
  assert.ok(guideText.includes("\nchalko preflight 'C:/Projects/Shop App'\n"));
  assert.ok(guideText.includes("\nnode 'C:/Tools/CHALKO/scripts/chalko.mjs' preflight 'C:/Projects/Shop App'\n"));
  assert.ok(!guideText.includes('node scripts/chalko.mjs'));
  assert.ok(guideText.includes('## .codex/config.toml'));
  assert.ok(guideText.includes('## first-review-prompt.txt'));
  await page.screenshot({ path: 'artifacts/desktop-integration.png', fullPage: true });
  await page.locator('#setup-harness').selectOption('cursor');
  assert.equal(await page.locator('#copy-setup').isDisabled(), true);
  assert.equal(await page.locator('#download-setup-guide').isDisabled(), true);
  await page.locator('#setup-form button[type=submit]').click();
  await page.locator('[data-setup-file=mcp]').click();
  assert.equal(await page.locator('#setup-path').textContent(), '.cursor/mcp.json');
  assert.equal(JSON.parse(await page.locator('#setup-code').textContent()).mcpServers.chalko.command, 'node');
  await page.locator('#copy-setup').click();
  assert.equal(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).mcpServers.chalko.command, 'node');
  await page.locator('[data-setup-file=prompt]').click();
  assert.match(await page.locator('#setup-code').textContent(), /claim_review_job/);
  checks.push(
    'Project setup generates scoped review JSON, Codex TOML, Cursor JSON, the first prompt and a downloadable setup guide; changing inputs invalidates stale exports.',
  );
  await page.locator('#setup-harness').selectOption('antigravity');
  assert.equal(await page.locator('#download-setup-guide').isDisabled(), true);
  await page.locator('#setup-form button[type=submit]').click();
  await page.locator('[data-setup-file=mcp]').click();
  assert.equal(await page.locator('#setup-path').textContent(), '.agents/mcp_config.json');
  const agyServer = JSON.parse(await page.locator('#setup-code').textContent()).mcpServers.chalko;
  assert.equal(agyServer.command, 'node');
  assert.equal(agyServer.args[0], 'C:/Tools/CHALKO/scripts/mcp-server.mjs');
  await page.locator('[data-setup-file=skill]').click();
  assert.equal(await page.locator('#setup-path').textContent(), '.agents/skills/harness-review/SKILL.md');
  const agyGuideDownload = page.waitForEvent('download');
  await page.locator('#download-setup-guide').click();
  const agyGuide = await agyGuideDownload,
    agyGuideText = await readFile(await agyGuide.path(), 'utf8');
  assert.match(
    agyGuideText,
    /\nchalko install-hooks 'C:\/Projects\/Shop App' --harness antigravity --trust-checks --dry-run\n/,
  );
  assert.match(agyGuideText, /checks only/);
  assert.match(agyGuideText, /cannot wake a stopped host/);
  assert.ok(!agyGuideText.includes('--agent claude'));
  await page.locator('[data-setup-file=mcp]').click();
  await mkdir('artifacts/antigravity-integration-20261111', { recursive: true });
  await agyGuide.saveAs('artifacts/antigravity-integration-20261111/chalko-setup.md');
  await page.screenshot({ path: 'artifacts/antigravity-integration-20261111/desktop-setup.png', fullPage: true });
  checks.push(
    'Antigravity CLI/desktop setup generates workspace MCP and skill paths and downloads a checks-only hook preview without selecting another provider or promising host wake-up.',
  );
  await navigatePanel(page, 'help');
  assert.equal(await page.locator('#page-help h1').textContent(), 'Help');
  assert.equal(await page.locator('#breadcrumb').textContent(), 'Help');
  assert.match(await page.locator('#page-help').textContent(), /Repository verification/);
  assert.doesNotMatch(await page.locator('#page-help').textContent(), /CLI verification/);
  for (const [alias, route, heading] of [
    ['research', 'help', 'Help'],
    ['github', 'snapshots', 'Snapshots'],
    ['memory', 'decisions', 'Decisions'],
  ]) {
    await page.goto(new URL('?mode=demo#' + alias, root).href);
    assert.equal(await page.locator('#page-' + route + ' h1').isVisible(), true, alias + ' alias shows its page');
    assert.equal(await page.locator('#page-' + route + ' h1').textContent(), heading);
    assert.equal(await page.evaluate(() => location.hash), '#' + route, alias + ' is replaced by the current route');
    assert.equal(await page.locator('#breadcrumb').textContent(), heading);
  }
  for (const junk of ['constructor', 'toString', '__proto__', 'nope']) {
    await page.goto(new URL('?mode=demo#' + junk, root).href);
    assert.equal(await page.locator('#page-overview h1').isVisible(), true, '#' + junk + ' shows Overview');
    assert.equal(await page.evaluate(() => location.hash), '#overview', '#' + junk + ' leaves a clean hash');
  }
  const historyBefore = await page.evaluate(() => history.length);
  await page.evaluate(() => (location.hash = '#github'));
  await page.locator('#page-snapshots h1').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => location.hash), '#snapshots');
  assert.equal(await page.evaluate(() => history.length), historyBefore + 1, 'An alias adds no extra history entry.');
  assert.equal(
    await page.locator('#page-snapshots h1').evaluate(el => el === document.activeElement),
    true,
    'Route changes move focus to the page heading.',
  );
  assert.equal(
    await page.locator('#page-snapshots h1').evaluate(el => getComputedStyle(el).outlineStyle),
    'none',
    'A programmatically focused heading draws no focus box.',
  );
  await page.screenshot({ path: 'artifacts/desktop-help.png', fullPage: true });
  await page.locator('[data-page=snapshots]').click();
  assert.equal(await page.locator('#github-control').isVisible(), false);
  await page.locator('#github-demo > summary').click();
  await page.locator('#github-control-block > summary').click();
  const control = page.locator('#github-control');
  assert.equal(await control.getAttribute('aria-disabled'), 'true');
  const disabledStyle = await control.evaluate(el => {
    const style = getComputedStyle(el);
    return [style.opacity, style.cursor];
  });
  assert.deepEqual(disabledStyle, ['0.5', 'default'], 'The unavailable control link looks disabled.');
  await control.click({ force: true });
  assert.match(await page.locator('#toast').textContent(), /owner[/]repo/);
  await page.evaluate(() => (document.getElementById('toast').textContent = ''));
  const tabsBefore = page.context().pages().length;
  await control.focus();
  await page.keyboard.press('Enter');
  assert.match(
    await page.locator('#toast').textContent(),
    /owner[/]repo/,
    'Enter on the unavailable link explains why.',
  );
  assert.equal(page.context().pages().length, tabsBefore, 'Enter on the unavailable link opens nothing.');
  await page.locator('#repo').fill('example/chalko-fixture');
  assert.equal(await control.getAttribute('aria-disabled'), 'false');
  assert.equal(
    await control.getAttribute('href'),
    'https://github.com/example/chalko-fixture/actions/workflows/control.yml',
  );
  assert.equal(await control.getAttribute('target'), '_blank');
  await control.evaluate(el => {
    el.addEventListener('click', event => event.preventDefault());
    el.click();
  });
  assert.equal(
    await page.evaluate(() => localStorage.getItem('chalko.repo')),
    'example/chalko-fixture',
    'A valid click on the control link remembers the repository.',
  );
  assert.match(await control.getAttribute('rel'), /noopener/);
  assert.match(await page.locator('#github-control-block').textContent(), /Run workflow/);
  assert.equal(await page.locator('[data-command]').count(), 0, 'Issue drafts are gone.');
  await page.locator('#repo').fill('not a repo');
  assert.equal(await control.getAttribute('href'), null);
  await page
    .locator('#import-state')
    .setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"schemaVersion":999}') });
  await page
    .locator('#toast')
    .filter({ hasText: /Could not open checkpoint/ })
    .waitFor({ state: 'visible' });
  assert.match(await page.locator('#toast').textContent(), /Could not open checkpoint/);
  const blockedRun = createRun({ mode: 'adapter', areas: [{ id: 'checkout', label: 'Checkout' }] });
  blockedRun.jobs[0].status = 'blocked';
  blockedRun.jobs[0].reason = 'Missing test account credentials for /checkout';
  blockedRun.status = 'partial';
  await page.locator('#import-state').setInputFiles({
    name: 'blocked.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(blockedRun)),
  });
  await page
    .locator('#toast')
    .filter({ hasText: /Checkpoint opened/ })
    .waitFor({ state: 'visible' });
  await navigatePanel(page, 'coverage');
  assert.match(
    await page.locator('#job-rows tr').first().locator('.queue-reason').textContent(),
    /Missing test account credentials for \/checkout/,
  );
  await page.screenshot({ path: 'artifacts/desktop-blocked-coverage.png', fullPage: true });
  await navigatePanel(page, 'overview');
  await page.locator('#reset').click();
  await navigatePanel(page, 'snapshots');
  checks.push('Coverage displays the blocked job reason clearly when imported.');
  checks.push(
    'Old #research, #github and #memory hashes redirect without a history entry, the control workflow link is built from the validated repository and invalid inputs are rejected.',
  );
  await navigatePanel(page, 'overview');
  await page.locator('#reset').click();
  await page.locator('#reset-dialog').waitFor();
  assert.match(await page.locator('#reset-description').textContent(), /saved decisions/);
  await page.locator('#reset-dialog button[value=cancel]').click();
  await navigatePanel(page, 'decisions');
  assert.match(await page.locator('#decisions-list').textContent(), /Yuvarlama/);
  await page.locator('[data-page=overview]').click();
  await page.locator('#reset').click();
  await page.locator('#reset-dialog button[value=reset]').click();
  await page.locator('#reset-dialog').waitFor({ state: 'hidden' });
  await navigatePanel(page, 'decisions');
  assert.equal(await page.locator('#decisions-list article').count(), 0);
  await navigatePanel(page, 'overview');
  checks.push('Starting a new demo requires confirmation before it discards saved decisions; Cancel preserves them.');
  await page.locator('#quota').click();
  assert.match(await page.locator('#status').textContent(), /quota/);
  await page.clock.runFor(14000);
  assert.match(await page.locator('#metric-calls').textContent(), /^1 /);
  await page.clock.runFor(2500);
  assert.ok(parseInt(await page.locator('#metric-calls').textContent(), 10) > 1);
  checks.push('Quota prevents calls before deadline and auto-resumes without another prompt.');
  await page.locator('#reset').click();
  await page.locator('#quota').click();
  await page.locator('#pause').click();
  await page.clock.runFor(20000);
  assert.equal(await page.locator('#status').textContent(), 'Paused');
  assert.match(await page.locator('#metric-calls').textContent(), /^1 /);
  await page.locator('#pause').click();
  await page.clock.runFor(1000);
  assert.ok(parseInt(await page.locator('#metric-calls').textContent(), 10) > 1);
  await page.locator('#reset').click();
  await page.clock.runFor(5000);
  await page.screenshot({ path: 'artifacts/desktop-final.png', fullPage: true });
  checks.push('User pause takes precedence over automatic quota recovery.');
  for (const width of [320, 390, 768]) {
    const mobile = await browser.newContext({ viewport: { width, height: 844 }, locale: 'tr-TR' });
    const p = await mobile.newPage();
    p.on('pageerror', e => errors.push(e.message));
    await p.goto(new URL('?mode=demo', root).href);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Overflow at ' + width);
    await navigatePanel(p, 'coverage');
    const status = p.locator('#job-rows tr').first().locator('td').first(),
      table = p.locator('#page-coverage table');
    assert.ok(await status.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
    assert.ok(await table.evaluate(el => el.clientWidth === el.scrollWidth));
    if (width === 390) await p.screenshot({ path: 'artifacts/mobile-coverage.png', fullPage: true });
    await navigatePanel(p, 'skills');
    assert.ok(
      await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'Skill overflow at ' + width,
    );
    await navigatePanel(p, 'setup');
    await p.locator('input[name=hubRoot]').fill('C:/Tools/CHALKO');
    await p.locator('input[name=projectRoot]').fill('C:/Projects/Shop App');
    await p.locator('#setup-form button[type=submit]').click();
    assert.ok(
      await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'Setup overflow at ' + width,
    );
    if (width === 390) {
      const blockedMobile = createRun({ mode: 'adapter', areas: [{ id: 'checkout', label: 'Checkout' }] });
      blockedMobile.jobs[0].status = 'blocked';
      blockedMobile.jobs[0].reason = 'Missing test account credentials for /checkout';
      blockedMobile.status = 'partial';
      await navigatePanel(p, 'snapshots');
      await p.locator('#import-state').setInputFiles({
        name: 'blocked-mobile.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(blockedMobile)),
      });
      await p
        .locator('#toast')
        .filter({ hasText: /Checkpoint opened|Durum kaydı açıldı/ })
        .waitFor({ state: 'visible' });
      await navigatePanel(p, 'coverage');
      assert.match(
        await p.locator('#job-rows tr').first().locator('.queue-reason').textContent(),
        /Missing test account credentials for \/checkout/,
      );
      assert.ok(
        await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        'Blocked coverage overflow at 390',
      );
      await p.screenshot({ path: 'artifacts/mobile-blocked-coverage.png', fullPage: true });
      await navigatePanel(p, 'overview');
      await p.locator('#reset').click();
      await navigatePanel(p, 'skills');
      await p.screenshot({ path: 'artifacts/mobile-skills.png', fullPage: true });
      await navigatePanel(p, 'overview');
      await p.screenshot({ path: 'artifacts/mobile-overview.png', fullPage: true });
    }
    await mobile.close();
  }
  checks.push(
    'The mobile menu reaches secondary pages and coverage shows status without horizontal scrolling at 320, 390 and 768 px.',
  );
  for (const prefix of ['harnesshub', 'revunio', 'vyrun']) {
    const legacy = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const previousRun = createRun();
    previousRun.goal = 'Previously saved review';
    await legacy.addInitScript(
      ({ saved, prefix }) => {
        localStorage.setItem(prefix + '.state.v2', JSON.stringify(saved));
        localStorage.setItem(prefix + '.language', 'tr');
        localStorage.setItem(prefix + '.auto.v2', 'false');
        localStorage.setItem(prefix + '.repo', 'example/previous-repo');
        sessionStorage.setItem(prefix + '.preferredView', 'demo');
      },
      { saved: previousRun, prefix },
    );
    const oldPage = await legacy.newPage();
    await oldPage.goto(new URL('?mode=demo', root).href);
    assert.equal(await oldPage.locator('#language').inputValue(), 'tr');
    await oldPage.locator('#step').click();
    const migrated = await oldPage.evaluate(() => JSON.parse(localStorage.getItem('chalko.state.v2')));
    assert.equal(migrated.runId, previousRun.runId);
    assert.equal(migrated.goal, previousRun.goal);
    assert.match(await oldPage.title(), /^CHALKO/);
    assert.equal(await oldPage.locator('#repo').inputValue(), 'example/previous-repo');
    await oldPage.locator('[data-page=skills]').click();
    // The page switches on the asynchronous hashchange event, so wait for it before reading the breadcrumb.
    await oldPage.locator('#page-skills h1').waitFor({ state: 'visible' });
    assert.equal(
      await oldPage.locator('#breadcrumb').textContent(),
      'Dışa aktarma',
      'Migrated language shows on screen.',
    );
    assert.equal(await oldPage.locator('#page-skills h1').textContent(), 'Dışa aktarma');
    assert.doesNotMatch(await oldPage.locator('#export-note').textContent(), /\[[^\]]+\]/);
    assert.equal(await oldPage.locator('.development-skills').count(), 0, 'Internal development tools are not listed.');
    assert.match(await oldPage.locator('#skill-code').textContent(), /name: harness-review/);
    assert.ok(
      (await oldPage.locator('#skill-code').textContent()).length > 1000,
      'The portable review skill is exported.',
    );
    assert.equal(await oldPage.evaluate(() => sessionStorage.getItem('chalko.preferredView')), 'demo');
    await legacy.close();
  }
  checks.push(
    'CHALKO preserves legacy demo state and language; the exports screen lists only the portable review skill and config exports.',
  );
  const readability = await verifyReadability({ browser, root });
  checks.push(...readability.checks);
  const { capturePacketHash } = await publishPanelCapture({
    sourceRoot: process.cwd(),
    readabilityFolder: readability.folder,
    report: readability.captureReport,
  });
  checks.push(
    'Two English overview captures are published privately for the configured visual worker; no model review is implied.',
  );
  checks.push(...(await verifyBrowserEvidence()).checks);
  checks.push(...(await verifyVisualRepair()).checks);
  checks.push(...(await verifyCaptureMetrics({ browser })).checks);
  assert.deepEqual(errors, []);
  await writeFile('artifacts/browser-report.json', JSON.stringify({ checks, errors }, null, 2));
  console.log(JSON.stringify({ passed: checks.length, errors, checks, capturePacketHash }, null, 2));
} finally {
  try {
    await context.close();
  } finally {
    try {
      await browser.close();
    } finally {
      await preview?.close();
    }
  }
}
