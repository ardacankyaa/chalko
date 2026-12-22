// The rendered UI check: every route at every viewport, the journeys, and the data assertions, against the running app. It never
// edits project files; it writes only .chalko/ui/. Its last lines are what the gate shows the agent, so the summary comes last.
import { readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureRealFolder, outputFolder } from '../../platform/folder.mjs';
import { readConfig } from '../../project/config.mjs';
import { expectedValue, readSource } from './assertions.mjs';
import { browserUnavailable, launchBrowser, newContext, requestAllowed } from './browser.mjs';
import { DEFAULT_VIEWPORTS, parseUiConfig, PROBLEM_HINTS, thresholdsFrom } from './config.mjs';
import { JOURNEYS_TOTAL_MS, playJourney } from './journeys.mjs';
import { discoverUiTarget, startServer, startStaticServer } from './target.mjs';
import { evaluateView, inspectView, sideOf, unmeasuredParts, viewId } from './view.mjs';

export const UI_CHECK_ID = 'chalko:ui';
export const UI_CHECK_SCRIPT = fileURLToPath(new URL('./main.mjs', import.meta.url));
export const EVIDENCE_DIR = '.chalko/ui';
const MEDIA_BUDGET_MS = 20000;
// For the focus passes of all views together, so a check of many heavy pages says what it left out instead of running out of time.
const FOCUS_BUDGET_MS = 120000;

const clip = (value, max) => {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
};

/** Servers this process started; main.mjs stops them when it is interrupted. */
export const openServers = new Set();

async function evidenceFolder(root) {
  await outputFolder(root);
  const folder = join(root, EVIDENCE_DIR);
  await ensureRealFolder(folder);
  for (const name of await readdir(folder))
    if (/^view-.*\.png$|^ui-check\.json$/.test(name)) await rm(join(folder, name), { force: true });
  return folder;
}

/** Each assertion with its expected value, read from its source once. */
async function prepareAssertions(root, assertions) {
  const sources = new Map();
  const out = [];
  for (const assertion of assertions) {
    if (!sources.has(assertion.source))
      sources.set(
        assertion.source,
        readSource(root, assertion.source).then(
          document => ({ document }),
          error => ({ error: error.message }),
        ),
      );
    const { document, error } = await sources.get(assertion.source);
    out.push({ assertion, expected: error ? { error } : expectedValue(document, assertion) });
  }
  return out;
}

async function playJourneys(browser, result, { origin, allowedOrigins, routes, viewports, journeys }) {
  const deadline = performance.now() + JOURNEYS_TOTAL_MS;
  for (const journey of journeys) {
    const route = journey.route ?? routes[0];
    const viewport = journey.viewport ?? viewports[0];
    if (performance.now() >= deadline) {
      result.journeys.push({
        id: journey.id,
        passed: false,
        steps: [
          {
            action: 'open',
            passed: false,
            reason: 'the ' + JOURNEYS_TOTAL_MS + ' ms budget for all journeys is used up',
          },
        ],
        blockedRequests: [],
        externalBlocked: [],
      });
      continue;
    }
    const context = await newContext(browser, { viewport, allowedOrigins });
    try {
      const outcome = await playJourney(await context.newPage(), origin + route, journey, {
        allowRequest: request => requestAllowed(allowedOrigins, request),
        firstPartyOrigins: [...allowedOrigins],
        deadline,
      });
      result.journeys.push({ ...outcome, route, viewport });
    } finally {
      await context.close().catch(() => {});
    }
  }
}

/**
 * Runs the check for a project root. unavailable is set when it could not run at all (nothing to render, Chrome would not start);
 * a server of the app's that will not start is the app's failure, so it fails the check instead. config is the parsed ui config; it is read from chalko.config.json when left out.
 * @param {string} rootDir
 * @param {{ config?: Record<string, any> | false | null, launch?: Function }} [settings]
 * @returns {Promise<Record<string, any>>} the result, with passed and the report text
 */
export async function runUiCheck(rootDir, { config, launch = launchBrowser } = {}) {
  const root = rootDir;
  if (config === undefined) config = parseUiConfig((await readConfig(root)).ui);
  const ui = config || {};
  const thresholds = ui.thresholds ?? thresholdsFrom();
  const viewports = ui.viewports ?? DEFAULT_VIEWPORTS.map(viewport => [...viewport]);
  const minFontSize = ui.minFontSize ?? { mobile: null, desktop: null };
  const target = await discoverUiTarget(root, config);
  const result = {
    check: UI_CHECK_ID,
    startedAt: new Date().toISOString(),
    target: target.kind,
    routes: target.routes ?? [],
    viewports,
    thresholds: thresholds.effective,
    loosened: thresholds.loosened,
    minFontSize,
    views: [],
    journeys: [],
    error: null,
  };
  if (target.kind === 'none') {
    result.error = 'No UI to render: ' + target.reason;
    result.unavailable = true;
    return finish(result, null);
  }
  const evidence = await evidenceFolder(root);
  const started = [];
  let browser;
  try {
    const assertions = await prepareAssertions(root, ui.assertions ?? []);
    for (const service of ui.services ?? [])
      started.push(await startServer(root, service, { label: 'ui.services ' + service.id }));
    const server = target.kind === 'static' ? await startStaticServer(target.dir) : await startServer(root, target);
    started.push(server);
    for (const entry of started) openServers.add(entry);
    const allowedOrigins = new Set([server.origin, ...(ui.allowedLocalOrigins ?? [])]);
    result.target =
      target.kind === 'static'
        ? 'static ' + (relative(root, target.dir).replaceAll('\\', '/') || '.') + ' at ' + server.origin
        : 'server ' +
          server.origin +
          (target.framework ? ' (' + target.framework + ' dev server)' : target.start ? ' (ui.start)' : '');
    browser = await launch().catch(error => {
      result.unavailable = true;
      throw Error('Chrome could not start: ' + error.message);
    });
    const mediaBudget = { remainingMs: MEDIA_BUDGET_MS };
    const focusBudget = { remainingMs: FOCUS_BUDGET_MS };
    // A route or viewport listed twice is one view: rendering it again would only overwrite its own screenshot.
    const seen = new Set();
    for (const route of result.routes)
      for (const viewport of viewports) {
        if (seen.has(viewId(route, viewport))) continue;
        seen.add(viewId(route, viewport));
        const view = await inspectView(browser, {
          origin: server.origin,
          allowedOrigins,
          route,
          viewport,
          shot: join(evidence, 'view-' + viewId(route, viewport) + '.png'),
          minFontSize: minFontSize[sideOf(viewport)],
          assertions: assertions.filter(({ assertion }) => assertion.route === route),
          mediaBudget,
          focusBudget,
        });
        if (view.screenshot) view.screenshot = relative(root, view.screenshot).replaceAll('\\', '/');
        view.problems = evaluateView(view, thresholds.effective, minFontSize);
        view.unmeasured = unmeasuredParts(view, thresholds.effective);
        result.views.push(view);
      }
    // An assertion whose route is not rendered could never be checked: that is a failure, not a pass.
    for (const { assertion } of assertions)
      if (!result.routes.includes(assertion.route))
        result.views.push({
          id: 'assertion-' + assertion.id,
          route: assertion.route,
          viewport: viewports[0],
          problems: [
            {
              key: 'assertion',
              value: 1,
              max: 0,
              examples: [assertion.id + ': its route ' + assertion.route + ' is not in ui.routes'],
            },
          ],
        });
    await playJourneys(browser, result, {
      origin: server.origin,
      allowedOrigins,
      routes: result.routes,
      viewports,
      journeys: ui.journeys ?? [],
    });
  } catch (error) {
    result.error = clip(error.message, 400);
  } finally {
    await browser?.close().catch(() => {});
    for (const entry of started.reverse()) {
      await entry.close().catch(() => {});
      openServers.delete(entry);
    }
  }
  return finish(result, evidence);
}

async function finish(result, evidence) {
  result.finishedAt = new Date().toISOString();
  result.passed =
    !result.error &&
    result.views.every(view => !view.problems.length) &&
    result.journeys.every(journey => journey.passed);
  result.text = formatReport(result);
  if (evidence)
    await writeFile(join(evidence, 'ui-check.json'), JSON.stringify({ ...result, text: undefined }, null, 1) + '\n');
  return result;
}

function journeyLine(journey) {
  const at = journey.steps.findIndex(step => !step.passed);
  const step = journey.steps[at];
  const why = step
    ? 'step ' +
      (at + 1) +
      ' ' +
      step.action +
      (step.reason
        ? ': ' + clip(step.reason, 200)
        : step.expected !== undefined
          ? ': expected ' + JSON.stringify(step.expected) + ', got ' + clip(JSON.stringify(step.actual), 160)
          : '')
    : journey.runtimeErrors?.length
      ? clip(journey.runtimeErrors[0], 200)
      : journey.blockedRequests?.length
        ? 'it sent a request or navigated outside the app (' + clip(journey.blockedRequests[0], 140) + ')'
        : 'it stopped early';
  return 'journey ' + journey.id + ' failed: ' + why;
}

/**
 * The lines of a passing check's report that a person should still see: thresholds the config loosened, what was measured but not
 * pictured or not loaded, and messages that did not fail a journey. The gate keeps them with the check's result.
 */
export const UI_NOTE = /^(?:Loosened by ui\.thresholds|Coverage limit:|Journeys saw messages)/;

/**
 * A line for a part of a page the check did not measure though a threshold needed it. A pass says nothing about that part, so the
 * gate counts it as work that could not be checked.
 */
export const UI_UNMEASURED = /^Not measured: /;
const UNMEASURED = {
  texts: { what: 'text contrast', unit: 'pieces of text' },
  controls: { what: 'names, overlap and size of controls', unit: 'controls' },
  focus: { what: 'focus indicators', unit: 'controls' },
};

function unmeasuredLines(views) {
  const parts = new Map();
  for (const view of views)
    for (const { part, measured, of } of view.unmeasured ?? [])
      parts.set(part, [
        ...(parts.get(part) ?? []),
        view.route +
          '@' +
          view.viewport.join('x') +
          (measured ? ' (only the first ' + measured + (of === null ? '' : ' of ' + of) : ' (none of ' + of) +
          ' ' +
          UNMEASURED[part].unit +
          ')',
      ]);
  return [...parts].map(
    ([part, at]) =>
      'Not measured: ' +
      UNMEASURED[part].what +
      ' at ' +
      at.slice(0, 3).join(', ') +
      (at.length > 3 ? ' and ' + (at.length - 3) + ' more view(s)' : ''),
  );
}

/** One line per problem kind with the views and up to two examples, then journeys, then the summary. */
export function formatReport(result) {
  const lines = unmeasuredLines(result.views);
  if (result.loosened.length)
    lines.push('Loosened by ui.thresholds in chalko.config.json: ' + result.loosened.join('; '));
  const limits = [...new Set(result.views.flatMap(view => view.coverageLimits ?? []))];
  for (const limit of limits.slice(0, 3)) lines.push('Coverage limit: ' + limit);
  if (limits.length > 3)
    lines.push('Coverage limit: ' + (limits.length - 3) + ' more, listed in ' + EVIDENCE_DIR + '/ui-check.json');
  const warnings = result.journeys.flatMap(journey =>
    (journey.runtimeWarnings ?? []).map(warning => journey.id + ': ' + warning),
  );
  if (warnings.length)
    lines.push(
      'Journeys saw messages that did not fail them: ' +
        warnings
          .slice(0, 3)
          .map(warning => clip(warning, 160))
          .join('; ') +
        ". List expected HTTP codes in the journey's allowStatus.",
    );
  const groups = new Map();
  for (const view of result.views)
    for (const problem of view.problems ?? []) {
      const group = groups.get(problem.key) ?? { views: [], examples: new Set(), max: problem.max, min: problem.min };
      group.views.push(
        view.route + '@' + view.viewport.join('x') + (problem.value !== null ? '=' + problem.value : ''),
      );
      for (const example of problem.examples) if (group.examples.size < 2) group.examples.add(clip(example, 160));
      groups.set(problem.key, group);
    }
  for (const [key, group] of groups) {
    const examples = group.examples.size ? ': ' + [...group.examples].join(' | ') : '';
    if (key === 'load') lines.push('load failed at ' + group.views.join(', ') + examples);
    else if (key === 'assertion') lines.push('assertion failed at ' + group.views.join(', ') + examples);
    else if (key === 'text.belowMinFont')
      lines.push('text below ' + group.min + ' px at ' + group.views.join(', ') + examples);
    else lines.push(key + ' > ' + group.max + ' (' + PROBLEM_HINTS[key] + ') at ' + group.views.join(', ') + examples);
  }
  const failed = result.journeys.filter(journey => !journey.passed);
  for (const journey of failed) lines.push(journeyLine(journey));
  if (result.error && !result.views.length)
    return [...lines, 'Chalko UI check could not run: ' + result.error].join('\n');
  if (result.error) lines.push('ERROR ' + result.error);
  const scope =
    result.target +
    '; ' +
    result.routes.length +
    ' route(s) x ' +
    result.viewports.map(viewport => viewport.join('x')).join(', ') +
    (result.journeys.length ? '; ' + result.journeys.length + ' journey(s)' : '');
  if (result.passed) lines.push('Chalko UI check passed (' + scope + '). Screenshots: ' + EVIDENCE_DIR + '/');
  else {
    const what = [
      groups.size
        ? groups.size +
          ' problem kind(s) in ' +
          result.views.filter(view => view.problems?.length).length +
          '/' +
          result.views.length +
          ' views'
        : '',
      failed.length ? failed.length + '/' + result.journeys.length + ' journey(s) failed' : '',
      result.error ? 'the check could not finish' : '',
    ].filter(Boolean);
    lines.push(
      'Chalko UI check FAILED: ' +
        what.join('; ') +
        ' (' +
        scope +
        '). Details and screenshots: ' +
        EVIDENCE_DIR +
        '/ui-check.json',
    );
  }
  return lines.join('\n');
}

/**
 * The built-in check for the project, or null. A configured chalko:ui check replaces it, and ui: false turns it off. Without a ui
 * config it runs only when there is something to render. Assertion sources are validator inputs: editing one is reported.
 * A UI found without config that cannot be rendered, such as a Vite app whose dependencies are not installed, still gets the check,
 * with coverageGap: nobody asked for the check, so it is not Blocked, but the result must not read as if the UI had been checked.
 * blockedBy says what stops a blocked check: the target, an assertion source or the browser.
 */
export async function builtInUiCheck(manifest, raw) {
  const config = parseUiConfig(raw);
  if (config === false || manifest.checks.some(check => check.id === UI_CHECK_ID)) return null;
  const target = await discoverUiTarget(manifest.root, config);
  if (target.kind === 'none' && !config && !target.unavailable) return null;
  const check = {
    id: UI_CHECK_ID,
    command: ['node', UI_CHECK_SCRIPT, '--root', '.'],
    cwd: manifest.root,
    required: true,
    builtIn: true,
  };
  if (target.kind === 'none' && !config)
    return {
      ...check,
      coverageGap:
        'The rendered UI check did not run: ' +
        target.reason +
        '. Make the UI renderable, configure ui in chalko.config.json, or set "ui": false if there is no UI to check.',
    };
  const sources = [...new Set((config?.assertions ?? []).map(assertion => assertion.source))];
  const missing = sources.find(source => !manifest.files.includes(source));
  const browser = target.kind === 'none' || missing ? null : browserUnavailable();
  const blocked =
    target.kind === 'none'
      ? { blockedReason: 'Nothing to render: ' + target.reason, blockedBy: 'target' }
      : missing
        ? { blockedReason: 'The assertion source ' + missing + ' is not a project file', blockedBy: 'assertion' }
        : browser
          ? { blockedReason: browser, blockedBy: 'browser' }
          : {};
  return { ...check, ...(sources.length ? { protectedInputs: sources } : {}), ...blocked };
}
