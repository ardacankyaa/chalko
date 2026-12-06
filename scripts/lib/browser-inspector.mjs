import { loadChromium } from '../chalko/playwright-loader.mjs';
import { mkdir, access, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
export function createBrowserInspector({ evidenceRoot, channel = process.env.CHALKO_BROWSER_CHANNEL }) {
  let browserPromise, currentRun;
  const cache = new Map();
  async function browser() {
    if (!browserPromise)
      browserPromise = (async () => {
        const chromium = loadChromium();
        let selected = channel;
        if (!selected) {
          try {
            await access(chromium.executablePath());
          } catch {
            selected = 'chrome';
          }
        }
        return chromium.launch({ headless: true, ...(selected ? { channel: selected } : {}) });
      })();
    return browserPromise;
  }
  async function observe(job, context, fresh = false) {
    const id = job.id.split(':')[0];
    if (currentRun !== id) {
      currentRun = id;
      cache.clear();
    }
    const key = context.project.root + '|' + id + '|' + job.pass + '|' + context.area.id;
    if (!fresh && cache.has(key)) return cache.get(key);
    const area = context.area,
      base = new URL(context.project.baseUrl),
      url = new URL(area.path, base);
    if (url.origin !== base.origin) throw Error('Browser scope must stay on the configured app origin.');
    const instance = await browser();
    const session = await instance.newContext({
      viewport: area.viewport || { width: 1440, height: 1100 },
      locale: area.language === 'tr' ? 'tr-TR' : 'en-GB',
    });
    try {
      await session.route('**/*', route => {
        const target = new URL(route.request().url());
        return target.origin === base.origin ? route.continue() : route.abort();
      });
      const page = await session.newPage(),
        errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
      });
      const response = await page.goto(url.href, { timeout: 15000, waitUntil: 'domcontentloaded' });
      await page.locator('main h1').first().waitFor({ state: 'attached', timeout: 8000 });
      if (await page.locator('#language').count()) await page.locator('#language').selectOption(area.language || 'en');
      const projectIdentity = page.locator('#connected-project');
      await projectIdentity.waitFor({ state: 'visible', timeout: 8000 });
      const active = page.locator('.page:not([hidden])'),
        heading = await active.locator('h1').first().textContent();
      const unnamed = await active
        .locator('input:not([type=hidden]),select,textarea')
        .evaluateAll(nodes =>
          nodes
            .filter(e => !e.labels?.length && !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby'))
            .map(e => e.id || e.name || e.tagName),
        );
      const geometry = await page.evaluate(() => ({
        viewport: innerWidth,
        document: document.documentElement.scrollWidth,
      }));
      const targetRoot = await projectIdentity.textContent();
      const runId = job.id.split(':')[0];
      if (!/^run-[A-Za-z0-9-]+$/.test(runId) || !/^[A-Za-z0-9-]+$/.test(area.id)) throw Error('Invalid evidence path.');
      const folder = join(evidenceRoot, runId, 'pass-' + job.pass);
      await mkdir(folder, { recursive: true });
      // Each observation/attempt is immutable, including retries of the same job.
      const evidenceName = area.id + '-' + job.kind + '-' + randomUUID();
      const screenshot = join(folder, evidenceName + '.png'),
        image = await page.screenshot({ fullPage: true });
      await writeFile(screenshot, image, { flag: 'wx', mode: 0o600 });
      const screenshotHash = createHash('sha256').update(image).digest('hex');
      const outcomes = { functionality: [], usability: [], visual: [] };
      const add = (category, key, title, expected, actual, severity = 'medium') =>
        outcomes[category].push({
          key,
          title,
          severity,
          expected,
          actual,
          evidence: [screenshot],
          reproduction: [
            'Open ' + url.href,
            'Use ' + (area.language || 'en') + ' at ' + (area.viewport?.width || 1440) + 'px',
            'Inspect ' + category + ' behavior.',
          ],
        });
      if (!response?.ok())
        add(
          'functionality',
          'page-response',
          'Page did not load successfully',
          'HTTP success',
          String(response?.status()),
        );
      if (errors.length)
        add(
          'functionality',
          'browser-errors',
          'Browser errors in the declared view',
          'No uncaught browser error',
          errors.join('; ').slice(0, 4000),
        );
      if (!heading?.trim())
        add(
          'functionality',
          'page-heading',
          'The declared view has no visible heading',
          'A visible page heading',
          'No heading text',
        );
      if (targetRoot !== context.project.root)
        add(
          'functionality',
          'wrong-project',
          'The connected project context does not match',
          'Project root: ' + context.project.root,
          'Displayed root: ' + targetRoot,
        );
      if (unnamed.length)
        add(
          'usability',
          'unlabelled-input',
          'Inputs lack accessible labels',
          'Every visible input has a label',
          unnamed.join(', '),
        );
      if (geometry.document > geometry.viewport + 1)
        add(
          'visual',
          'document-overflow',
          'The page overflows its viewport',
          'Document width within ' + geometry.viewport + 'px',
          'Actual width ' + geometry.document + 'px',
        );
      const result = {
        jobId: job.id,
        kind: job.kind,
        areaId: area.id,
        pass: job.pass,
        heading,
        geometry,
        errors,
        outcomes,
        screenshot,
        screenshotHash,
        checks: [
          'HTTP response',
          'Visible page heading',
          'Browser errors',
          'Input labels',
          'Document overflow',
          'Connected project identity',
        ],
      };
      await writeFile(join(folder, evidenceName + '.json'), JSON.stringify(result, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      cache.set(key, result);
      return result;
    } finally {
      await session.close();
    }
  }
  return {
    async inspect(job, context, finding) {
      if (!['scan', 'confirm', 'verify'].includes(job.kind))
        return { blocked: true, reason: 'This browser inspector cannot modify application source.' };
      const observed = await observe(job, context, job.kind !== 'scan');
      if (job.kind === 'scan') return { findings: observed.outcomes[job.category] };
      const repeated = observed.outcomes[finding.category].some(f => f.key === finding.key);
      if (job.kind === 'confirm')
        return {
          confirmed: repeated,
          reason: (repeated ? 'Reproduced' : 'Not reproduced') + ' in a fresh browser context. ' + observed.screenshot,
        };
      if (job.kind === 'verify') return { passed: !repeated, evidence: [observed.screenshot] };
      return { blocked: true, reason: 'This browser inspector cannot modify application source.' };
    },
    async close() {
      if (browserPromise) {
        try {
          await (await browserPromise).close();
        } catch {}
      }
    },
  };
}
