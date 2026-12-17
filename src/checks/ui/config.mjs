// The ui key of chalko.config.json. It is pinned with the rest of the file, so an agent cannot loosen a threshold, drop a
// journey or change an assertion without the person seeing it.
//
//   ui: false                      no rendered check
//   ui: {
//     url, start, readyPath, startTimeoutMs    a server on this machine, started by start if given
//     static                                   or a folder to serve (the default is the project root's index.html)
//     routes, viewports                        what to render
//     allowedLocalOrigins, services            other local servers the page may call; services are started too
//     thresholds                               per-metric maximums, optionally { mobile, desktop }
//     minFontSize                              smallest rendered text in CSS px, optionally { mobile, desktop }
//     assertions                               rendered values that must match the project's data (assertions.mjs)
//     journeys                                 interactions to play and their expected results (journeys.mjs)
//   }
import { isAbsolute } from 'node:path';
import { parseAssertions } from './assertions.mjs';
import { parseJourneys } from './journeys.mjs';
import { argv, identifier, isObject, loopbackUrl, onlyKeys, routePath, uiError, viewport } from './values.mjs';

export const DEFAULT_VIEWPORTS = Object.freeze([
  [1440, 1000],
  [390, 900],
]);
/** Below this width a viewport is mobile, for thresholds and font sizes given as { mobile, desktop }. */
export const MOBILE_MAX_WIDTH = 768;
export const START_TIMEOUT_MS = 30000;
const MAX_START_TIMEOUT_MS = 120000;

/** The most each view may have of a measured problem; null means reported, not enforced. */
export const DEFAULT_THRESHOLDS = Object.freeze({
  pageErrors: 0,
  consoleErrors: 0,
  failedRequests: 0,
  blank: 0,
  'overflow.horizontal': 0,
  'overlap.area': 0,
  'controls.unnamed': 0,
  'images.missingAlt': 0,
  'contrast.belowAA': 0,
  'focus.noIndicator': 0,
  'targets.below24': Object.freeze({ mobile: 0, desktop: null }),
  'targets.below44': Object.freeze({ mobile: null, desktop: null }),
});

export const PROBLEM_HINTS = Object.freeze({
  pageErrors: 'uncaught page exception',
  consoleErrors: 'console error',
  failedRequests: 'failed request to the app',
  blank: 'page rendered no visible content',
  'overflow.horizontal': 'horizontal page overflow (px)',
  'overlap.area': 'interactive controls overlap (px²); each control must be separately clickable',
  'controls.unnamed': 'controls without an accessible name',
  'images.missingAlt': 'images without alt text',
  'contrast.belowAA': 'text below WCAG AA contrast',
  'focus.noIndicator': 'controls without a visible focus indicator',
  'targets.below24': 'targets under 24 CSS px (WCAG 2.2 2.5.8)',
  'targets.below44': 'targets under 44 CSS px',
  'text.belowMinFont': 'text rendered below ui.minFontSize',
  assertion: 'a rendered value does not match the project data',
});

const pair = value =>
  isObject(value)
    ? { mobile: value.mobile ?? null, desktop: value.desktop ?? null }
    : { mobile: value, desktop: value };

/** The thresholds in effect, and every loosening against the defaults: a loosened check is always printed, never silent. */
export function thresholdsFrom(raw) {
  if (raw !== undefined && !isObject(raw)) throw uiError('thresholds must be an object');
  const effective = {};
  const loosened = [];
  const valid = value => value === null || (Number.isFinite(value) && value >= 0);
  for (const [key, value] of Object.entries(DEFAULT_THRESHOLDS)) effective[key] = pair(value);
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, key)) throw uiError('unknown threshold ' + key);
    if (isObject(value)) onlyKeys(value, ['mobile', 'desktop'], 'thresholds.' + key);
    const next = { ...effective[key], ...(isObject(value) ? value : pair(value)) };
    if (!valid(next.mobile) || !valid(next.desktop))
      throw uiError('threshold ' + key + ' must be a non-negative number or null');
    for (const side of ['mobile', 'desktop']) {
      const before = effective[key][side];
      const after = next[side];
      if (before !== null && (after === null || after > before))
        loosened.push(
          key + '.' + side + ' ' + (after === null ? 'not enforced' : 'max ' + after) + ' (default max ' + before + ')',
        );
    }
    effective[key] = next;
  }
  return { effective, loosened };
}

function minFontSize(raw) {
  if (raw === undefined) return { mobile: null, desktop: null };
  const valid = value => value === null || (Number.isFinite(value) && value >= 1 && value <= 72);
  if (isObject(raw)) onlyKeys(raw, ['mobile', 'desktop'], 'minFontSize');
  const sizes = pair(raw);
  if (!valid(sizes.mobile) || !valid(sizes.desktop))
    throw uiError('minFontSize must be a size of 1-72 CSS px, or { mobile, desktop } with sizes or null');
  return sizes;
}

function service(raw, index) {
  const label = 'services[' + index + ']';
  onlyKeys(raw, ['id', 'url', 'start', 'readyPath', 'startTimeoutMs'], label);
  const url = loopbackUrl(raw.url, label + '.url');
  return {
    id: raw.id === undefined ? 'service-' + (index + 1) : identifier(raw.id, label + '.id', 60),
    origin: url.origin,
    url: url.href,
    start: argv(raw.start, label + '.start'),
    readyPath: raw.readyPath === undefined ? url.pathname + url.search : routePath(raw.readyPath, label + '.readyPath'),
    startTimeoutMs: startTimeout(raw.startTimeoutMs, label + '.startTimeoutMs'),
  };
}

function startTimeout(value, label) {
  if (value === undefined) return START_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1000 || value > MAX_START_TIMEOUT_MS)
    throw uiError(label + ' must be 1000-' + MAX_START_TIMEOUT_MS + ' ms');
  return value;
}

export const UI_KEYS = Object.freeze([
  'url',
  'start',
  'readyPath',
  'startTimeoutMs',
  'static',
  'routes',
  'viewports',
  'allowedLocalOrigins',
  'services',
  'thresholds',
  'minFontSize',
  'assertions',
  'journeys',
]);

/** Returns null when the key is absent, false for ui: false, or the normalized config. Unknown keys are refused. */
export function parseUiConfig(raw) {
  if (raw === undefined) return null;
  if (raw === false) return false;
  onlyKeys(raw, UI_KEYS, 'ui');
  const out = {};
  if (raw.url !== undefined) out.url = loopbackUrl(raw.url, 'url').href;
  if (raw.start !== undefined) {
    if (!out.url) throw uiError('start needs url, the address the started server answers at');
    out.start = argv(raw.start, 'start');
  }
  if (raw.readyPath !== undefined) {
    if (!out.url) throw uiError('readyPath needs url');
    out.readyPath = routePath(raw.readyPath, 'readyPath');
  }
  if (raw.startTimeoutMs !== undefined) {
    if (!out.start) throw uiError('startTimeoutMs needs start');
    out.startTimeoutMs = startTimeout(raw.startTimeoutMs, 'startTimeoutMs');
  }
  if (raw.static !== undefined) {
    if (out.url) throw uiError('static and url are exclusive');
    if (
      typeof raw.static !== 'string' ||
      !raw.static ||
      isAbsolute(raw.static) ||
      /^[a-z]:/i.test(raw.static) ||
      raw.static.split(/[\\/]/).some(part => part === '..' || (part.startsWith('.') && part !== '.'))
    )
      throw uiError('static must be a relative folder inside the project');
    out.static = raw.static.replaceAll('\\', '/');
  }
  if (raw.routes !== undefined) {
    if (!Array.isArray(raw.routes) || !raw.routes.length || raw.routes.length > 20)
      throw uiError('routes must list 1-20 paths');
    out.routes = [...new Set(raw.routes.map((route, i) => routePath(route, 'routes[' + i + ']')))];
  }
  if (raw.viewports !== undefined) {
    if (!Array.isArray(raw.viewports) || !raw.viewports.length || raw.viewports.length > 6)
      throw uiError('viewports must list 1-6 [width, height] pairs');
    out.viewports = raw.viewports.map((value, i) => viewport(value, 'viewports[' + i + ']'));
  }
  const allowed = new Set();
  if (raw.allowedLocalOrigins !== undefined) {
    if (!Array.isArray(raw.allowedLocalOrigins) || raw.allowedLocalOrigins.length > 8)
      throw uiError('allowedLocalOrigins must list up to 8 loopback origins');
    for (const [i, value] of raw.allowedLocalOrigins.entries()) {
      const url = loopbackUrl(value, 'allowedLocalOrigins[' + i + ']');
      if (url.pathname !== '/' || url.search || url.hash)
        throw uiError('allowedLocalOrigins[' + i + '] must be an origin with no path');
      allowed.add(url.origin);
    }
  }
  if (raw.services !== undefined) {
    if (!Array.isArray(raw.services) || raw.services.length > 3) throw uiError('services must list at most 3 servers');
    out.services = raw.services.map(service);
    for (const entry of out.services) allowed.add(entry.origin);
  }
  if (allowed.size) out.allowedLocalOrigins = [...allowed];
  out.thresholds = thresholdsFrom(raw.thresholds);
  out.minFontSize = minFontSize(raw.minFontSize);
  out.assertions = raw.assertions === undefined ? [] : parseAssertions(raw.assertions);
  out.journeys = raw.journeys === undefined ? [] : parseJourneys(raw.journeys);
  return out;
}
