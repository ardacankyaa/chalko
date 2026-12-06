import { evaluateWithSelector } from './ui-rendered-findings.mjs';

const MAX_SMOKE_CHECKS = 6;
const ACTION_TIMEOUT = 600;
const OBSERVATION_MS = 200;
const EXPECTATION_MS = 750;
export const SMOKE_PROBE_TIMEOUT_MS = 10000;
export const SMOKE_LOAD_TIMEOUT_MS = 5000;
const SETUP_RESOURCES = new Set(['script', 'stylesheet', 'document', 'fetch', 'xhr']);

function candidates(select, { only, limit }) {
  const declared = new Map();
  const inferred = new Map();
  for (const el of document.querySelectorAll('button,summary,[role="tab"]:is(div,span,li),input[type="button"]')) {
    if (
      !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
      el.closest('[inert],[aria-hidden="true"],[aria-disabled="true"],a[href],[role="link"]') ||
      el.matches(':disabled,[popovertarget]') ||
      (el instanceof HTMLButtonElement && el.form && el.type !== 'button')
    )
      continue;
    const name = (el.getAttribute('aria-label') || (el instanceof HTMLInputElement ? el.value : el.textContent))
      .replace(/\s+/g, ' ')
      .trim();
    const role = el.getAttribute('role');
    const controls = el.getAttribute('aria-controls');
    const declaration = el.getAttribute('data-chalko-smoke');
    const requiredTarget = declaration?.trim() || null;
    const panel = controls && document.getElementById(controls);
    let kind;
    let expected = null;
    if (role === 'tab') {
      if (el.getAttribute('aria-selected') !== 'false' || !panel) continue;
      kind = 'tab';
      expected = 'tab';
    } else if (el instanceof HTMLElement && el.localName === 'summary' && el.parentElement?.matches('details')) {
      kind = 'disclosure';
      expected = 'disclosure';
    } else if (/^(?:play|start(?: game)?|oyun[au] başla|başlat|başla)$/iu.test(name)) {
      kind = 'start';
    } else if (controls && /\b(?:filter|filtre)\b/iu.test(name) && el.getAttribute('aria-pressed') !== 'true') {
      kind = 'filter';
    } else if (el.closest('form') && /^(?:next(?: step)?|continue|sonraki(?: adım)?|devam(?: et)?)$/iu.test(name)) {
      kind = 'form step';
    } else if (declaration !== null) {
      kind = 'declared control';
    } else continue;
    const selector = select(el);
    const group = declaration === null ? inferred : declared;
    const key = declaration === null ? kind : selector;
    if ((!only || only === selector) && group.size < limit && !group.has(key) && selector.length <= 240)
      group.set(key, { kind, selector, name, expected, controls, requiredTarget });
  }
  return [...declared.values(), ...inferred.values()];
}

export function discoverSmokeControls(page) {
  return evaluateWithSelector(page, candidates, { limit: MAX_SMOKE_CHECKS + 1 });
}

function readState({ selector, expected, controls, requiredTarget }) {
  const el = document.querySelector(selector);
  const visible = node => {
    if (!node?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const { width, height } = node.getBoundingClientRect();
    return width > 0 && height > 0;
  };
  const target = document.getElementById(requiredTarget ?? controls ?? '');
  const state =
    expected === 'disclosure'
      ? el?.parentElement?.open
      : expected === 'tab'
        ? el?.getAttribute('aria-selected') === 'true' && visible(target)
        : target
          ? [visible(target), target.innerText?.slice(0, 8000)]
          : null;
  return {
    state: JSON.stringify([state, el?.getAttribute('aria-expanded'), el?.getAttribute('aria-pressed')]),
    targetVisible: visible(target),
    selected: el?.getAttribute('aria-selected') === 'true',
    overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  };
}

async function checkControl(browser, { origin, route, viewport, control }) {
  let context;
  let expired = false;
  let timer;
  const inconclusive = (...details) => ({ status: 'inconclusive', details });
  const blocked = new Set();
  const setupBlocked = new Set();
  const noteBlocked = action => {
    if (blocked.size < 4) blocked.add(action);
  };
  const errors = [];
  let probing = false;
  let navigation = true;
  let setupError = false;
  const noteError = (kind, text) => {
    if (probing && errors.length < 20) errors.push(kind + ': ' + String(text).replace(/\s+/g, ' ').slice(0, 160));
  };
  const probe = async () => {
    context = await browser.newContext({
      viewport: { width: viewport[0], height: viewport[1] },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: 'en-US',
      timezoneId: 'UTC',
    });
    if (expired) {
      void context.close().catch(() => {});
      return inconclusive('smoke timeout');
    }
    // The static preview server is read-only. After loading, even same-origin GETs are blocked.
    await context.routeWebSocket('**/*', ws => {
      if (probing) noteBlocked('WebSocket');
      else setupBlocked.add('WebSocket');
      return ws.close();
    });
    await context.route('**/*', r => {
      const request = r.request();
      const url = new URL(request.url());
      if (
        !probing &&
        request.method() === 'GET' &&
        url.origin === origin &&
        (!request.isNavigationRequest() || (navigation && request.url() === origin + route))
      )
        return r.continue();
      if (probing) noteBlocked(request.method() + ' ' + (url.origin === origin ? url.pathname : 'external request'));
      else if (SETUP_RESOURCES.has(request.resourceType())) setupBlocked.add(request.resourceType());
      return r.abort('blockedbyclient');
    });
    await context.addInitScript(() => {
      const blocked = () => console.debug('CHALKO smoke blocked native form submission');
      document.addEventListener(
        'submit',
        event => {
          event.preventDefault();
          event.stopImmediatePropagation();
          blocked();
        },
        true,
      );
      HTMLFormElement.prototype.submit = blocked;
      HTMLFormElement.prototype.requestSubmit = blocked;
    });
    const page = await context.newPage();
    page.on('pageerror', e => {
      if (!probing) setupError = true;
      noteError('page error', e.message);
    });
    const setupFailed = request => {
      if (!probing && SETUP_RESOURCES.has(request.resourceType())) setupBlocked.add(request.resourceType());
    };
    page.on('response', response => {
      if (response.status() >= 400) setupFailed(response.request());
    });
    page.on('requestfailed', setupFailed);
    page.on('console', msg => {
      if (probing && msg.text() === 'CHALKO smoke blocked native form submission') noteBlocked('form submission');
      if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) {
        const location = msg.location();
        const source = location.url.startsWith(origin + '/')
          ? ' (' + new URL(location.url).pathname.slice(1) + ':' + (location.lineNumber + 1) + ')'
          : '';
        noteError('console error', msg.text() + source);
      }
    });
    page.on('dialog', dialog => {
      if (probing) noteBlocked('dialog');
      void dialog.dismiss().catch(() => {});
    });
    page.on('popup', popup => {
      if (probing) noteBlocked('popup');
      void popup.close().catch(() => {});
    });
    page.on('download', () => noteBlocked('download'));
    await page.goto(origin + route, { waitUntil: 'load', timeout: SMOKE_LOAD_TIMEOUT_MS });
    navigation = false;
    const locator = page.locator(control.selector);
    await locator.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const [current] = await evaluateWithSelector(page, candidates, { only: control.selector, limit: 1 });
    if (setupBlocked.size)
      return inconclusive('preview dependencies blocked or failed: ' + [...setupBlocked].join(', '));
    if (setupError) return inconclusive('page threw an exception during preview setup');
    if (JSON.stringify(current) !== JSON.stringify(control)) return inconclusive('control changed on a fresh load');
    const before = await page.evaluate(readState, control);
    if (expired) return inconclusive('smoke timeout');
    probing = true;
    await locator.click({ timeout: ACTION_TIMEOUT });
    await new Promise(resolve => setTimeout(resolve, control.requiredTarget ? EXPECTATION_MS : OBSERVATION_MS));
    const after = await page.evaluate(readState, control);
    const blockedDetail = blocked.size ? 'blocked ' + [...blocked].join(', ') : null;
    const details = blockedDetail ? [] : errors.slice();
    if (after.overflow > before.overflow)
      details.push('horizontal overflow increased from ' + before.overflow + 'px to ' + after.overflow + 'px');
    if (details.length)
      return { status: 'failed', details: blockedDetail ? [...details, blockedDetail, ...errors] : details };
    if (blockedDetail) return inconclusive(blockedDetail, ...errors);
    if (control.requiredTarget && !before.targetVisible && !after.targetVisible) {
      return {
        status: 'failed',
        details: [
          'no observable change: declared target #' +
            control.requiredTarget +
            ' stayed hidden or absent after ' +
            EXPECTATION_MS +
            'ms',
        ],
      };
    }
    const changed = control.requiredTarget
      ? !before.targetVisible && after.targetVisible
      : control.expected === 'tab'
        ? after.selected && after.targetVisible
        : before.state !== after.state;
    return changed
      ? { status: 'passed', details: [] }
      : inconclusive('no control-specific change observed; declare a target or a journey for the expected outcome');
  };
  try {
    return await Promise.race([
      probe(),
      new Promise(resolve => {
        timer = setTimeout(() => {
          expired = true;
          resolve(inconclusive('smoke timeout after ' + SMOKE_PROBE_TIMEOUT_MS + 'ms'));
        }, SMOKE_PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    return inconclusive(
      blocked.size
        ? 'blocked ' + [...blocked].join(', ')
        : 'could not exercise control: ' + error.message.split('\n')[0].slice(0, 160),
    );
  } finally {
    clearTimeout(timer);
    void context?.close().catch(() => {});
  }
}

export async function runAutomaticSmoke(browser, origin, views) {
  const distinct = new Map();
  for (const { route, viewport, smokeControls, sourceFile, loadedPath, error } of views) {
    if (error) continue;
    for (const control of smokeControls ?? [])
      distinct.set(JSON.stringify([route, control]), { route, viewport, sourceFile, loadedPath, control });
  }
  const candidates = [...distinct.values()].sort(
    (a, b) => Number(!!b.control.requiredTarget) - Number(!!a.control.requiredTarget),
  );
  const checks = [];
  const selected = candidates.slice(0, MAX_SMOKE_CHECKS);
  for (let offset = 0; offset < selected.length; offset += 2) {
    const batch = selected.slice(offset, offset + 2);
    checks.push(
      ...(await Promise.all(
        batch.map(async ({ route, viewport, sourceFile, loadedPath, control }) => {
          const outcome = await checkControl(browser, { origin, route: loadedPath, viewport, control });
          return { route, viewport, sourceFile, selector: control.selector, kind: control.kind, ...outcome };
        }),
      )),
    );
  }
  return { checks, limitReached: candidates.length > selected.length };
}
