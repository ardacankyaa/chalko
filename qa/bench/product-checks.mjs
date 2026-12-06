import { readFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import {
  JOURNEYS_TOTAL_WALL_MS,
  readProductJourneys,
  runProductJourney,
} from '../../scripts/chalko/product-journeys.mjs';
import { measureCaptureMetricsWithExamples, LAYOUT_METRICS } from '../../scripts/chalko/capture-metrics.mjs';
import { fingerprint } from '../../scripts/chalko/repository.mjs';
import { runCommand } from '../../scripts/chalko/process.mjs';
import { PUBLIC_CHECK, digest } from './fixture.mjs';
import { startProductPreview } from './product-fixture.mjs';
import { checkProductUX } from './product-ux-checks.mjs';
import { evaluateProductOutput } from '../product-output.mjs';
const require = createRequire(import.meta.url);
/** A typed input rejection is evidence that checks could not run, never a pass. */
export function blockedProductEvidence(error, { sourceRevision }) {
  if (error.code !== 'invalid_product_journey') throw error;
  const failure = { code: error.code, path: error.path, reason: error.message };
  return {
    schema: 1,
    sourceRevision,
    passed: false,
    discoveryFailure: failure,
    checks: [{ id: 'journey-input', status: 'blocked', exitCode: null, output: JSON.stringify(failure) }],
    images: [],
    states: [],
    interactionChecks: [],
    scope:
      'Configured checks and screenshots were not executed because declared journey input is invalid. No input was removed, defaulted or treated as a passed assertion.',
  };
}
export async function registeredProductChecks(selectedRoot, { fullProduct } = {}) {
  const root = await realpath(resolve(selectedRoot)),
    revision = await fingerprint(root),
    startedAt = new Date().toISOString();
  const file = join(root, 'checks/public.mjs'),
    stat = await lstat(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    digest(await readFile(file, 'utf8')) !== digest(PUBLIC_CHECK)
  )
    throw Error('Original public validation changed');
  let views = ['desktop', 'mobile'];
  const configPath = join(root, 'chalko.config.json');
  try {
    const info = await lstat(configPath);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size > 65536 ||
      (await realpath(configPath)) !== configPath
    )
      throw Error('Invalid registered capture configuration');
    const config = JSON.parse(await readFile(configPath, 'utf8')),
      configured = config.visualReview?.views;
    fullProduct ??=
      Array.isArray(config.checks) &&
      config.checks.some(
        c => c?.id === 'product-contracts' && Array.isArray(c.command) && c.command.at(-1) === '--full-product',
      );
    if (configured !== undefined) {
      if (
        !Array.isArray(configured) ||
        ![JSON.stringify(views), JSON.stringify([...views, 'desktop-populated', 'mobile-populated'])].includes(
          JSON.stringify(configured),
        )
      )
        throw Error('Registered producer cannot capture the requested views');
      views = configured;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const journeys = await readProductJourneys(root);
  const receipt = await runCommand({
    command: [
      process.execPath,
      '--permission',
      '--frozen-intrinsics',
      '--no-warnings',
      '--allow-fs-read=' + root,
      'checks/public.mjs',
    ],
    cwd: root,
    timeoutMs: 10000,
    maxOutputBytes: 16000,
  });
  const { chromium } = require(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright');
  let browser, preview;
  try {
    preview = await startProductPreview(root);
    browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } }),
      page = await context.newPage(),
      errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', e => errors.push(e.message));
    const product = await evaluateProductOutput(page, preview.url),
      images = [],
      states = [],
      interactionChecks = [];
    if (fullProduct) {
      await page.setViewportSize({ width: 1440, height: 1100 });
      const ux = await checkProductUX(page, preview.url);
      product.checks.push(...ux);
      product.passed &&= ux.every(c => c.passed);
    }
    const sharedDeadline = performance.now() + JOURNEYS_TOTAL_WALL_MS;
    for (const plan of journeys) {
      const journeyPage = await context.newPage();
      try {
        interactionChecks.push(
          await runProductJourney(journeyPage, preview.url, plan, { sourceRevision: revision, sharedDeadline }),
        );
      } finally {
        await journeyPage.close().catch(() => {});
      }
    }
    for (const id of views) {
      const width = id.startsWith('desktop') ? 1440 : 390,
        height = id.startsWith('desktop') ? 1100 : 1000;
      await page.setViewportSize({ width, height });
      await page.goto(preview.url);
      await page.locator('#quantity').waitFor();
      if (id.endsWith('-populated')) {
        await page.locator('#reservation').selectOption('none');
        for (const [index, quantity] of ['2', '1'].entries()) {
          if (index === 1 && id.startsWith('mobile')) await page.locator('#reservation').selectOption('active');
          await page.locator('#quantity').fill(quantity);
          await page.locator('#add').click();
        }
        states.push({
          viewId: id,
          state: 'populated',
          steps: [
            'Open a fresh order',
            'Use no reservation',
            'Add quantity 2',
            ...(id.startsWith('mobile') ? ['Switch to an active reservation'] : []),
            'Add quantity 1',
          ],
          observed: {
            reservation: await page.locator('#reservation').inputValue(),
            cart: await page.locator('#cart').innerText(),
            quote: await page.locator('#quote').innerText(),
          },
          scope: 'Actual rendered state; no usability or correctness conclusion inferred.',
        });
      }
      const data = await page.screenshot({ fullPage: true, animations: 'disabled' });
      if (data.length > 4 * 1024 * 1024) throw Error('Screenshot exceeds registered limit');
      const sha256 = createHash('sha256').update(data).digest('hex');
      // Layout signals are measured after the screenshot, so the image is unchanged (development plan G01).
      const measured = await measureCaptureMetricsWithExamples(page),
        pick = o => Object.fromEntries(LAYOUT_METRICS.filter(k => Object.hasOwn(o, k)).map(k => [k, o[k]]));
      images.push({
        id,
        data,
        sha256,
        expectedHash: sha256,
        width: data.readUInt32BE(16),
        height: data.readUInt32BE(20),
        metrics: pick(measured.metrics),
        metricInfo: pick(measured.metricInfo),
        examples: pick(measured.examples),
      });
    }
    const endRevision = await fingerprint(root);
    if (endRevision !== revision) throw Error('Product changed during registered checks');
    return {
      schema: 1,
      sourceRevision: revision,
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: receipt.exitCode === 0 && product.passed && !errors.length && interactionChecks.every(c => c.passed),
      checks: [
        { id: 'public-smoke', exitCode: receipt.exitCode, output: receipt.output ?? '' },
        {
          id: 'rendered-product',
          exitCode: product.passed && !errors.length ? 0 : 1,
          output: JSON.stringify({ checks: product.checks, errors }),
        },
      ],
      images,
      states,
      interactionChecks,
      scope:
        'Public fixed smoke plus eight declared browser checks' +
        (fullProduct ? ' and four full-product UX checks' : '') +
        ' and configured empty/populated desktop/mobile captures. Images require actual visual assessment; no hidden oracle, arbitrary command or production access.',
    };
  } finally {
    await browser?.close();
    await preview?.close();
  }
}
