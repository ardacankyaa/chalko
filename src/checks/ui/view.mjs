// One route at one viewport: load it under the request policy, wait for it to settle, take a screenshot and measure it.
import { createHash } from 'node:crypto';
import { compare, renderedText } from './assertions.mjs';
import { newContext, originOf, requestAllowed } from './browser.mjs';
import { MOBILE_MAX_WIDTH } from './config.mjs';
import { CUT_METRICS, MEASURE_CAPS, measureCaptureMetricsWithExamples } from './metrics.mjs';

const NAV_TIMEOUT_MS = 20000;
const IDLE_TIMEOUT_MS = 5000;
const BLANK_WAIT_MS = 10000;
const MEDIA_WAIT_MS = 10000;
/** Claude takes images up to 8000 px a side, and 16.7 megapixels keeps a shot in reach of both reviewers; a longer page is shot down
 * to that, and says so. */
const MAX_SHOT_SIDE = 8000;
const MAX_SHOT_PIXELS = 16777216;

// A readable part, cut to a length a file name can carry, and a digest of the exact route and viewport: routes that read alike, such
// as /reports/summary.html and /reports-summary.html, or that differ only in case or query, keep their own screenshot.
export const viewId = (route, viewport) =>
  (route
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
    .replace(/-$/, '') || 'root') +
  '-' +
  viewport.join('x') +
  '-' +
  createHash('sha256')
    .update(route + '\0' + viewport.join('x'))
    .digest('hex')
    .slice(0, 8);
export const sideOf = viewport => (viewport[0] < MOBILE_MAX_WIDTH ? 'mobile' : 'desktop');
const clip = (value, max) => {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
};
const pathOf = (url, origin) => (originOf(url) === origin ? url.slice(origin.length) : url);

/** True once every eager image, and every lazy one in the viewport (the browser starts those), has loaded or failed. Runs in the page. */
export const mediaSettled = () =>
  [...document.images].every(image => {
    if (image.complete || image.loading !== 'lazy') return image.complete;
    const box = image.getBoundingClientRect();
    return !(box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth);
  });

/**
 * Network idle can come before slow images: wait a bounded time for them so an empty image box is not judged as the design.
 * budget is shared by the whole check, so one hung image host cannot use up its time.
 */
export async function settleMedia(page, view, budget = null, now = Date.now) {
  const wait = Math.min(MEDIA_WAIT_MS, budget ? Math.max(0, budget.remainingMs) : MEDIA_WAIT_MS);
  const started = now();
  if (wait <= 0) view.notes.push('the media wait budget is used up; captured without waiting for images');
  else if (
    !(await page.waitForFunction(mediaSettled, null, { timeout: wait, polling: 100 }).then(
      () => true,
      () => false,
    ))
  )
    view.notes.push('images still loading after ' + wait + ' ms; captured anyway');
  if (budget) budget.remainingMs = Math.max(0, budget.remainingMs - (now() - started));
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}

/**
 * Runs in the page: rendered text smaller than min CSS px, measured after transforms, so a scaled-down box or an SVG drawn small
 * counts by the size a person sees. Hidden text and text without layout are skipped.
 */
export function smallText(min) {
  const describe = element => {
    if (element.id) return '#' + CSS.escape(element.id);
    const name = element.tagName.toLowerCase();
    const classes = [...element.classList]
      .slice(0, 2)
      .map(c => '.' + CSS.escape(c))
      .join('');
    return name + classes;
  };
  // Visually hidden text (the 1 px clipped box screen-reader text uses) is not read by sight. A text range's boxes ignore an
  // ancestor's clipping, so the clipping ancestor is looked for instead.
  const clippedAway = element => {
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      const clips = style.overflow !== 'visible' || style.clip !== 'auto' || style.clipPath !== 'none';
      const box = node.getBoundingClientRect();
      if (clips && (box.width <= 1 || box.height <= 1)) return true;
    }
    return false;
  };
  const found = [];
  let checked = 0;
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.trim();
    const element = node.parentElement;
    if (!text || !element || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(element.tagName)) continue;
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const boxes = [...range.getClientRects()].filter(box => box.width > 0 && box.height > 0);
    if (!boxes.length || clippedAway(element)) continue;
    checked++;
    let scale = 1;
    if (element instanceof SVGGraphicsElement) {
      const matrix = element.getScreenCTM();
      if (matrix) scale = Math.sqrt(matrix.a * matrix.a + matrix.b * matrix.b);
    } else if (element.offsetWidth > 0) scale = element.getBoundingClientRect().width / element.offsetWidth;
    const size = parseFloat(getComputedStyle(element).fontSize) * scale;
    if (size + 0.01 < min && found.length < 200)
      found.push(describe(element) + ' "' + text.slice(0, 40) + '" ' + Math.round(size * 10) / 10 + 'px');
  }
  return { checked, found };
}

/**
 * Loads and measures one view. The screenshot is written to shot. Never throws: a failure is the view's error.
 * @returns {Promise<Record<string, any>>} the view: status, errors, blocked requests, metrics, examples, smallText, assertions and notes
 */
export async function inspectView(
  browser,
  { origin, allowedOrigins, route, viewport, shot, minFontSize = null, assertions = [], mediaBudget, focusBudget },
) {
  const view = {
    id: viewId(route, viewport),
    route,
    viewport,
    url: origin + route,
    status: null,
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    externalBlocked: [],
    notes: [],
    coverageLimits: [],
  };
  const allowed = url => allowedOrigins.has(originOf(url));
  let context;
  try {
    context = await newContext(browser, { viewport, allowedOrigins, blocked: view.externalBlocked });
    await context.route('**/*', handler => {
      const request = handler.request();
      if (requestAllowed(allowedOrigins, request)) return handler.continue();
      if (view.externalBlocked.length < 20)
        view.externalBlocked.push(request.method() + ' ' + clip(request.url(), 120));
      return handler.abort('blockedbyclient');
    });
    const page = await context.newPage();
    const keep = (list, entry) => list.length < 20 && list.push(entry);
    page.on('pageerror', error => keep(view.pageErrors, clip(error.message, 300)));
    page.on('console', message => {
      if (message.type() !== 'error' || /^Failed to load resource/.test(message.text())) return;
      const at = message.location()?.url;
      keep(view.consoleErrors, clip(message.text(), 260) + (at ? ' (' + clip(pathOf(at, origin), 80) + ')' : ''));
    });
    page.on('response', response => {
      if (response.status() >= 400 && allowed(response.url()))
        keep(
          view.failedRequests,
          response.status() + ' ' + response.request().method() + ' ' + clip(pathOf(response.url(), origin), 120),
        );
    });
    page.on('requestfailed', request => {
      const why = request.failure()?.errorText ?? '';
      if (allowed(request.url()) && !/ERR_ABORTED/.test(why))
        keep(view.failedRequests, why + ' ' + request.method() + ' ' + clip(pathOf(request.url(), origin), 120));
    });
    page.on('dialog', dialog => dialog.dismiss().catch(() => {}));
    page.on('popup', popup => popup.close().catch(() => {}));
    const response = await page.goto(view.url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    view.status = response?.status() ?? null;
    await page
      .waitForLoadState('networkidle', { timeout: IDLE_TIMEOUT_MS })
      .catch(() => view.notes.push('network not idle after ' + IDLE_TIMEOUT_MS + ' ms; measured anyway'));
    await page.evaluate(() =>
      Promise.race([document.fonts?.ready, new Promise(done => setTimeout(done, 3000))]).then(
        () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))),
      ),
    );
    if (originOf(page.url()) !== origin) view.notes.push('ended on another origin: ' + clip(page.url(), 120));
    // A client-rendered app can still be mounting after network idle: wait a bounded time for content, then judge once.
    // Content is text a person can read or an element the browser paints: a hidden input, a display:none button, a transparent
    // drawing or a control moved off the page is in the DOM and shows nothing.
    // Text counts the same way, by its own boxes: text under opacity 0, moved off the page or in a transparent color is in
    // innerText and shows nothing. At most 5,000 text nodes are looked at; a page with that many shows something long before.
    const visible = () => {
      if (!document.body) return false;
      const onPage = box => box.width >= 2 && box.height >= 2 && box.right > 0 && box.bottom > 0;
      const shown = element =>
        element.checkVisibility ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : true;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(), seen = 0; node && seen < 5000; node = walker.nextNode(), seen++) {
        const parent = node.parentElement;
        if (!parent || !node.nodeValue?.trim() || !shown(parent)) continue;
        const color = getComputedStyle(parent).color;
        if (color === 'transparent' || /^rgba\(.*,\s*0(?:\.0+)?\)$/.test(color)) continue;
        range.selectNodeContents(node);
        if ([...range.getClientRects()].some(onPage)) return true;
      }
      const painted = element => onPage(element.getBoundingClientRect()) && shown(element);
      return [
        ...document.querySelectorAll('img,svg,canvas,video,iframe,input,button,select,textarea,object,embed'),
      ].some(painted);
    };
    if (
      !(await page.waitForFunction(visible, null, { timeout: BLANK_WAIT_MS, polling: 100 }).then(
        () => true,
        () => false,
      ))
    )
      view.notes.push('no visible content after ' + BLANK_WAIT_MS + ' ms');
    view.blank = !(await page.evaluate(visible));
    await settleMedia(page, view, mediaBudget);
    const height = await page.evaluate(() =>
      Math.ceil(Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)),
    );
    const maxHeight = Math.min(MAX_SHOT_SIDE, Math.floor(MAX_SHOT_PIXELS / viewport[0]));
    const cut = Number.isFinite(height) && height > maxHeight;
    const bytes = await page.screenshot({
      path: shot,
      fullPage: true,
      ...(cut ? { clip: { x: 0, y: 0, width: viewport[0], height: maxHeight } } : {}),
      animations: 'disabled',
      caret: 'hide',
      timeout: 15000,
    });
    view.screenshot = shot;
    view.screenshotHash = createHash('sha256').update(bytes).digest('hex');
    const focusMs = Math.min(MEASURE_CAPS.focusMs, focusBudget?.remainingMs ?? Infinity);
    const measured = await measureCaptureMetricsWithExamples(page, { ...MEASURE_CAPS, focusMs });
    if (focusBudget) focusBudget.remainingMs = Math.max(0, focusBudget.remainingMs - measured.focusMs);
    if (cut)
      view.coverageLimits.push(
        'The screenshot shows the first ' +
          maxHeight +
          ' px of a ' +
          height +
          ' px page; the rest is ' +
          (Object.keys(measured.cut).length ? 'not pictured.' : 'measured but not pictured.'),
      );
    view.metrics = measured.metrics;
    view.examples = measured.examples;
    view.elements = measured.elements;
    view.cut = measured.cut;
    view.media = measured.media ?? null;
    if ((view.media?.incompleteImages ?? 0) > 0)
      view.coverageLimits.push(
        view.media.incompleteImages + ' of ' + view.media.totalImages + ' images had not finished loading.',
      );
    if (minFontSize !== null) view.smallText = await page.evaluate(smallText, minFontSize);
    view.assertions = [];
    for (const { assertion, expected } of assertions) {
      const problem = compare(assertion, expected, await page.evaluate(renderedText, assertion.selector));
      view.assertions.push({
        id: assertion.id,
        selector: assertion.selector,
        passed: problem === null,
        ...(problem ? { detail: problem } : {}),
      });
    }
    if (view.externalBlocked.length)
      view.coverageLimits.push(
        'Blocked request(s) to other origins: ' +
          view.externalBlocked.slice(0, 3).join(', ') +
          '; what depends on them is unverified.',
      );
  } catch (error) {
    view.error = clip(error.message, 300);
  } finally {
    await context?.close().catch(() => {});
  }
  return view;
}

const count = (view, key) =>
  key === 'pageErrors'
    ? view.pageErrors.length
    : key === 'consoleErrors'
      ? view.consoleErrors.length
      : key === 'failedRequests'
        ? view.failedRequests.length
        : key === 'blank'
          ? view.blank === undefined
            ? undefined
            : Number(view.blank)
          : view.metrics?.[key];

/** The parts of the view left unmeasured that a threshold in force needed: [{ part, measured, of }]. */
export function unmeasuredParts(view, thresholds) {
  const side = sideOf(view.viewport);
  return Object.entries(view.cut ?? {})
    .filter(([part]) => CUT_METRICS[part].some(key => (thresholds[key]?.[side] ?? null) !== null))
    .map(([part, { measured, of }]) => ({ part, measured, of }));
}

/** The view's problems against the thresholds: [{ key, value, max, examples }]. An enforced metric that was not measured fails. */
export function evaluateView(view, thresholds, minFontSize = { mobile: null, desktop: null }) {
  if (view.error) return [{ key: 'load', value: null, max: 0, examples: [view.error] }];
  const side = sideOf(view.viewport);
  const problems = [];
  for (const [key, limit] of Object.entries(thresholds)) {
    const max = limit?.[side];
    if (max === null || max === undefined) continue;
    const value = count(view, key);
    if (value === undefined) problems.push({ key, value: null, max, examples: ['not measured'] });
    else if (value > max)
      problems.push({
        key,
        value,
        max,
        examples:
          key === 'pageErrors'
            ? view.pageErrors
            : key === 'consoleErrors'
              ? view.consoleErrors
              : key === 'failedRequests'
                ? view.failedRequests
                : (view.examples?.[key] ?? []),
      });
  }
  if (minFontSize[side] !== null) {
    if (!view.smallText) problems.push({ key: 'text.belowMinFont', value: null, max: 0, examples: ['not measured'] });
    else if (view.smallText.found.length)
      problems.push({
        key: 'text.belowMinFont',
        value: view.smallText.found.length,
        max: 0,
        examples: view.smallText.found,
        min: minFontSize[side],
      });
  }
  for (const assertion of view.assertions ?? [])
    if (!assertion.passed)
      problems.push({
        key: 'assertion',
        value: 1,
        max: 0,
        id: assertion.id,
        examples: [assertion.id + ' (' + assertion.selector + '): ' + assertion.detail],
      });
  return problems;
}
