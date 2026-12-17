// Journeys: interactions a person declares in chalko.config.json and their expected results, played in the running app. They
// prove what a render cannot: that typing, clicking and reloading do what the task asked. A journey has no URLs, scripts or file
// access; it acts only through these steps, on the app's own origin.
//
//   { id, route = first route, viewport = first viewport, allowStatus, steps: [{ action, target, value, key, expected }] }
//
// target is { selector } or { role, name } for a button, textbox, combobox, checkbox or link. allowStatus lists HTTP error
// codes the app is expected to answer during the journey, such as the 401 of a wrong password.
import { identifier, onlyKeys, routePath, uiError, viewport } from './values.mjs';

export const MAX_JOURNEYS = 8;
export const MAX_STEPS = 20;
export const MAX_RELOADS = 3;
/** Pause between keys for type, so a defect in a partial value ("1," before "1,5") shows as it would for a person. */
export const TYPE_DELAY_MS = 120;
export const MAX_TYPE_LENGTH = 40;
/** Interactive time for one journey, not counting typing and reloads; the wall clock below includes them. */
const STEP_BUDGET_MS = 10000;
export const JOURNEY_WALL_MS = 30000;
export const JOURNEYS_TOTAL_MS = 60000;
const ACTION_TIMEOUT_MS = 1000;
// An error the app throws this soon after an action, from a timer or a promise the action started, belongs to that action. The wait
// runs on the page's own timer queue, so an app timer set earlier with a shorter delay always fires first, and its pageerror
// event arrives before the wait ends.
const AFTER_ACTION_MS = 100;
export const ROLES = Object.freeze(['button', 'textbox', 'combobox', 'checkbox', 'link']);
export const PRESS_KEYS = Object.freeze([
  'Enter',
  'Escape',
  'Tab',
  'Space',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);
const INPUTS = ['fill', 'type', 'select'];
export const ACTIONS = Object.freeze([
  ...INPUTS,
  'click',
  'press',
  'reload',
  'assertText',
  'assertContains',
  'assertCount',
  'assertVisible',
  'assertValue',
]);
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

function step(raw, label) {
  onlyKeys(raw, ['action', 'target', 'value', 'key', 'expected'], label);
  const { action } = raw;
  if (!ACTIONS.includes(action)) throw uiError(label + '.action must be one of ' + ACTIONS.join(', '));
  const out = { action };
  if (action === 'reload') {
    if (raw.target !== undefined) throw uiError(label + ': reload takes no target');
  } else {
    const target = raw.target;
    onlyKeys(target, ['selector', 'role', 'name'], label + '.target');
    const valid =
      target.selector !== undefined
        ? Object.keys(target).length === 1 && text(target.selector, 200)
        : Object.keys(target).length === 2 && ROLES.includes(target.role) && text(target.name, 200);
    if (!valid)
      throw uiError(
        label +
          '.target must be {"selector": "#total"} or {"role": "button", "name": "Save"} with role one of ' +
          ROLES.join(', '),
      );
    out.target = { ...target };
  }
  if (INPUTS.includes(action)) {
    const max = action === 'type' ? MAX_TYPE_LENGTH : 1000;
    if (typeof raw.value !== 'string' || raw.value.length > max || raw.key !== undefined || raw.expected !== undefined)
      throw uiError(label + ': ' + action + ' needs a string value of at most ' + max + ' characters');
    out.value = raw.value;
  } else if (action === 'press') {
    if (!PRESS_KEYS.includes(raw.key) || raw.value !== undefined || raw.expected !== undefined)
      throw uiError(label + ': press needs key, one of ' + PRESS_KEYS.join(', '));
    out.key = raw.key;
  } else if (raw.value !== undefined || raw.key !== undefined)
    throw uiError(label + ': ' + action + ' takes no value or key');
  if (action.startsWith('assert')) {
    const valid =
      action === 'assertCount'
        ? Number.isInteger(raw.expected) && raw.expected >= 0 && raw.expected <= 100
        : action === 'assertVisible'
          ? typeof raw.expected === 'boolean'
          : typeof raw.expected === 'string' && raw.expected.length <= 2000;
    if (!valid)
      throw uiError(
        label +
          ': ' +
          action +
          ' needs expected ' +
          (action === 'assertCount'
            ? 'an integer from 0 to 100'
            : action === 'assertVisible'
              ? 'true or false'
              : 'text'),
      );
    out.expected = raw.expected;
  } else if (raw.expected !== undefined) throw uiError(label + ': only assertions take expected');
  return out;
}

export function parseJourneys(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_JOURNEYS)
    throw uiError('journeys must list 1-' + MAX_JOURNEYS + ' journeys');
  const ids = new Set();
  return raw.map((journey, index) => {
    const label = 'journeys[' + index + ']';
    onlyKeys(journey, ['id', 'route', 'viewport', 'allowStatus', 'steps'], label);
    const id = identifier(journey.id, label + '.id', 80);
    if (ids.has(id)) throw uiError(label + '.id ' + id + ' is used twice');
    ids.add(id);
    const { allowStatus, steps } = journey;
    if (
      allowStatus !== undefined &&
      (!Array.isArray(allowStatus) ||
        !allowStatus.length ||
        allowStatus.length > 10 ||
        new Set(allowStatus).size !== allowStatus.length ||
        !allowStatus.every(code => Number.isInteger(code) && code >= 400 && code <= 599))
    )
      throw uiError(label + '.allowStatus must list distinct HTTP codes from 400 to 599');
    if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS)
      throw uiError(label + '.steps must list 1-' + MAX_STEPS + ' steps');
    const parsed = steps.map((raw, i) => step(raw, label + '.steps[' + i + ']'));
    if (!parsed.some(entry => entry.action.startsWith('assert')))
      throw uiError(label + ' needs at least one assertion step');
    if (parsed.filter(entry => entry.action === 'reload').length > MAX_RELOADS)
      throw uiError(label + ' may reload at most ' + MAX_RELOADS + ' times');
    return {
      id,
      ...(journey.route !== undefined ? { route: routePath(journey.route, label + '.route') } : {}),
      ...(journey.viewport !== undefined ? { viewport: viewport(journey.viewport, label + '.viewport') } : {}),
      ...(allowStatus !== undefined ? { allowStatus: [...allowStatus] } : {}),
      steps: parsed,
    };
  });
}

const note = message => String(message).replace(/\s+/g, ' ').trim().slice(0, 300);

/**
 * Plays one journey on a fresh page. allowRequest says which other requests the page may make (the views' policy); a blocked
 * read is a note, but a blocked write or navigation fails the journey, since a form "saved" to a blocked server could otherwise
 * pass an assertion on a local element. A command still running at the wall deadline closes the page.
 */
export async function playJourney(
  page,
  url,
  journey,
  {
    allowRequest,
    firstPartyOrigins = [],
    navTimeoutMs = 20000,
    settleMs = 5000,
    deadline = Infinity,
    now = () => performance.now(),
  },
) {
  const origin = new URL(url).origin;
  const firstParty = new Set([origin, ...firstPartyOrigins]);
  const steps = [];
  const blocked = [];
  const externalBlocked = [];
  const errors = [];
  const warnings = [];
  const stepErrors = [];
  const opened = now();
  const end = Math.min(opened + JOURNEY_WALL_MS, deadline);
  const late = Error('journey wall clock of ' + Math.round(end - opened) + ' ms used up');
  let collecting = true;
  let closing = false;
  async function inTime(operation) {
    const remaining = end - now();
    if (remaining <= 0) throw late;
    let timer;
    try {
      const value = await Promise.race([
        operation(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            closing = true;
            page.close({ runBeforeUnload: false }).catch(() => {});
            reject(late);
          }, Math.ceil(remaining));
        }),
      ]);
      if (now() >= end) throw late;
      return value;
    } finally {
      clearTimeout(timer);
    }
  }
  const settle = () => inTime(() => page.waitForLoadState('networkidle', { timeout: settleMs }).catch(() => {}));
  // The app broke while a step ran: an uncaught error from its own script, a 5xx, or a 4xx for the page itself. console.error,
  // errors from other origins' scripts and other 4xx answers are warnings, and so is anything after the last step.
  const fail = message => {
    if (!collecting) return warn(message);
    stepErrors.push(note(message));
    if (errors.length < 20) errors.push(note(message));
  };
  const warn = message => {
    if (warnings.length < 20) warnings.push(note(message));
  };
  const foreign = error => {
    const urls = String(error?.stack ?? '').match(/\bhttps?:\/\/[^\s)'"]+/g) ?? [];
    return urls.length > 0 && urls.every(u => URL.canParse(u) && !firstParty.has(new URL(u).origin));
  };
  const onPageError = error => (foreign(error) ? warn : fail)('page error: ' + (error?.message ?? String(error)));
  const onConsole = message => {
    if (message.type() === 'error' && !/^Failed to load resource/.test(message.text()))
      warn('console.error: ' + message.text());
  };
  const onResponse = response => {
    const status = response.status();
    if (!URL.canParse(response.url())) return;
    const at = new URL(response.url());
    if (
      status < 400 ||
      !firstParty.has(at.origin) ||
      at.pathname === '/favicon.ico' ||
      journey.allowStatus?.includes(status)
    )
      return;
    const request = response.request();
    const isPage = request.resourceType() === 'document' || request.isNavigationRequest();
    (status >= 500 || isPage ? fail : warn)(
      'HTTP ' + status + ' ' + request.method() + ' ' + (at.pathname + at.search).slice(0, 120),
    );
  };
  const guard = async route => {
    const request = route.request();
    if (new URL(request.url()).origin === origin || allowRequest(request)) return route.continue();
    const what = request.method() + ' ' + request.url().slice(0, 120);
    if (request.method() !== 'GET' || request.isNavigationRequest()) blocked.push(what);
    else if (externalBlocked.length < 20) externalBlocked.push(what);
    await route.abort('blockedbyclient');
  };
  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  page.on('response', onResponse);
  try {
    await inTime(() => page.route('**/*', guard));
    await inTime(() => page.goto(url, { timeout: navTimeoutMs, waitUntil: 'load' }));
    await settle();
    if (stepErrors.length) steps.push({ action: 'open', passed: false, reason: stepErrors[0] });
    else await playSteps();
  } catch (error) {
    steps.push({ action: 'open', passed: false, reason: stepErrors[0] ?? note(error.message) });
  } finally {
    collecting = false;
    if (!closing) await page.unroute('**/*', guard).catch(() => {});
    page.off('pageerror', onPageError);
    page.off('console', onConsole);
    page.off('response', onResponse);
  }

  async function playSteps() {
    const started = now();
    let waitedMs = 0;
    for (const planned of journey.steps) {
      stepErrors.length = 0;
      const record = { action: planned.action, ...(planned.target ? { target: planned.target } : {}) };
      if (now() - started - waitedMs > STEP_BUDGET_MS) {
        steps.push({ ...record, passed: false, reason: 'journey step budget of ' + STEP_BUDGET_MS + ' ms used up' });
        return;
      }
      const target = planned.target;
      const locator = !target
        ? null
        : target.selector
          ? page.locator(target.selector)
          : page.getByRole(target.role, { name: target.name, exact: true });
      try {
        const { action } = planned;
        if (action === 'fill') await inTime(() => locator.fill(planned.value, { timeout: ACTION_TIMEOUT_MS }));
        else if (action === 'type') {
          await inTime(() => locator.fill('', { timeout: ACTION_TIMEOUT_MS }));
          const typing = now();
          try {
            const timeout = ACTION_TIMEOUT_MS + (TYPE_DELAY_MS + 40) * planned.value.length;
            await inTime(() => locator.pressSequentially(planned.value, { delay: TYPE_DELAY_MS, timeout }));
          } finally {
            waitedMs += now() - typing;
          }
        } else if (action === 'select')
          await inTime(() => locator.selectOption(planned.value, { timeout: ACTION_TIMEOUT_MS }));
        else if (action === 'click') await inTime(() => locator.click({ timeout: ACTION_TIMEOUT_MS }));
        else if (action === 'press') await inTime(() => locator.press(planned.key, { timeout: ACTION_TIMEOUT_MS }));
        else if (action === 'reload') {
          const reloading = now();
          try {
            await inTime(() => page.reload({ timeout: navTimeoutMs, waitUntil: 'load' }));
            await settle();
          } finally {
            waitedMs += now() - reloading;
          }
        } else {
          // An assertion is retried for a second, as a person would wait for the screen to update.
          const read = () =>
            action === 'assertCount'
              ? locator.count()
              : action === 'assertVisible'
                ? locator.isVisible()
                : action === 'assertValue'
                  ? locator.inputValue({ timeout: ACTION_TIMEOUT_MS })
                  : locator.innerText({ timeout: ACTION_TIMEOUT_MS });
          const until = now() + 1000;
          let actual;
          let passed;
          for (;;) {
            actual = await inTime(read);
            passed = action === 'assertContains' ? actual.includes(planned.expected) : actual === planned.expected;
            if (passed || now() >= until) break;
            await new Promise(done => setTimeout(done, 20));
          }
          const failure = stepErrors[0] ?? null;
          steps.push({
            ...record,
            expected: planned.expected,
            actual,
            passed: passed && !failure,
            ...(failure ? { reason: failure } : {}),
          });
          if (!passed || failure) return;
          continue;
        }
        if (action !== 'reload') {
          const waiting = now();
          // A navigation the action caused ends the page's context; that is no error of the wait.
          await inTime(() =>
            page.evaluate(ms => new Promise(done => setTimeout(done, ms)), AFTER_ACTION_MS).catch(() => {}),
          );
          waitedMs += now() - waiting;
        }
        if (stepErrors.length) {
          steps.push({ ...record, passed: false, reason: stepErrors[0] });
          return;
        }
        steps.push({ ...record, passed: true });
      } catch (error) {
        steps.push({ ...record, passed: false, reason: stepErrors[0] ?? note(error.message) });
        return;
      }
    }
  }

  if (now() >= end && steps.at(-1)?.passed) Object.assign(steps.at(-1), { passed: false, reason: late.message });
  const passed =
    steps.length === journey.steps.length && steps.every(entry => entry.passed) && !blocked.length && !errors.length;
  return {
    id: journey.id,
    passed,
    steps,
    blockedRequests: blocked,
    externalBlocked,
    ...(errors.length ? { runtimeErrors: errors } : {}),
    ...(warnings.length ? { runtimeWarnings: warnings } : {}),
    elapsedMs: Math.round(now() - opened),
  };
}
