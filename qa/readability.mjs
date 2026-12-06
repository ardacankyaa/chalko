import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fingerprint } from '../scripts/chalko/repository.mjs';
import { resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { startServer } from '../scripts/serve.mjs';
import { measureCaptureMetrics } from '../scripts/chalko/capture-metrics.mjs';
import { renderAssetManifest, inspectRenderedResponse } from './rendered-assets.mjs';
import { navigatePanel } from './panel-navigation.mjs';
/** Solid-background visible text only; unsupported rendering is reported, not passed. */
export function inspectReadability() {
  const parse = color => {
    const m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(color);
    return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
  };
  const luminance = rgb =>
    rgb
      .slice(0, 3)
      .map(v => v / 255)
      .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
  const describe = e =>
    e.id
      ? '#' + e.id
      : e.tagName.toLowerCase() +
        [...e.classList]
          .slice(0, 3)
          .map(c => '.' + c)
          .join('');
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT),
    contrast = [],
    unmeasured = [],
    seen = new Set();
  let node,
    scanned = 0,
    truncated = false;
  while ((node = walker.nextNode())) {
    const text = node.textContent.trim(),
      el = node.parentElement;
    if (!/[\p{L}\p{N}]/u.test(text) || !el || el.closest('script,style,[aria-hidden="true"],.brand,:disabled'))
      continue;
    const rect = el.getBoundingClientRect(),
      style = getComputedStyle(el);
    if (!rect.width || !rect.height || (rect.width <= 2 && rect.height <= 2) || style.visibility !== 'visible')
      continue;
    if (++scanned > 3000) {
      truncated = true;
      break;
    }
    const chain = [];
    let unsupported = false;
    for (let p = el; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.opacity !== '1' || s.backgroundImage !== 'none') unsupported = true;
      chain.push(s.backgroundColor);
    }
    const fg = parse(style.color);
    if (unsupported || !fg) {
      unmeasured.push(describe(el));
      continue;
    }
    let bg = [255, 255, 255];
    for (const color of chain.reverse()) {
      const c = parse(color);
      if (!c) {
        unsupported = true;
        break;
      }
      bg = bg.map((v, i) => c[i] * c[3] + v * (1 - c[3]));
    }
    if (unsupported) {
      unmeasured.push(describe(el));
      continue;
    }
    const actual = fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3])),
      a = luminance(actual),
      b = luminance(bg),
      ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const fontSize = parseFloat(style.fontSize),
      required = fontSize >= 24 || (fontSize >= 18.6667 && +style.fontWeight >= 700) ? 3 : 4.5;
    const key = describe(el) + '|' + style.color + '|' + bg.join(',');
    if (ratio < required && !seen.has(key)) {
      seen.add(key);
      contrast.push({
        selector: describe(el),
        text: text.slice(0, 100),
        ratio,
        required,
        fontSize,
        foreground: style.color,
        background: bg,
      });
    }
  }
  const visible = e => {
    const r = e.getBoundingClientRect();
    return r.width && r.height && getComputedStyle(e).visibility === 'visible';
  };
  const smallTargets = [...document.querySelectorAll('button:not(:disabled),select')]
    .filter(visible)
    .filter(e => {
      const r = e.getBoundingClientRect();
      return r.width < 44 || r.height < 44;
    })
    .map(e => ({
      selector: describe(e),
      width: e.getBoundingClientRect().width,
      height: e.getBoundingClientRect().height,
    }));
  const smallCoreText = [
    ...document.querySelectorAll('.metrics p,.phase p,.activity time,.routing-grid p,.demo-notice p,.run-reason'),
  ]
    .filter(visible)
    .filter(e => parseFloat(getComputedStyle(e).fontSize) < 12)
    .map(e => ({ selector: describe(e), fontSize: parseFloat(getComputedStyle(e).fontSize) }));
  const navLabelOverflow = [...document.querySelectorAll('.sidebar .nav')]
    .filter(e => visible(e) && e.scrollWidth > e.clientWidth + 1)
    .map(e => ({ selector: describe(e), width: e.clientWidth, contentWidth: e.scrollWidth }));
  return {
    scanned,
    truncated,
    contrast,
    navLabelOverflow,
    unmeasured: [...new Set(unmeasured)],
    smallTargets,
    smallCoreText,
    overflow: document.documentElement.scrollWidth > innerWidth + 1,
  };
}
export async function verifyReadability({ browser, root, assertions = true }) {
  await mkdir('artifacts', { recursive: true });
  const folder = await mkdtemp(join('artifacts', 'readability-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url)),
    revision = await fingerprint(sourceRoot),
    reports = [],
    errors = [],
    screenshots = [],
    assetBindings = [];
  const manifest = await renderAssetManifest(sourceRoot),
    origin = new URL(root).origin;
  for (const width of [1440, 390, 320])
    for (const language of ['en', 'tr']) {
      const context = await browser.newContext({
        viewport: { width, height: 1000 },
        hasTouch: width < 650,
        isMobile: width < 650,
      });
      try {
        const page = await context.newPage(),
          responses = [];
        page.on('response', response => {
          responses.push(inspectRenderedResponse(response, manifest, origin));
        });
        page.on('pageerror', e => errors.push(e.message));
        page.on('console', m => {
          if (m.type() === 'error') errors.push(m.text());
        });
        await page.goto(new URL('?mode=demo', root).href);
        await page.locator('#language').selectOption(language);
        await page.locator('#pipeline .phase').first().waitFor();
        for (const route of ['overview', 'coverage', 'findings', 'decisions', 'setup', 'skills', 'help', 'snapshots']) {
          await navigatePanel(page, route);
          const result = await page.evaluate(inspectReadability);
          reports.push({ width, language, route, ...result });
          if (route === 'overview' || route === 'setup') {
            const file = width + '-' + language + '-' + route + '.png',
              bytes = await page.screenshot({ fullPage: true });
            await writeFile(join(folder, file), bytes, { flag: 'wx', mode: 0o600 });
            // Measured on the same DOM state immediately after the capture; English overview entries feed the visual packet.
            const measured = route === 'overview' && language === 'en' ? await measureCaptureMetrics(page) : {};
            screenshots.push({
              width,
              language,
              route,
              file,
              sha256: createHash('sha256').update(bytes).digest('hex'),
              bytes: bytes.length,
              ...measured,
            });
          }
        }
        await page.locator('[data-page=overview]').click();
        if (width < 650) {
          await page.locator('#step').tap();
          assert.ok(+(await page.locator('#nav-count').textContent()) > 0);
        }
        // Reach the control with the keyboard, as a keyboard user would. Programmatic focus after a tap does not
        // reliably match :focus-visible in every Chrome build, which would test the browser heuristic, not the panel.
        let reached = false;
        for (let presses = 0; presses < 60 && !reached; presses++) {
          await page.keyboard.press('Tab');
          reached = await page.evaluate(() => document.activeElement?.id === 'step');
        }
        assert.ok(reached, 'The step button must be reachable with Tab at ' + width + 'px (' + language + ')');
        const focus = await page.locator('#step').evaluate(el => ({
          style: getComputedStyle(el).outlineStyle,
          width: parseFloat(getComputedStyle(el).outlineWidth),
        }));
        assert.notEqual(focus.style, 'none', 'Keyboard focus indicator at ' + width + 'px (' + language + ')');
        assert.ok(focus.width >= 2, 'Keyboard focus indicator width at ' + width + 'px (' + language + ')');
        const bindings = (await Promise.all(responses)).filter(Boolean);
        for (const required of ['/style.css', '/app.mjs', '/'])
          if (!bindings.some(b => b.route === required || (required === '/' && b.route === '/index.html')))
            bindings.push({ route: required, matches: false, reason: 'required_asset_unobserved' });
        assetBindings.push({ width, language, bindings });
      } finally {
        await context.close();
      }
    }
  const failures = reports.filter(
    r =>
      r.contrast.length ||
      r.navLabelOverflow.length ||
      r.overflow ||
      r.truncated ||
      r.smallCoreText.length ||
      (r.width < 650 && r.smallTargets.length),
  );
  const endRevision = await fingerprint(sourceRoot),
    sourceStable = revision === endRevision,
    assetsMatched = assetBindings.every(c => c.bindings.every(b => b.matches)),
    passed = sourceStable && assetsMatched && errors.length === 0 && failures.length === 0;
  const report = {
    at: new Date().toISOString(),
    revision,
    endRevision,
    sourceStable,
    assetsMatched,
    assetBindings,
    passed,
    screenshots,
    reports,
    errors,
    failures: failures.length,
    scope:
      'Actual observed same-origin render responses must match the trusted source manifest. 48 declared route/language/viewport states in Chromium. Solid-background text contrast, selected core-text readability, mobile button/select targets, bounded deterministic capture metrics on the English overview views (contrast, overlap, target size, overflow, alt, names, focus indicators), navigation-label containment, overflow, focus outline and one demo tap per mobile context. No full WCAG conformance, screen-reader, physical-device, performance, visual-design judgment or arbitrary journey guarantee.',
  };
  await writeFile(join(folder, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(
    'artifacts/readability-latest.json',
    JSON.stringify({ folder, revision, passed, failures: failures.length, errors: errors.length }, null, 2),
  );
  if (assertions) {
    assert.equal(assetsMatched, true, 'Served render assets differ from current source; rebuild the static preview');
    assert.equal(sourceStable, true, 'Source changed during readability inspection');
    assert.deepEqual(errors, []);
    assert.equal(failures.length, 0, 'Readability issues: ' + JSON.stringify(failures.slice(0, 2)));
  }
  return {
    passed,
    checks: [
      !passed
        ? 'Readability findings recorded; these views do not pass.'
        : 'Declared English/Turkish views pass solid-background contrast, core readability and responsive controls; unsupported renderings stay explicit.',
    ],
    folder,
    reports: reports.length,
    failures: failures.length,
    captureReport: report,
  };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { chromium } = createRequire(import.meta.url)(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright'),
    browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  let server;
  try {
    server = await startServer({ port: 0 });
    console.log(
      JSON.stringify(
        await verifyReadability({ browser, root: server.url, assertions: !process.argv.includes('--collect-only') }),
      ),
    );
  } finally {
    await browser.close();
    await server?.close();
  }
}
