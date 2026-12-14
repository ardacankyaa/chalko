import { readdir, readFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const fields = (o, allowed) =>
  o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => allowed.includes(k));
export const ALLOWED_PRESS_KEYS = Object.freeze([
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
const JOURNEY_ACTIONS = Object.freeze([
  'fill',
  'type',
  'select',
  'click',
  'press',
  'reload',
  'assertText',
  'assertContains',
  'assertCount',
  'assertVisible',
  'assertValue',
]);
const validRoute = v =>
  typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && v.length <= 512 && !/[\0\s\\]/.test(v);
const validViewport = v =>
  Array.isArray(v) && v.length === 2 && v.every(n => Number.isInteger(n) && n >= 200 && n <= 4000);
// allowStatus: HTTP error codes this journey expects from its own app (a wrong password's 401, a validation 422), so they are not reported.
const validAllowStatus = v =>
  Array.isArray(v) &&
  v.length >= 1 &&
  v.length <= 10 &&
  new Set(v).size === v.length &&
  v.every(n => Number.isInteger(n) && n >= 400 && n <= 599);
/** A reload waits up to the navigation timeout, so a journey may reload at most this many times. */
export const MAX_RELOADS = 3;
/** Post-assertion screenshots a single journey may opt into. */
export const MAX_JOURNEY_CAPTURES = 4;
const CAPTURE_ID = /^[a-zA-Z0-9_-]{1,80}$/;
/** Ordered capture IDs. Keep duplicates visible until the complete view plan is checked. */
export function journeyCaptureViews(plans = []) {
  const ids = [];
  for (const plan of plans ?? [])
    for (const step of plan?.steps ?? [])
      if (typeof step?.capture === 'string' && CAPTURE_ID.test(step.capture)) ids.push(step.capture);
  return ids;
}
export function productJourney(raw) {
  if (
    !fields(raw, ['schema', 'id', 'criterion', 'route', 'viewport', 'allowStatus', 'steps']) ||
    raw.schema !== 1 ||
    !text(raw.id, 80) ||
    !/^[a-zA-Z0-9_-]+$/.test(raw.id) ||
    !text(raw.criterion, 2000) ||
    (raw.route !== undefined && !validRoute(raw.route)) ||
    (raw.viewport !== undefined && !validViewport(raw.viewport)) ||
    (raw.allowStatus !== undefined && !validAllowStatus(raw.allowStatus)) ||
    !Array.isArray(raw.steps) ||
    raw.steps.length < 1 ||
    raw.steps.length > 20 ||
    raw.steps.filter(s => s?.action === 'reload').length > MAX_RELOADS
  )
    throw Error('Invalid product journey');
  let assertions = 0;
  const seenCaptures = new Set();
  // Errors name the step and the expected shape: an agent that wrote the file can fix it from the message alone.
  const steps = raw.steps.map((s, i) => {
    try {
      return journeyStep(s);
    } catch (error) {
      throw Error(error.message + ' (step ' + (i + 1) + ')');
    }
  });
  if (!assertions) throw Error('Product journey requires an observable assertion');
  function journeyStep(s) {
    if (!fields(s, ['action', 'target', 'value', 'key', 'expected', 'capture']))
      throw Error(
        'Invalid product journey action: a step allows only action, target, value, key, expected and capture',
      );
    if (!JOURNEY_ACTIONS.includes(s.action))
      throw Error('Invalid product journey action: use one of ' + JOURNEY_ACTIONS.join(', '));
    const action = s.action;
    if (s.capture !== undefined) {
      if (!action.startsWith('assert'))
        throw Error('Invalid product journey capture: capture is only allowed on assertion steps');
      if (typeof s.capture !== 'string' || !CAPTURE_ID.test(s.capture) || seenCaptures.has(s.capture))
        throw Error('Invalid or duplicate product journey capture ID');
      seenCaptures.add(s.capture);
      if (seenCaptures.size > MAX_JOURNEY_CAPTURES) throw Error('Product journey exceeds maximum capture count');
    }
    let target;
    if (action === 'reload') {
      if (s.target !== undefined) throw Error('Invalid product journey target');
    } else {
      if (!fields(s.target, ['selector', 'role', 'name']))
        throw Error(
          'Invalid product journey target: use an object such as {"selector": "#total"} or {"role": "button", "name": "Save"}',
        );
      const t = s.target;
      if (
        t.selector !== undefined
          ? Object.keys(t).length !== 1 || !text(t.selector, 200)
          : !['button', 'textbox', 'combobox', 'checkbox', 'link'].includes(t.role) ||
            !text(t.name, 200) ||
            Object.keys(t).length !== 2
      )
        throw Error('Invalid product journey target');
      target = { ...t };
    }
    if (
      ['fill', 'type', 'select'].includes(action)
        ? typeof s.value !== 'string' ||
          s.value.length > (action === 'type' ? MAX_TYPE_LENGTH : 1000) ||
          s.key !== undefined ||
          s.expected !== undefined
        : action === 'press'
          ? !ALLOWED_PRESS_KEYS.includes(s.key) || s.value !== undefined || s.expected !== undefined
          : s.value !== undefined || s.key !== undefined
    )
      throw Error(
        'Invalid product journey input: ' +
          (['fill', 'type', 'select'].includes(action)
            ? action +
              ' needs a string value' +
              (action === 'type' ? ' of at most ' + MAX_TYPE_LENGTH + ' characters' : '')
            : action === 'press'
              ? 'press needs key, one of ' + ALLOWED_PRESS_KEYS.join(', ')
              : action + ' takes no value or key; assertions put the expected result in expected'),
      );
    if (action.startsWith('assert')) {
      assertions++;
      if (
        action === 'assertCount'
          ? !Number.isInteger(s.expected) || s.expected < 0 || s.expected > 100
          : action === 'assertVisible'
            ? typeof s.expected !== 'boolean'
            : typeof s.expected !== 'string' || s.expected.length > 2000
      )
        throw Error(
          'Invalid product journey assertion: ' +
            action +
            ' requires expected ' +
            (action === 'assertVisible' ? 'boolean' : action === 'assertCount' ? 'integer from 0 to 100' : 'string'),
        );
    } else if (s.expected !== undefined) throw Error('Invalid product journey expectation');
    return {
      action,
      ...(target ? { target } : {}),
      ...(s.value !== undefined ? { value: s.value } : {}),
      ...(s.key !== undefined ? { key: s.key } : {}),
      ...(s.expected !== undefined ? { expected: s.expected } : {}),
      ...(s.capture !== undefined ? { capture: s.capture } : {}),
    };
  }
  const plan = {
    schema: 1,
    id: raw.id,
    criterion: raw.criterion,
    ...(raw.route !== undefined ? { route: raw.route } : {}),
    ...(raw.viewport !== undefined ? { viewport: [...raw.viewport] } : {}),
    ...(raw.allowStatus !== undefined ? { allowStatus: [...raw.allowStatus] } : {}),
    steps,
  };
  return { ...plan, scenarioHash: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}
/** Most journey files checks/added may hold; more stop validation discovery. */
export const MAX_PRODUCT_JOURNEYS = 8;
/** Deterministic digest across all declarative UI journeys consumed by `journeys: true` checks. */
export function productJourneysDigest(plans) {
  const items = [...(plans ?? [])]
    .sort((a, b) => a.id.localeCompare(b.id, 'en'))
    .map(p => ({ id: p.id, scenarioHash: p.scenarioHash }));
  // Nonempty results from before hard deadline enforcement must be collected again.
  return createHash('sha256')
    .update(JSON.stringify({ schema: items.length ? 2 : 1, journeys: items }))
    .digest('hex');
}
export async function readProductJourneys(selectedRoot) {
  const root = await realpath(resolve(selectedRoot));
  let folder = root;
  for (const segment of ['checks', 'added']) {
    folder = join(folder, segment);
    let info;
    try {
      info = await lstat(folder);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(folder)) !== folder)
      throw Object.assign(Error('Unsafe product journey folder'), {
        code: 'invalid_product_journey',
        path: 'checks/added',
      });
  }
  const names = (await readdir(folder)).filter(n => n.endsWith('.journey.json')).sort();
  if (names.length > MAX_PRODUCT_JOURNEYS)
    throw Object.assign(Error('Product journey count exceeds eight'), {
      code: 'invalid_product_journey',
      path: 'checks/added',
    });
  const plans = [];
  for (const name of names) {
    if (!/^[a-zA-Z0-9_-]{1,80}\.journey\.json$/.test(name))
      throw Object.assign(Error('Invalid product journey filename'), {
        code: 'invalid_product_journey',
        path: 'checks/added',
      });
    const path = join(folder, name),
      info = await lstat(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size > 16384 ||
      (await realpath(path)) !== path
    )
      throw Object.assign(Error('Unsafe product journey file'), {
        code: 'invalid_product_journey',
        path: 'checks/added/' + name,
      });
    try {
      const plan = productJourney(JSON.parse(await readFile(path, 'utf8')));
      if (name !== plan.id + '.journey.json') throw Error('Product journey ID must match its filename');
      plans.push(plan);
    } catch (error) {
      const reason = error instanceof SyntaxError ? 'Malformed JSON' : String(error.message).slice(0, 500);
      throw Object.assign(Error('Invalid product journey file ' + name + ': ' + reason), {
        code: 'invalid_product_journey',
        path: 'checks/added/' + name,
      });
    }
  }
  return plans;
}
/** Trusted runner selects the fixed local product URL. Plans cannot supply URLs,
 * script, shell, file reads or arbitrary evaluation. Events are actual observations. */
/** Per-key delay for type: wait 120 ms between keystrokes to approximate paced typing and expose timing-sensitive resets while a
 * field holds a partial value (such as "1,"). */
export const TYPE_DELAY = 120;
/** Longest value a type step may press key by key (about 6 s at TYPE_DELAY); longer text belongs in fill. */
export const MAX_TYPE_LENGTH = 40;
/** Wall clock for one journey, from opening the page, including typing and reloads (which the 10 s action budget leaves out). */
export const JOURNEY_WALL_MS = 30000;
export const JOURNEYS_TOTAL_WALL_MS = 60000;
/** Options (the benchmark uses the strict defaults): allowRequest(request) lets the built-in UI check apply the same request policy as its
 * views (explicitly allowed local origins and external style/script/font/image/media GETs), so a CDN font or a remote product image does not
 * fail a journey; any other request outside the preview is still aborted and fails it. navTimeoutMs and settleMs give a slow dev server
 * (Expo web) time to load and hydrate before the first step; the 10 s step budget starts after that.
 * The caller supplies a dedicated page. A command still running at the wall deadline closes that page. */
export async function runProductJourney(
  page,
  url,
  raw,
  {
    sourceRevision,
    allowRequest = null,
    navTimeoutMs = 5000,
    settleMs = 0,
    blockedFails = true,
    now = () => performance.now(),
    maxJourneyMs = JOURNEY_WALL_MS,
    sharedDeadline = Infinity,
    firstPartyOrigins = [],
    onCapture = null,
  } = {},
) {
  const plan = raw.scenarioHash
      ? productJourney({
          schema: raw.schema,
          id: raw.id,
          criterion: raw.criterion,
          ...(raw.route !== undefined ? { route: raw.route } : {}),
          ...(raw.viewport !== undefined ? { viewport: raw.viewport } : {}),
          ...(raw.allowStatus !== undefined ? { allowStatus: raw.allowStatus } : {}),
          steps: raw.steps,
        })
      : productJourney(raw),
    origin = new URL(url);
  // Any loopback preview: dev servers such as Expo bind localhost or [::1] (real-app-test-20261126). Requests still stay on this exact origin.
  if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) || !origin.port)
    throw Error('Product journeys require a fixed local preview');
  // blockedFails:false (built-in UI check): an aborted outside read (GET, not a navigation) is a coverage note, as for the views, and the
  // assertions decide. An outside write or navigation still fails the journey: a form "saved" to a blocked API, or a link that never left,
  // could otherwise pass an assertion on a local element.
  const steps = [],
    blockedRequests = [],
    externalBlocked = [],
    runtimeErrors = [],
    runtimeWarnings = [],
    stepErrors = [],
    opened = now();
  let start = opened,
    typingMs = 0,
    collecting = true;
  const deadline = Math.min(opened + maxJourneyMs, sharedDeadline);
  const deadlineError = Error('journey_wall_clock: ' + Math.max(0, Math.round(deadline - opened)) + ' ms');
  let closingPage = false;
  async function beforeDeadline(operation) {
    const remaining = deadline - now();
    if (remaining <= 0) throw deadlineError;
    let timer;
    try {
      const value = await Promise.race([
        operation(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            closingPage = true;
            // Keep the request guard installed while cancelling an in-flight browser command.
            void Promise.resolve()
              .then(() => page.close?.({ runBeforeUnload: false }))
              .catch(() => {});
            reject(deadlineError);
          }, Math.ceil(remaining));
        }),
      ]);
      if (now() >= deadline) throw deadlineError;
      return value;
    } finally {
      clearTimeout(timer);
    }
  }
  const settle = () =>
    settleMs > 0
      ? beforeDeadline(() => page.waitForLoadState('networkidle', { timeout: settleMs }).catch(() => {}))
      : undefined;
  // Runtime errors fail the journey only when the app itself broke while a step ran: an uncaught error from a same-origin script, a 5xx
  // from the app, or a 4xx for the page itself. console.error (React development warnings), cross-origin script errors and other 4xx
  // responses (an expected 401 for a wrong password, a 404 probe) are recorded as warnings; a journey lists codes it expects in allowStatus.
  // Errors that arrive after the last step are warnings too, so the outcome does not depend on when a late event lands.
  const note = msg => String(msg).replace(/\s+/g, ' ').trim().slice(0, 300);
  const fail = msg => {
    if (!collecting) return warn(msg);
    const n = note(msg);
    if (stepErrors.length < 20) stepErrors.push(n);
    if (runtimeErrors.length < 20) runtimeErrors.push(n);
  };
  const warn = msg => {
    if (runtimeWarnings.length < 20) runtimeWarnings.push(note(msg));
  };
  // The app's own other local servers (ui.allowedLocalOrigins, ui.services) are first-party: their errors are the app's errors.
  const firstParty = new Set([origin.origin, ...firstPartyOrigins]);
  const crossOrigin = e => {
    const urls = String(e?.stack ?? '').match(/\bhttps?:\/\/[^\s)'"]+/g) ?? [];
    return (
      urls.length > 0 &&
      urls.every(u => {
        try {
          return !firstParty.has(new URL(u).origin);
        } catch {
          return false;
        }
      })
    );
  };
  const onPageError = e => (crossOrigin(e) ? warn : fail)('pageerror: ' + (e?.message ?? String(e)));
  const onConsole = m => {
    if (m?.type?.() !== 'error' || /^Failed to load resource/.test(m.text?.() ?? '')) return;
    warn('console.error: ' + String(m.text()));
  };
  const onResponse = r => {
    try {
      const s = r.status?.(),
        u = new URL(r.url?.());
      if (!(s >= 400) || !firstParty.has(u.origin) || u.pathname === '/favicon.ico' || plan.allowStatus?.includes(s))
        return;
      const q = r.request?.(),
        isPage = q?.resourceType?.() === 'document' || q?.isNavigationRequest?.() === true;
      (s >= 500 || isPage ? fail : warn)(
        'http ' + s + ' ' + String(q?.method?.() ?? 'GET') + ' ' + (u.pathname + u.search).slice(0, 120),
      );
    } catch {}
  };
  const guard = async route => {
    const q = route.request();
    if (new URL(q.url()).origin === origin.origin || allowRequest?.(q)) return route.continue();
    const note = allowRequest
      ? 'outside-local-preview: ' + q.method() + ' ' + String(q.url()).slice(0, 120)
      : 'outside-local-preview';
    if (blockedFails || q.method() !== 'GET' || q.isNavigationRequest?.()) blockedRequests.push(note);
    else if (externalBlocked.length < 20) externalBlocked.push(note);
    await route.abort();
  };
  let routed = false;
  try {
    page.on?.('pageerror', onPageError);
    page.on?.('console', onConsole);
    page.on?.('response', onResponse);
    await beforeDeadline(() => page.route('**/*', guard));
    routed = true;
    await beforeDeadline(() => page.goto(url, { timeout: navTimeoutMs, waitUntil: 'load' }));
    await settle();
    if (stepErrors.length) {
      steps.push({ action: 'open', passed: false, reason: 'open failed: ' + stepErrors[0] });
    } else {
      start = now();
      for (const s of plan.steps) {
        stepErrors.length = 0;
        // Typing and reload wait times are exempt from the 10 s interactive action budget, but not from the journey's wall clock.
        if (now() - start - typingMs > 10000) {
          steps.push({
            action: s.action,
            ...(s.target ? { target: s.target } : {}),
            passed: false,
            reason: 'journey_time_budget',
          });
          break;
        }
        const locator = s.target
          ? s.target.selector
            ? page.locator(s.target.selector)
            : page.getByRole(s.target.role, { name: s.target.name, exact: true })
          : null;
        try {
          if (s.action === 'fill') await beforeDeadline(() => locator.fill(s.value, { timeout: 1000 }));
          // type presses the keys one by one, as a person does: a defect in a partial value ("1," before "1,5") shows only this way.
          else if (s.action === 'type') {
            await beforeDeadline(() => locator.fill('', { timeout: 1000 }));
            const typing = now();
            try {
              await beforeDeadline(() =>
                locator.pressSequentially(s.value, {
                  delay: TYPE_DELAY,
                  timeout: 1000 + (TYPE_DELAY + 40) * s.value.length,
                }),
              );
            } finally {
              typingMs += now() - typing;
            }
          } else if (s.action === 'select')
            await beforeDeadline(() => locator.selectOption(s.value, { timeout: 1000 }));
          else if (s.action === 'click') await beforeDeadline(() => locator.click({ timeout: 1000 }));
          else if (s.action === 'press') await beforeDeadline(() => locator.press(s.key, { timeout: 1000 }));
          else if (s.action === 'reload') {
            const reloading = now();
            try {
              await beforeDeadline(() => page.reload({ timeout: navTimeoutMs, waitUntil: 'load' }));
              await settle();
            } finally {
              typingMs += now() - reloading;
            }
          } else {
            let actual,
              passed = false;
            const until = now() + 1000;
            do {
              actual = await beforeDeadline(() =>
                s.action === 'assertCount'
                  ? locator.count()
                  : s.action === 'assertVisible'
                    ? locator.isVisible()
                    : s.action === 'assertValue'
                      ? locator.inputValue({ timeout: 1000 })
                      : locator.innerText({ timeout: 1000 }),
              );
              passed = s.action === 'assertContains' ? actual.includes(s.expected) : actual === s.expected;
              if (passed || now() >= until) break;
              await new Promise(r => setTimeout(r, 20));
            } while (true);
            if (stepErrors.length) {
              steps.push({
                action: s.action,
                target: s.target,
                actual,
                expected: s.expected,
                passed: false,
                reason: stepErrors[0],
              });
              break;
            }
            let captured = false;
            if (passed && s.capture && typeof onCapture === 'function') {
              // Existing callbacks complete without returning a value. An explicit false means the shot was skipped.
              captured = (await beforeDeadline(() => onCapture(s.capture, page))) !== false;
            }
            steps.push({
              action: s.action,
              target: s.target,
              actual,
              expected: s.expected,
              passed,
              ...(captured ? { captured: true, capture: s.capture } : {}),
            });
            if (!passed) break;
            continue;
          }
          if (stepErrors.length) {
            steps.push({
              action: s.action,
              ...(s.target ? { target: s.target } : {}),
              passed: false,
              reason: stepErrors[0],
            });
            break;
          }
          steps.push({ action: s.action, ...(s.target ? { target: s.target } : {}), passed: true });
        } catch (e) {
          steps.push({
            action: s.action,
            ...(s.target ? { target: s.target } : {}),
            passed: false,
            reason: stepErrors[0] ?? String(e.message).slice(0, 300),
          });
          break;
        }
      }
    }
  } catch (e) {
    steps.push({ action: 'open', passed: false, reason: stepErrors[0] ?? String(e.message).slice(0, 300) });
  } finally {
    // Events that land while the route is removed are still heard, as warnings; the listeners go last.
    collecting = false;
    if (routed && !closingPage)
      try {
        await beforeDeadline(() => page.unroute?.('**/*', guard));
      } catch {}
    page.off?.('pageerror', onPageError);
    page.off?.('console', onConsole);
    page.off?.('response', onResponse);
  }
  const finished = now(),
    elapsedMs = finished - opened;
  if (finished >= deadline && steps.at(-1)?.passed)
    Object.assign(steps.at(-1), { passed: false, reason: deadlineError.message });
  const passed =
    steps.length === plan.steps.length &&
    steps.every(s => s.passed) &&
    blockedRequests.length === 0 &&
    runtimeErrors.length === 0;
  return {
    schema: 1,
    id: plan.id,
    criterion: plan.criterion,
    scenarioHash: plan.scenarioHash,
    sourceRevision,
    passed,
    steps,
    blockedRequests,
    ...(runtimeErrors.length ? { runtimeErrors } : {}),
    ...(runtimeWarnings.length ? { runtimeWarnings } : {}),
    ...(blockedFails ? {} : { externalBlocked }),
    elapsedMs,
    scope:
      'Executed local browser actions and explicit assertions only. Does not certify test adequacy, user benefit or production behavior.',
  };
}

/** Validate producer observations against the immutable current declarative plans.
 * A green flag without matching actions and assertions cannot become evidence. */
export function productJourneyEvidence(plans, records, revision) {
  if (records === undefined) {
    if (plans.length) throw Error('Missing declared journey coverage');
    return [];
  }
  if (!Array.isArray(records) || records.length > 8 || new Set(records.map(r => r?.id)).size !== records.length)
    throw Error('Invalid interaction evidence');
  if (records.length !== plans.length) throw Error('Incomplete declared journey coverage');
  const known = new Map(plans.map(p => [p.id, p]));
  for (const r of records) {
    const p = known.get(r?.id);
    if (
      !p ||
      r.sourceRevision !== revision ||
      r.criterion !== p.criterion ||
      r.scenarioHash !== p.scenarioHash ||
      typeof r.passed !== 'boolean' ||
      !Array.isArray(r.steps) ||
      r.steps.length < 1 ||
      r.steps.length > p.steps.length ||
      !Array.isArray(r.blockedRequests) ||
      (r.runtimeErrors !== undefined &&
        (!Array.isArray(r.runtimeErrors) ||
          r.runtimeErrors.length > 20 ||
          r.runtimeErrors.some(x => typeof x !== 'string' || x.length > 300))) ||
      [r.runtimeWarnings].some(
        w =>
          w !== undefined &&
          (!Array.isArray(w) || w.length > 20 || w.some(x => typeof x !== 'string' || x.length > 300)),
      ) ||
      (r.externalBlocked !== undefined &&
        (!Array.isArray(r.externalBlocked) ||
          r.externalBlocked.length > 20 ||
          r.externalBlocked.some(x => typeof x !== 'string' || x.length > 200)))
    )
      throw Error('Stale or unbound interaction evidence');
    if (
      r.elapsedMs !== undefined &&
      (!Number.isFinite(r.elapsedMs) || r.elapsedMs < 0 || (r.passed && r.elapsedMs >= JOURNEY_WALL_MS))
    )
      throw Error('Invalid journey deadline evidence');
    for (const [i, s] of r.steps.entries()) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw Error('Stale or unbound interaction evidence');
      const planned = p.steps[i];
      // Older packets recorded only the boolean. New receipts identify the exact assertion image.
      if (s.capture !== undefined && (s.captured !== true || s.capture !== planned.capture))
        throw Error('Interaction capture evidence mismatch');
      if (
        typeof s.passed !== 'boolean' ||
        s.action !== planned.action ||
        JSON.stringify(s.target ?? null) !== JSON.stringify(planned.target ?? null)
      ) {
        if (r.passed) throw Error('Interaction action evidence mismatch');
        continue;
      }
      if (planned.action.startsWith('assert') && s.passed) {
        if (s.expected !== planned.expected) throw Error('Interaction assertion expectation changed');
        const pass =
          planned.action === 'assertContains'
            ? typeof s.actual === 'string' && s.actual.includes(planned.expected)
            : s.actual === planned.expected;
        if (!pass) throw Error('A failed interaction assertion was labeled passed');
      }
    }
    const complete =
      r.steps.length === p.steps.length &&
      r.steps.every(s => s.passed) &&
      r.blockedRequests.length === 0 &&
      !r.runtimeErrors?.length;
    if (r.passed !== complete) throw Error('Contradictory interaction completion');
  }
  return structuredClone(records);
}
