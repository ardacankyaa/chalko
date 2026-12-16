#!/usr/bin/env node
/** Built-in rendered UI check (chalko:ui). Captures routes in Chrome, evaluates render metrics and runs declared interaction journeys. */
import http from 'node:http';
import net from 'node:net';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { loadChromium, PLAYWRIGHT_MISSING } from '../../src/checks/ui/playwright.mjs';
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { measureCaptureMetricsWithExamples, parseStructureSummary } from '../../src/checks/ui/metrics.mjs';
import { inspectRenderedFindings } from './ui-rendered-findings.mjs';
import { discoverSmokeControls, runAutomaticSmoke } from './ui-smoke.mjs';
import { inspectSlideText } from './ui-text-geometry.mjs';
import {
  inspectReportTotals,
  parseReportTotals,
  prepareReportTotals,
  validateReportTargets,
} from './ui-report-totals.mjs';
import { hash } from './evidence.mjs';
import { readPolicyFile } from './policy-file.mjs';
import { MAX_VISUAL_VIEWS } from './vision-input.mjs';
import { JOURNEYS_TOTAL_WALL_MS, readProductJourneys, runProductJourney } from './product-journeys.mjs';
import {
  executableCommand,
  prepareProcessLaunch,
  registerManagedProcess,
  stopAllProcesses,
  terminateProcessTree,
  validationEnvironment,
} from './process.mjs';

export const UI_CHECK_ID = 'chalko:ui',
  UI_CHECK_SCRIPT = fileURLToPath(import.meta.url),
  MOBILE_MAX_WIDTH = 768,
  EVIDENCE_DIR = '.chalko/ui';
export const DEFAULT_VIEWPORTS = Object.freeze([
  [1440, 1000],
  [390, 900],
]);
// The capture packet the visual (UI/UX) review reads when chalko.config.json sets visualReview without its own runtime-ui check.
export const UI_CAPTURE_PACKET = '.chalko/captures/chalko-ui.json';
/** Stable view id for a route and viewport, e.g. root-390x844; also the screenshot name stem. */
export const uiViewId = (route, viewport) =>
  (route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'root') + '-' + viewport.join('x');
/** Stable view id for a captured page section or slide within a route and viewport. */
export const sectionViewId = (route, viewport, sectionId) => uiViewId(route, viewport) + '--' + sectionId;
/** Maximum allowed value per view; null = reported, not enforced. Per-key {mobile,desktop}; mobile = viewport width < 768. */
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
export const UI_PROBLEM_HINTS = {
  'slides.clippedText': 'text outside the captured slide or a clipping container',
  'slides.smallText': 'slide text rendered below 14px font size',
  'slides.fitCoverage': 'slide text fit could not be fully measured',
  'report.total': 'a displayed total does not match its declared source or could not be verified',
  'svg.textHeight': 'SVG text below 9 CSS px at a mobile viewport',
  'products.reusedImage': 'different products use the same rendered image URL',
  'products.brokenImage': 'product image failed to render',
  'products.croppedImage': 'object-fit cover retains less than 40% of the product image',
  'anchors.stickyOverlap': 'sticky header covers the top of a hash target',
  'scroll.centerClipping': 'centered content starts before the reachable scroll range',
  pageErrors: 'uncaught page exception',
  consoleErrors: 'console error',
  failedRequests: 'failed same-origin request',
  blank: 'page rendered no visible content',
  'overflow.horizontal': 'horizontal page overflow (px)',
  'overlap.area': 'interactive controls overlap (px2); each control must be separately clickable',
  'controls.unnamed': 'controls without an accessible name',
  'images.missingAlt': 'images without alt text',
  'contrast.belowAA': 'text below WCAG AA contrast',
  'focus.noIndicator': 'controls without a visible focus indicator',
  'targets.below24': 'targets under 24 CSS px (WCAG 2.2 2.5.8)',
  'targets.below44': 'targets under 44 CSS px',
};
export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
});
const BUILD_SOURCES = new Set(['.ts', '.tsx', '.jsx', '.vue', '.svelte', '.scss', '.sass', '.less', '.coffee']),
  SENSITIVE = /secret|credential|private[-_]?key|service[-_]?account|^id_(?:rsa|dsa|ecdsa|ed25519)/i;
const MAX_FILE_BYTES = 8 * 1024 * 1024,
  NAV_TIMEOUT = 20000,
  IDLE_TIMEOUT = 5000,
  BLANK_WAIT = 10000,
  MEDIA_WAIT = 10000,
  MEDIA_CHECK_BUDGET = 20000,
  START_TIMEOUT = 30000,
  MAX_START_TIMEOUT = 120000,
  SERVER_LIFETIME = 15 * 60000,
  LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const inside = (root, path) => {
  const r = relative(root, path);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
};
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v),
  fail = m => {
    throw Error('Invalid ui config: ' + m);
  };

const parseLoopbackOrigin = (raw, label) => {
  let u;
  try {
    u = new URL(raw);
  } catch {
    fail(label + ' must be an absolute http URL');
  }
  if (
    !['http:', 'https:'].includes(u.protocol) ||
    !LOOPBACK.has(u.hostname) ||
    u.username ||
    u.password ||
    !u.port ||
    u.pathname !== '/' ||
    u.search ||
    u.hash
  )
    fail(label + ' must be http(s)://127.0.0.1|localhost|[::1]:PORT');
  return u.origin;
};
/** Validates chalko.config.json `ui`. Returns null (absent), false (explicit opt-out) or a normalized object. Unknown keys are refused. */
export function parseUiConfig(raw) {
  if (raw === undefined) return null;
  if (raw === false) return false;
  if (!isObject(raw)) fail('expected an object or false');
  const known = [
      'url',
      'start',
      'readyPath',
      'routes',
      'viewports',
      'static',
      'thresholds',
      'startTimeoutMs',
      'allowedLocalOrigins',
      'services',
      'sections',
      'reportTotals',
    ],
    extra = Object.keys(raw).filter(k => !known.includes(k));
  if (extra.length) fail('unknown key ' + extra[0]);
  const out = {};
  if (raw.url !== undefined) {
    let u;
    try {
      u = new URL(raw.url);
    } catch {
      fail('url must be an absolute http URL');
    }
    if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK.has(u.hostname) || u.username || u.password || !u.port)
      fail('url must be http(s)://127.0.0.1|localhost|[::1] with an explicit port');
    out.url = u.href;
  }
  if (raw.start !== undefined) {
    if (
      !Array.isArray(raw.start) ||
      !raw.start.length ||
      raw.start.length > 40 ||
      !raw.start.every(v => typeof v === 'string' && v && v.length < 4096 && !v.includes('\0'))
    )
      fail('start must be a nonempty argv array');
    if (!out.url) fail('start requires url');
    out.start = [...raw.start];
  }
  const path = (v, k) => {
    if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//') || v.length > 512 || /[\0\s\\]/.test(v))
      fail(k + ' must be a path starting with /');
    return v;
  };
  if (raw.readyPath !== undefined) {
    if (!out.url) fail('readyPath requires url');
    out.readyPath = path(raw.readyPath, 'readyPath');
  }
  if (raw.routes !== undefined) {
    if (!Array.isArray(raw.routes) || !raw.routes.length || raw.routes.length > 20) fail('routes must list 1-20 paths');
    out.routes = raw.routes.map(r => path(r, 'route'));
  }
  if (raw.viewports !== undefined) {
    if (
      !Array.isArray(raw.viewports) ||
      !raw.viewports.length ||
      raw.viewports.length > 6 ||
      !raw.viewports.every(
        v => Array.isArray(v) && v.length === 2 && v.every(n => Number.isInteger(n) && n >= 200 && n <= 4000),
      )
    )
      fail('viewports must list 1-6 [width,height] pairs of 200-4000 px');
    out.viewports = raw.viewports.map(v => [...v]);
  }
  if (raw.static !== undefined) {
    if (out.url) fail('static and url are exclusive');
    if (
      typeof raw.static !== 'string' ||
      !raw.static ||
      isAbsolute(raw.static) ||
      raw.static.split(/[\\/]/).some(s => s === '..' || (s.startsWith('.') && s !== '.'))
    )
      fail('static must be a relative directory inside the project');
    out.static = raw.static.replaceAll('\\', '/');
  }
  if (raw.startTimeoutMs !== undefined) {
    if (
      !out.start ||
      !Number.isInteger(raw.startTimeoutMs) ||
      raw.startTimeoutMs < 1000 ||
      raw.startTimeoutMs > MAX_START_TIMEOUT
    )
      fail('startTimeoutMs needs start and 1000-' + MAX_START_TIMEOUT);
    out.startTimeoutMs = raw.startTimeoutMs;
  }
  const allowed = new Set();
  if (raw.allowedLocalOrigins !== undefined) {
    if (
      !Array.isArray(raw.allowedLocalOrigins) ||
      raw.allowedLocalOrigins.length > 8 ||
      raw.allowedLocalOrigins.some(v => typeof v !== 'string')
    )
      fail('allowedLocalOrigins must list up to 8 loopback origin URLs');
    for (const entry of raw.allowedLocalOrigins) allowed.add(parseLoopbackOrigin(entry, 'allowedLocalOrigins entry'));
  }
  if (raw.services !== undefined) {
    if (!Array.isArray(raw.services) || raw.services.length > 3)
      fail('services must list at most 3 helper service entries');
    out.services = raw.services.map((svc, idx) => {
      if (!isObject(svc)) fail('services[' + idx + '] must be an object');
      const extraKeys = Object.keys(svc).filter(
        k => !['id', 'url', 'start', 'readyPath', 'startTimeoutMs'].includes(k),
      );
      if (extraKeys.length) fail('unknown services key ' + extraKeys[0]);
      let u;
      try {
        u = new URL(svc.url);
      } catch {
        fail('services[' + idx + '].url must be an absolute http URL');
      }
      if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK.has(u.hostname) || u.username || u.password || !u.port)
        fail('services[' + idx + '].url must be http(s)://127.0.0.1|localhost|[::1] with an explicit port');
      if (
        !Array.isArray(svc.start) ||
        !svc.start.length ||
        svc.start.length > 40 ||
        !svc.start.every(v => typeof v === 'string' && v && v.length < 4096 && !v.includes('\0'))
      )
        fail('services[' + idx + '].start must be a nonempty argv array');
      const readyPath =
        svc.readyPath !== undefined ? path(svc.readyPath, 'services[' + idx + '].readyPath') : u.pathname + u.search;
      const startTimeoutMs = svc.startTimeoutMs !== undefined ? svc.startTimeoutMs : START_TIMEOUT;
      if (!Number.isInteger(startTimeoutMs) || startTimeoutMs < 1000 || startTimeoutMs > MAX_START_TIMEOUT)
        fail('services[' + idx + '].startTimeoutMs must be 1000-' + MAX_START_TIMEOUT);
      allowed.add(u.origin);
      return {
        id: typeof svc.id === 'string' && /^[a-zA-Z0-9:_-]{1,60}$/.test(svc.id) ? svc.id : 'service-' + (idx + 1),
        origin: u.origin,
        url: u.href,
        start: [...svc.start],
        readyPath,
        startTimeoutMs,
      };
    });
  }
  if (raw.sections !== undefined) {
    if (!Array.isArray(raw.sections) || !raw.sections.length || raw.sections.length > 6)
      fail('sections must list 1-6 selector entries');
    const seenIds = new Set();
    out.sections = raw.sections.map((sec, idx) => {
      if (!isObject(sec)) fail('sections[' + idx + '] must be an object');
      const extraKeys = Object.keys(sec).filter(k => !['id', 'selector', 'route', 'viewport', 'fit'].includes(k));
      if (extraKeys.length) fail('unknown sections key ' + extraKeys[0]);
      if (typeof sec.id !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(sec.id) || seenIds.has(sec.id))
        fail('sections[' + idx + '].id must be unique and match [a-zA-Z0-9_-]{1,40}');
      seenIds.add(sec.id);
      if (
        typeof sec.selector !== 'string' ||
        !sec.selector.trim() ||
        sec.selector.length > 200 ||
        /[\x00-\x1f\x7f]/.test(sec.selector)
      )
        fail('sections[' + idx + '].selector must be a short CSS selector string');
      const entry = { id: sec.id, selector: sec.selector.trim() };
      if (sec.fit !== undefined && typeof sec.fit !== 'boolean') fail('sections[' + idx + '].fit must be a boolean');
      if (sec.fit === true) entry.fit = true;
      if (sec.route !== undefined) entry.route = path(sec.route, 'sections[' + idx + '].route');
      if (sec.viewport !== undefined) {
        if (
          !Array.isArray(sec.viewport) ||
          sec.viewport.length !== 2 ||
          !sec.viewport.every(n => Number.isInteger(n) && n >= 200 && n <= 4000)
        )
          fail('sections[' + idx + '].viewport must be a [width,height] pair of 200-4000 px');
        entry.viewport = [...sec.viewport];
      }
      return entry;
    });
  }
  if (raw.reportTotals !== undefined) out.reportTotals = parseReportTotals(raw.reportTotals, path, fail);
  if (allowed.size) out.allowedLocalOrigins = [...allowed];
  out.thresholds = thresholdsFrom(raw.thresholds);
  return out;
}
function validateSlideTargets(sections, routes, viewports) {
  for (const section of sections?.filter(section => section.fit) ?? [])
    if (
      !routes?.length ||
      (section.route && !routes.includes(section.route)) ||
      (section.viewport && !viewports.some(([w, h]) => w === section.viewport[0] && h === section.viewport[1]))
    )
      fail('sections fit check ' + section.id + ' needs a captured route and viewport');
}

function renderedProblems(findings) {
  const byKey = new Map();
  for (const { key, selector, detail } of findings) {
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(selector + ' — ' + detail);
  }
  return Array.from(byKey, ([key, examples]) => ({
    key,
    value: examples.length,
    max: 0,
    examples: examples.slice(0, 3),
  }));
}
const pair = v => (isObject(v) ? { mobile: v.mobile ?? null, desktop: v.desktop ?? null } : { mobile: v, desktop: v });
/** Effective thresholds plus every loosening relative to the defaults (always printed, never silent). */
export function thresholdsFrom(raw) {
  if (raw !== undefined && !isObject(raw)) fail('thresholds must be an object');
  const effective = {},
    loosened = [],
    ok = v => v === null || (Number.isFinite(v) && v >= 0);
  for (const [key, def] of Object.entries(DEFAULT_THRESHOLDS)) effective[key] = pair(def);
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, key)) fail('unknown threshold ' + key);
    if (isObject(value) && Object.keys(value).some(k => !['mobile', 'desktop'].includes(k)))
      fail('threshold ' + key + ' accepts only mobile/desktop');
    const next = { ...effective[key], ...(isObject(value) ? value : pair(value)) };
    if (!ok(next.mobile) || !ok(next.desktop)) fail('threshold ' + key + ' must be a non-negative number or null');
    for (const side of ['mobile', 'desktop']) {
      const d = effective[key][side],
        n = next[side];
      if (d !== null && (n === null || n > d))
        loosened.push(key + '.' + side + ' ' + (n === null ? 'not enforced' : 'max ' + n) + ' (default max ' + d + ')');
    }
    effective[key] = next;
  }
  return { effective, loosened };
}

/** Local script/style references that need a build step; such an index.html cannot be served as-is. */
export function buildTimeReferences(html) {
  const refs = [...String(html).matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']?([^"'\s>]+)/gi)]
    .map(m => m[1])
    .filter(u => !/^(?:[a-z]+:)?\/\//i.test(u) && !/^(?:data|blob|mailto):/i.test(u));
  return refs.filter(u => BUILD_SOURCES.has(extname(u.split(/[?#]/)[0]).toLowerCase()));
}
/** Target: configured server, configured static dir, or zero-config root index.html (else up to MAX_ROOT_PAGES root-level pages). Returns {kind,...} or {kind:'none',reason}. Reads files only. */
// Zero-config dev servers for frameworks whose pages need a build step: the project's own installed binary, run with node (no shell, no npx) on a free loopback port.
const FRAMEWORKS = Object.freeze([
  {
    name: 'next',
    bin: 'node_modules/next/dist/bin/next',
    args: port => ['dev', '-p', port, '-H', '127.0.0.1'],
    timeout: 120000,
  },
  {
    name: 'vite',
    bin: 'node_modules/vite/bin/vite.js',
    args: port => ['--port', port, '--strictPort', '--host', '127.0.0.1'],
    timeout: 60000,
  },
]);
export async function detectFramework(root) {
  let pkg;
  try {
    pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  for (const f of FRAMEWORKS) {
    if (typeof deps[f.name] !== 'string') continue;
    const bin = join(root, f.bin);
    try {
      const real = await realpath(bin);
      if (!inside(root, real) || !(await stat(real)).isFile()) throw Error();
    } catch {
      return {
        name: f.name,
        missing:
          'package.json lists ' +
          f.name +
          ' but ' +
          f.bin +
          ' is not installed inside the project; run the project install first',
      };
    }
    return { name: f.name, start: ['node', bin.replaceAll('\\', '/'), ...f.args('{port}')], timeout: f.timeout };
  }
  return null;
}
export async function discoverUiTarget(root, config) {
  if (config === false) return { kind: 'none', reason: 'disabled by ui:false in chalko.config.json' };
  const ui = config ?? {};
  if (ui.url) {
    const u = new URL(ui.url);
    return {
      kind: 'server',
      origin: u.origin,
      url: ui.url,
      start: ui.start ?? null,
      readyPath: ui.readyPath ?? u.pathname,
      routes: ui.routes ?? [u.pathname + u.search],
      startTimeoutMs: ui.startTimeoutMs ?? START_TIMEOUT,
    };
  }
  if (!ui.static) {
    const f = await detectFramework(root);
    if (f?.missing) return { kind: 'none', reason: f.missing };
    if (f)
      return {
        kind: 'server',
        framework: f.name,
        autoPort: true,
        origin: null,
        start: f.start,
        readyPath: '/',
        routes: ui.routes ?? ['/'],
        startTimeoutMs: ui.startTimeoutMs ?? f.timeout,
      };
  }
  const dir = resolve(root, ui.static ?? '.');
  if (!inside(root, dir)) return { kind: 'none', reason: 'static directory outside the project' };
  const index = await readPage(dir, 'index.html');
  if (index !== null) return staticTarget(dir, [{ name: 'index.html', html: index }], ui.routes ?? ['/']);
  // Configured routes name the pages to check, so a missing index.html does not matter; a missing page fails the check itself.
  if (ui.routes) return { kind: 'static', dir, routes: ui.routes };
  if (ui.static) return { kind: 'none', reason: 'configured static directory has no index.html' };
  // Zero-config fallback for a standalone page saved under another name (report.html): a few root-level pages are checked as routes.
  const pages = await rootPages(dir);
  if (!pages.length) return { kind: 'none', reason: 'no root index.html and no ui config' };
  if (pages.length > MAX_ROOT_PAGES)
    return {
      kind: 'none',
      reason:
        pages.length +
        ' root HTML files and no index.html (' +
        pages.slice(0, 3).join(', ') +
        ', …); set ui.routes in chalko.config.json',
    };
  const found = [];
  for (const name of pages) {
    const html = await readPage(dir, name);
    if (html !== null) found.push({ name, html });
  }
  if (!found.length) return { kind: 'none', reason: 'no root index.html and no ui config' };
  return staticTarget(
    dir,
    found,
    found.map(p => '/' + encodeURIComponent(p.name)),
  );
}
/** At most this many root-level pages are auto-checked when there is no index.html; more need ui.routes. */
export const MAX_ROOT_PAGES = 4;
async function readPage(dir, name) {
  try {
    const info = await lstat(join(dir, name));
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return await readFile(join(dir, name), 'utf8');
  } catch {
    return null;
  }
}
async function rootPages(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter(e => e.isFile() && /\.html?$/i.test(e.name) && !e.name.startsWith('.') && !SENSITIVE.test(e.name))
      .map(e => e.name)
      .sort();
  } catch {
    return [];
  }
}
function staticTarget(dir, pages, routes) {
  for (const { name, html } of pages) {
    const build = buildTimeReferences(html);
    if (build.length)
      return {
        kind: 'none',
        reason:
          name + ' references build-time sources (' + build.slice(0, 3).join(', ') + '); configure ui.url and ui.start',
      };
  }
  return { kind: 'static', dir, routes };
}

/** Maps a request path to a file under root, or null. Refuses dotfile segments (.git, .chalko, .env), traversal, backslashes, sensitive names, symlinks/junctions anywhere on the path, hard links, unknown types and oversized files. */
export async function resolveStaticFile(rootDir, urlPath) {
  const root = await realpath(rootDir);
  let p;
  try {
    p = decodeURIComponent(String(urlPath).split(/[?#]/)[0]);
  } catch {
    return null;
  }
  if (!p.startsWith('/') || /[\0\\]/.test(p)) return null;
  const parts = p.split('/').slice(1);
  if (parts.at(-1) === '') parts[parts.length - 1] = 'index.html';
  if (parts.some(s => !s || s.startsWith('.') || s.includes(':') || SENSITIVE.test(s))) return null;
  const file = join(root, ...parts);
  if (!inside(root, file)) return null;
  try {
    let info = await stat(file);
    if (info.isDirectory()) return (await realpath(file)) === file ? { redirect: p.replace(/\/?$/, '/') } : null;
    if (!MIME[extname(file).toLowerCase()]) return null;
    info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) return null;
    if ((await realpath(file)) !== file) return null; // any symlink or junction on the path changes the real path
    if (info.size > MAX_FILE_BYTES) return { tooLarge: true };
    return { file, type: MIME[extname(file).toLowerCase()], size: info.size };
  } catch {
    return null;
  }
}
/** Read-only 127.0.0.1 server for a static directory. Host header must match (DNS rebinding); GET/HEAD only. */
export async function startStaticServer(dir) {
  const root = await realpath(dir);
  const server = http.createServer(async (req, res) => {
    const local = '127.0.0.1:' + server.address().port,
      head = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (req.headers.host !== local) {
      res.writeHead(421, head).end();
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { ...head, Allow: 'GET, HEAD' }).end();
      return;
    }
    const pathname = String(req.url).split(/[?#]/)[0],
      hit = await resolveStaticFile(root, pathname);
    if (!hit) {
      res.writeHead(pathname === '/favicon.ico' ? 204 : 404, head).end();
      return;
    } // Chrome's implicit favicon probe is not a page defect.
    if (hit.redirect) {
      res.writeHead(301, { ...head, Location: hit.redirect }).end();
      return;
    }
    if (hit.tooLarge) {
      res.writeHead(413, head).end();
      return;
    }
    try {
      const bytes = await readFile(hit.file);
      res.writeHead(200, { ...head, 'Content-Type': hit.type, 'Content-Length': bytes.length });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch {
      res.writeHead(404, head).end();
    }
  });
  await new Promise((ok, no) => {
    server.once('error', no);
    server.listen(0, '127.0.0.1', ok);
  });
  let closing;
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () =>
      (closing ??= new Promise(r => {
        server.closeAllConnections();
        server.close(() => r());
      })),
  };
}
const freeLoopbackPort = () =>
  new Promise((done, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });
async function withFreePort(target) {
  const port = String(await freeLoopbackPort());
  return {
    ...target,
    origin: 'http://127.0.0.1:' + port,
    url: 'http://127.0.0.1:' + port + '/',
    start: target.start.map(a => (a === '{port}' ? port : a)),
  };
}
const probe = async (url, ms = 1500) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), redirect: 'manual' });
    await r.body?.cancel();
    return true;
  } catch {
    return false;
  }
};
/** Launches ui.start contained (Windows Job Object; process group elsewhere), waits for readyPath, and refuses a port that already answers. */
export async function startConfiguredServer(root, target, { now = Date.now, spawnProcess = spawn } = {}) {
  const ready = new URL(target.readyPath, target.origin).href;
  if (!target.start) {
    if (!(await probe(ready, 3000)))
      throw Error('ui.url ' + target.origin + ' is not reachable and no ui.start is configured');
    return { origin: target.origin, close: async () => {}, output: () => '' };
  }
  if (await probe(ready))
    throw Error(
      'Something already answers at ' +
        target.origin +
        ' before ui.start ran; refusing to test an unknown server. Stop it or change ui.url.',
    );
  const env = { ...validationEnvironment(), BROWSER: 'none', CI: '1' };
  const launch = await prepareProcessLaunch(executableCommand(target.start, { env }), {
    deadline: now() + SERVER_LIFETIME,
    cwd: root,
    env,
  });
  let child;
  try {
    child = spawnProcess(launch[0], launch.slice(1), {
      cwd: root,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
  } catch (e) {
    throw Error('ui.start could not launch: ' + [e?.code, e?.message ?? String(e)].filter(Boolean).join(': '));
  }
  const missing = ['stdout', 'stderr'].filter(name => !child?.[name]);
  if (missing.length) {
    child?.on?.('error', () => {});
    if (Number.isInteger(child?.pid) && child.pid > 0)
      try {
        child.kill('SIGKILL');
      } catch {}
    throw Error('ui.start could not launch: missing stdio (' + missing.join(', ') + ')');
  }
  const unregister = registerManagedProcess(child, launch);
  let output = '',
    exited = null;
  const keep = d => {
    output = (output + d).slice(-8192);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('error', e => {
    exited ??= e?.code || e?.message || 'error';
  });
  child.once('exit', (code, signal) => {
    exited ??= code === null && signal ? 'signal ' + signal : 'exit ' + code;
  });
  const close = async () => {
      try {
        return await terminateProcessTree(child);
      } finally {
        unregister();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    },
    end = now() + target.startTimeoutMs;
  try {
    while (true) {
      if (exited)
        throw Error(
          'ui.start exited before ' +
            ready +
            ' answered (' +
            exited +
            '): ' +
            output.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300),
        );
      if (await probe(ready, 1000)) break;
      if (now() >= end) throw Error('ui.start did not answer at ' + ready + ' within ' + target.startTimeoutMs + ' ms');
      await new Promise(r => setTimeout(r, 250));
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { origin: target.origin, close, output: () => output, child };
}

const valueOf = (view, key) =>
  key === 'pageErrors'
    ? view.pageErrors.length
    : key === 'consoleErrors'
      ? view.consoleErrors.length
      : key === 'failedRequests'
        ? view.failedRequests.length
        : key === 'blank'
          ? view.blank === undefined
            ? undefined
            : view.blank
              ? 1
              : 0
          : view.metrics?.[key];
/** Pure threshold evaluation for one view: [{key,value,max,examples}]. Unmeasured enforced metrics are failures, never passes. */
export function evaluateView(view, thresholds = thresholdsFrom().effective) {
  if (view.error) return [{ key: 'load', value: null, max: 0, examples: [view.error] }];
  const side = view.viewport[0] < MOBILE_MAX_WIDTH ? 'mobile' : 'desktop',
    out = [];
  for (const [key, limit] of Object.entries(thresholds)) {
    const max = limit?.[side];
    if (max === null || max === undefined) continue;
    const value = valueOf(view, key);
    if (value === undefined) {
      out.push({ key, value: null, max, examples: ['not measured'] });
      continue;
    }
    if (value > max)
      out.push({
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
        // Every failing element the page recorded (bounded); examples stay the short sample for reports and reviewers.
        ...(view.elements?.[key]?.length ? { elements: view.elements[key] } : {}),
      });
  }
  return out;
}
const clip = (s, n) => {
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const safeCount = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
/** Most actionable first: one line per problem type (views, values, up to 2 element examples), then the context line. The gate shows only the last 6 lines clipped to 360 chars; per-view detail is in ui-check.json. */
export function formatReport(result) {
  const failedSmoke = (result.smokeChecks ?? []).filter(check => check.status === 'failed');
  const inconclusive = (result.smokeChecks ?? []).filter(check => check.status === 'inconclusive');
  const lines = [],
    views = [...result.views, ...(result.sectionViews ?? [])],
    bad = views.filter(v => v.problems.length),
    scope =
      result.target +
      '; ' +
      result.views.length +
      ' view(s) = ' +
      result.routes.length +
      ' route(s) x ' +
      result.viewports.map(v => v.join('x')).join(', ') +
      '; initial render' +
      (result.smokeChecks?.length ? ' plus ' + result.smokeChecks.length + ' sampled click(s)' : '') +
      ((result.interactionChecks ?? []).length
        ? ' plus ' +
          result.interactionChecks.length +
          ' journey(s) from checks/added/' +
          (result.journeyStart
            ? ' (played from ' + result.journeyStart.route + ' at ' + result.journeyStart.viewport.join('x') + ')'
            : '')
        : result.smokeChecks?.length
          ? ''
          : ' only, no clicks');
  const failedJourneys = (result.interactionChecks ?? []).filter(c => !c.passed);
  if (result.loosened.length)
    lines.push('Loosened by ui.thresholds in chalko.config.json: ' + result.loosened.join('; '));
  if (result.error) lines.push('ERROR ' + clip(result.error, 400));
  const findingLine = (view, selector, detail) =>
    'UI finding: ' +
    clip(view.route, 120) +
    '@' +
    view.viewport.join('x') +
    (view.sourceFile ? ' [' + clip(view.sourceFile, 130) + ']' : '') +
    ' ' +
    clip(selector, 128) +
    ' — ' +
    clip(detail, 180);
  const rendered = new Map();
  const otherRendered = new Map();
  for (const view of bad)
    for (const finding of view.renderedFindings ?? []) {
      const identity = [view.route, finding.key, finding.id ?? finding.selector].join('\0');
      const line = findingLine(view, finding.selector, finding.detail);
      if (!rendered.has(finding.key)) rendered.set(finding.key, { identity, line });
      else if (rendered.get(finding.key).identity !== identity && !otherRendered.has(identity))
        otherRendered.set(identity, line);
    }
  lines.push(...[...rendered.values()].map(finding => finding.line));
  for (const check of failedSmoke) lines.push(findingLine(check, check.selector, check.details.join('; ')));
  lines.push(...[...otherRendered.values()].slice(0, 6));
  if (inconclusive.length || result.smokeLimitReached)
    lines.push(
      'Coverage limit: ' +
        inconclusive.length +
        ' sampled click(s) were inconclusive' +
        (result.smokeLimitReached ? '; click budget reached' : '') +
        '. See smokeChecks in ui-check.json.',
    );
  const groups = new Map();
  for (const v of bad)
    for (const p of v.problems) {
      const g = groups.get(p.key) ?? { views: [], ex: new Set(), max: p.max };
      g.views.push(v.route + '@' + v.viewport.join('x') + (p.value !== null ? '=' + p.value : ''));
      for (const e of p.examples) if (g.ex.size < 2) g.ex.add(clip(e, 120));
      groups.set(p.key, g);
    }
  for (const [key, g] of groups)
    if (!rendered.has(key))
      lines.push(
        key === 'load'
          ? 'load failed at ' + g.views.join(', ') + ': ' + [...g.ex].join(' | ')
          : key +
              ' > ' +
              g.max +
              ' (' +
              UI_PROBLEM_HINTS[key] +
              ') at ' +
              g.views.join(', ') +
              (g.ex.size ? ': ' + [...g.ex].join(' | ') : ''),
      );
  const blocked = [...new Set(result.views.flatMap(v => v.externalBlocked ?? []))],
    incomplete = result.views.reduce(
      (n, v) => n + (safeCount(v.media?.incompleteImages) ?? safeCount(v.media?.unloadedImages) ?? 0),
      0,
    );
  const journeyBlocked = [
    ...new Set(
      (result.interactionChecks ?? []).flatMap(c =>
        (c.externalBlocked ?? []).map(
          x => c.id + (c.passed ? ' (passed)' : ' (failed)') + ': ' + x.replace(/^outside-local-preview: /, ''),
        ),
      ),
    ),
  ];
  if (journeyBlocked.length)
    lines.push(
      'Coverage limit: journeys made blocked request(s) (' +
        journeyBlocked.slice(0, 3).join(', ') +
        (journeyBlocked.length > 3 ? ', …' : '') +
        '); list a needed local service in ui.allowedLocalOrigins or ui.services.',
    );
  const journeyWarnings = (result.interactionChecks ?? []).flatMap(c =>
    (c.runtimeWarnings ?? []).map(x => c.id + ': ' + x),
  );
  if (journeyWarnings.length)
    lines.push(
      'Warning: journeys saw runtime messages that did not fail them (' +
        journeyWarnings
          .slice(0, 3)
          .map(x => clip(x, 160))
          .join('; ') +
        (journeyWarnings.length > 3 ? '; …' : '') +
        "); console.error, cross-origin script errors and 4xx API responses are recorded, not failed; list expected codes in the journey's allowStatus.",
    );
  if (blocked.length)
    lines.push(
      'Coverage limit: blocked non-allowed request(s) (' +
        blocked.slice(0, 3).join(', ') +
        (blocked.length > 3 ? ', …' : '') +
        '); dependent auth/API states remain unverified.',
    );
  if (incomplete > 0)
    lines.push(
      'Coverage limit: ' +
        incomplete +
        ' rendered <img> element(s) remained incomplete (still loading or lazy); media rendering is unverified.',
    );
  for (const c of failedJourneys) {
    const at = c.steps.findIndex(x => !x.passed),
      step = c.steps[at],
      rtErr = c.runtimeErrors?.[0];
    lines.push(
      'journey ' +
        c.id +
        ' failed (' +
        clip(c.criterion, 160) +
        ')' +
        (step
          ? ': step ' +
            (at + 1) +
            ' ' +
            step.action +
            (step.reason
              ? ' — ' + clip(step.reason, 200)
              : step.expected !== undefined
                ? ' expected ' + JSON.stringify(step.expected) + ', got ' + clip(JSON.stringify(step.actual), 160)
                : '')
          : rtErr
            ? ': ' + clip(rtErr, 200)
            : c.blockedRequests.length
              ? ': it tried to navigate away or send data outside the local app (' +
                clip(c.blockedRequests[0].replace(/^outside-local-preview: /, ''), 140) +
                ')'
              : ': it stopped early'),
    );
  }
  if (result.error || bad.length || failedJourneys.length || failedSmoke.length)
    lines.push(
      'CHALKO UI check FAILED: ' +
        (result.error
          ? 'target error'
          : [
              bad.length ? groups.size + ' problem type(s) in ' + bad.length + '/' + views.length + ' views' : '',
              failedJourneys.length
                ? failedJourneys.length + '/' + result.interactionChecks.length + ' journey(s) failed'
                : '',
              failedSmoke.length ? failedSmoke.length + ' sampled click(s) failed' : '',
            ]
              .filter(Boolean)
              .join('; ')) +
        ' (' +
        scope +
        '). Details and screenshots: ' +
        EVIDENCE_DIR +
        '/ui-check.json',
    );
  else
    lines.push(
      'CHALKO UI check passed (' +
        scope +
        '). Screenshots: ' +
        EVIDENCE_DIR +
        '/ (inspect them; metrics are not a design review).',
    );
  return lines.join('\n');
}

async function privateEvidenceDir(root) {
  const chalko = join(root, '.chalko');
  for (const d of [chalko, join(root, EVIDENCE_DIR)]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
    const i = await lstat(d);
    if (i.isSymbolicLink() || !i.isDirectory() || !inside(root, await realpath(d)))
      throw Error('Refusing to write UI evidence through a link: ' + d);
  }
  try {
    await writeFile(join(chalko, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  for (const f of await readdir(join(root, EVIDENCE_DIR)))
    if (/^(?:view|section)-.*\.png$|^ui-check\.json$/.test(f)) await rm(join(root, EVIDENCE_DIR, f), { force: true });
  return join(root, EVIDENCE_DIR);
}
const originOf = url => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};
const sameOrigin = (url, origin) => originOf(url) === origin;
// A ws/wss socket shares an allowed origin when its http/https form matches.
const socketOrigin = url => {
  try {
    const u = new URL(url);
    if (u.protocol === 'ws:') u.protocol = 'http:';
    else if (u.protocol === 'wss:') u.protocol = 'https:';
    else return null;
    return u.origin;
  } catch {
    return null;
  }
};
/** True once every eager <img>, and every lazy one inside the viewport (the browser starts those), has finished loading or failed. Lazy
 * images outside the viewport never start and are not awaited (real-app-test-20261126: Expo web renders product images lazy).
 * Runs in the page. Exported for tests. */
export const mediaSettled = () =>
  [...document.images].every(i => {
    if (i.complete || i.loading !== 'lazy') return i.complete;
    const r = i.getBoundingClientRect();
    return !(r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth);
  });
/** Network idle can time out before slow remote images arrive (real-app-test-20261126: 7 of 7 Open Food Facts images were still
 * loading, and the visual review reported the empty product tile as a defect). Wait a bounded time for eager images, let them paint,
 * then capture; images still loading stay an explicit coverage limit. */
export async function settleMedia(page, view, timeoutMs = MEDIA_WAIT, budget = null, now = Date.now) {
  // One check shares a media budget, so a hung image host cannot push a many-view check past its process limit and lose every view.
  const wait = Math.min(timeoutMs, budget ? Math.max(0, budget.remainingMs) : timeoutMs),
    started = now();
  if (wait <= 0) view.notes.push('media wait budget for this check used up; captured without waiting for images');
  else if (
    !(await page.waitForFunction(mediaSettled, null, { timeout: wait, polling: 100 }).then(
      () => true,
      () => false,
    ))
  )
    view.notes.push('images still loading after ' + wait + ' ms; captured anyway');
  if (budget) budget.remainingMs = Math.max(0, budget.remainingMs - (now() - started));
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
}
export async function inspectView(
  browser,
  {
    origin,
    allowedOrigins = new Set([origin]),
    route,
    viewport,
    shot,
    mediaBudget = null,
    sections = [],
    reportTotals = [],
    evidenceDir = null,
    staticDir = null,
    projectRoot = null,
  },
) {
  const context = await browser.newContext({
    viewport: { width: viewport[0], height: viewport[1] },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    acceptDownloads: false,
    locale: 'en-US',
    timezoneId: 'UTC',
  });
  const view = {
    route,
    viewport,
    url: origin + route,
    status: null,
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    externalBlocked: [],
    dialogs: 0,
    notes: [],
    media: null,
    coverageLimits: [],
  };
  const isAllowedOrigin = url => allowedOrigins.has(originOf(url));
  try {
    // External GETs of styles/scripts/fonts/images/media load as in production; external fetch/XHR, navigation and non-GET are blocked
    // unless explicitly listed in ui.allowedLocalOrigins / ui.services (never wildcard localhost or arbitrary external APIs).
    // Same-origin and explicitly allowed local requests proceed; WebSockets are closed outside allowedOrigins.
    await context.routeWebSocket(
      () => true,
      ws => {
        if (allowedOrigins.has(socketOrigin(ws.url()))) return ws.connectToServer();
        if (view.externalBlocked.length < 20) view.externalBlocked.push('WS ' + clip(ws.url(), 120));
        return ws.close({ code: 1008, reason: 'External WebSocket blocked by the CHALKO UI check' });
      },
    );
    await context.route('**/*', r => {
      const q = r.request();
      if (
        isAllowedOrigin(q.url()) ||
        (q.method() === 'GET' &&
          ['stylesheet', 'script', 'font', 'image', 'media'].includes(q.resourceType()) &&
          !q.isNavigationRequest())
      )
        return r.continue();
      if (view.externalBlocked.length < 20) view.externalBlocked.push(q.method() + ' ' + clip(q.url(), 120));
      return r.abort('blockedbyclient');
    });
    const page = await context.newPage();
    page.on('pageerror', e => view.pageErrors.length < 20 && view.pageErrors.push(clip(e.message, 300)));
    page.on('console', m => {
      if (m.type() !== 'error' || /^Failed to load resource/.test(m.text())) return;
      const at = m.location()?.url;
      view.consoleErrors.length < 20 &&
        view.consoleErrors.push(clip(m.text(), 260) + (at ? ' (' + clip(at.replace(origin, ''), 80) + ')' : ''));
    });
    page.on('response', r => {
      if (r.status() >= 400 && isAllowedOrigin(r.url()) && view.failedRequests.length < 20)
        view.failedRequests.push(
          r.status() +
            ' ' +
            r.request().method() +
            ' ' +
            clip(sameOrigin(r.url(), origin) ? r.url().slice(origin.length) : r.url(), 120),
        );
    });
    page.on('requestfailed', q => {
      const why = q.failure()?.errorText ?? '';
      if (isAllowedOrigin(q.url()) && !/ERR_ABORTED/.test(why) && view.failedRequests.length < 20)
        view.failedRequests.push(
          why +
            ' ' +
            q.method() +
            ' ' +
            clip(sameOrigin(q.url(), origin) ? q.url().slice(origin.length) : q.url(), 120),
        );
    });
    page.on('dialog', d => {
      view.dialogs++;
      d.dismiss().catch(() => {});
    });
    page.on('popup', p => p.close().catch(() => {}));
    const response = await page.goto(view.url, { waitUntil: 'load', timeout: NAV_TIMEOUT });
    view.status = response?.status() ?? null;
    if (staticDir && response?.ok() && sameOrigin(response.url(), origin)) {
      const url = new URL(response.url());
      const entry = await resolveStaticFile(staticDir, url.pathname);
      if (entry?.file && entry.type.startsWith('text/html')) {
        view.sourceFile = relative(projectRoot, entry.file).replaceAll('\\', '/');
        view.loadedPath = url.pathname + url.search;
      }
    }
    await page
      .waitForLoadState('networkidle', { timeout: IDLE_TIMEOUT })
      .catch(() => view.notes.push('network not idle after ' + IDLE_TIMEOUT + ' ms; measured anyway'));
    await page.evaluate(() =>
      Promise.race([document.fonts?.ready, new Promise(r => setTimeout(r, 3000))]).then(
        () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
      ),
    );
    if (!sameOrigin(page.url(), origin)) view.notes.push('ended on another origin: ' + clip(page.url(), 120));
    // Client-rendered apps (Expo web, React) can still be mounting after network idle; wait a bounded time for content, then judge once.
    const visibleContent = () =>
      !!document.body &&
      (!!document.body.innerText.trim() ||
        !!document.querySelector('img,svg,canvas,video,iframe,input,button,select,textarea,object,embed'));
    if (
      !(await page.waitForFunction(visibleContent, null, { timeout: BLANK_WAIT, polling: 100 }).then(
        () => true,
        () => false,
      ))
    )
      view.notes.push('no visible content after ' + BLANK_WAIT + ' ms');
    view.blank = !(await page.evaluate(visibleContent));
    await settleMedia(page, view, MEDIA_WAIT, mediaBudget);
    view.coverageLimits.push(
      staticDir
        ? 'Capture metrics measure the initial render. Automatic clicks sample local controls only; form submissions and network-backed flows require declared journeys.'
        : 'Automatic clicks are skipped for configured and framework servers. Declare journeys for interactive coverage.',
    );
    if (view.externalBlocked.length)
      view.coverageLimits.push(
        'Blocked non-allowed origin request(s): ' +
          view.externalBlocked.slice(0, 3).join(', ') +
          (view.externalBlocked.length > 3 ? ' (+' + (view.externalBlocked.length - 3) + ' more)' : '') +
          '; dependent auth/API states remain unverified.',
      );
    // The visual reviewer accepts images up to 8192 px a side and 16.7 megapixels (vision-input.mjs). A 14-slide deck stacked at 390 px
    // was 13,475 px tall, so every visual review of it was refused and the review never ran (native A/B 2026-12-05). Longer pages are
    // captured down to that limit; the metrics still measure the whole page and the clip is named as a coverage limit.
    const pageHeight = await page.evaluate(() =>
        Math.ceil(Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)),
      ),
      maxHeight = Math.min(8192, Math.floor(16777216 / viewport[0]));
    const clipped = Number.isFinite(pageHeight) && pageHeight > maxHeight;
    if (clipped)
      view.coverageLimits.push(
        'Screenshot shows the first ' +
          maxHeight +
          ' px of a ' +
          pageHeight +
          ' px page (image size limit of the visual review); content below is measured but not seen by the visual reviewer.',
      );
    const screenshot = await page.screenshot({
      path: shot,
      fullPage: true,
      ...(clipped ? { clip: { x: 0, y: 0, width: viewport[0], height: maxHeight } } : {}),
      animations: 'disabled',
      caret: 'hide',
      timeout: 15000,
    });
    view.screenshot = shot;
    view.screenshotHash = hash(screenshot);
    const m = await measureCaptureMetricsWithExamples(page);
    view.metrics = m.metrics;
    view.coverage = Object.fromEntries(Object.entries(m.metricInfo).map(([k, i]) => [k, i.coverage]));
    view.examples = m.examples;
    view.elements = m.elements;
    view.texts = m.texts;
    view.media = m.media ?? null;
    if (m.structure) view.structure = m.structure;
    if (view.loadedPath) view.smokeControls = await discoverSmokeControls(page);
    view.renderedFindings = await inspectRenderedFindings(page, viewport[0] < MOBILE_MAX_WIDTH, !!staticDir);
    if (reportTotals.length) {
      view.reportTotals = await inspectReportTotals(page, reportTotals, view.url);
      for (const total of view.reportTotals)
        if (!total.passed)
          view.renderedFindings.push({
            key: 'report.total',
            id: total.id,
            selector: total.selector,
            detail: total.detail,
          });
    }
    if ((view.media?.incompleteImages ?? 0) > 0)
      view.coverageLimits.push(
        'Incomplete media load: ' +
          view.media.incompleteImages +
          ' of ' +
          view.media.totalImages +
          ' rendered <img> element(s) did not finish loading (still loading or lazy).',
      );
    const matchedSections = (sections ?? []).filter(
      s =>
        (!s.route || s.route === route) &&
        (!s.viewport || (s.viewport[0] === viewport[0] && s.viewport[1] === viewport[1])),
    );
    if (matchedSections.length && evidenceDir) {
      view.sectionCaptures = [];
      for (const sec of matchedSections) {
        const secId = sectionViewId(route, viewport, sec.id);
        const matching = page.locator(sec.selector);
        const locator = matching.first();
        try {
          if (sec.fit && (await matching.count()) > 1) throw Error('slide fit requires exactly one matching frame');
          const count = await locator.count();
          const visible = count > 0 && (await locator.isVisible());
          if (!visible) {
            view.notes.push('section ' + sec.id + ' (' + sec.selector + ') not visible');
            view.sectionCaptures.push({
              id: secId,
              route,
              viewport,
              sectionId: sec.id,
              selector: sec.selector,
              screenshot: null,
              screenshotHash: null,
              problems: [
                {
                  key: 'load',
                  value: null,
                  max: 0,
                  examples: ['ui.sections[' + sec.id + '] not found or not visible: ' + sec.selector],
                },
              ],
            });
            continue;
          }
          await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
          const secShot = join(evidenceDir, 'section-' + secId + '.png');
          const secBytes = await locator.screenshot({
            path: secShot,
            animations: sec.fit ? 'allow' : 'disabled',
            caret: 'hide',
            timeout: 10000,
          });
          const renderedFindings = sec.fit ? await inspectSlideText(page, sec, view.url) : [];
          view.sectionCaptures.push({
            id: secId,
            route,
            viewport,
            sectionId: sec.id,
            selector: sec.selector,
            screenshot: secShot,
            screenshotHash: hash(secBytes),
            ...(sec.fit ? { sourceFile: view.sourceFile, renderedFindings } : {}),
            problems: renderedProblems(renderedFindings),
          });
        } catch (secErr) {
          view.sectionCaptures.push({
            id: secId,
            route,
            viewport,
            sectionId: sec.id,
            selector: sec.selector,
            screenshot: null,
            screenshotHash: null,
            problems: [
              {
                key: 'load',
                value: null,
                max: 0,
                examples: ['ui.sections[' + sec.id + ']: ' + clip(secErr.message, 200)],
              },
            ],
          });
        }
      }
    }
  } catch (error) {
    view.error = clip(error.message, 300);
  } finally {
    await context.close().catch(() => {});
  }
  return view;
}
/** Null when the CHALKO checkout can drive Chrome through Playwright, otherwise the reason. */
// Same install locations Playwright 1.64 searches for its 'chrome' channel; other channels are left to Playwright.
const CHROME_SUFFIX = {
  linux: '/opt/google/chrome/chrome',
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: '\\Google\\Chrome\\Application\\chrome.exe',
};
export function chromeExecutable({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const suffix = CHROME_SUFFIX[platform];
  if (!suffix) return null;
  const prefixes =
    platform === 'win32'
      ? [
          env.LOCALAPPDATA,
          env.PROGRAMFILES,
          env['PROGRAMFILES(X86)'],
          env.HOMEDRIVE && env.HOMEDRIVE + '\\Program Files',
          env.HOMEDRIVE && env.HOMEDRIVE + '\\Program Files (x86)',
        ].filter(Boolean)
      : [''];
  return (
    prefixes.map(p => (platform === 'win32' ? p.replace(/[\\/]+$/, '') + suffix : suffix)).find(p => exists(p)) ?? null
  );
}
export function browserUnavailable({
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  load = loadChromium,
} = {}) {
  try {
    load({ env });
  } catch (error) {
    return error?.code === PLAYWRIGHT_MISSING
      ? error.message
      : 'Playwright is not installed in the CHALKO checkout (run npm ci there)';
  }
  const channel = env.CHALKO_BROWSER_CHANNEL || 'chrome';
  if (channel === 'chrome' && !chromeExecutable({ env, platform, exists }))
    return 'Google Chrome is not installed where Playwright looks for it; install Chrome or set CHALKO_BROWSER_CHANNEL to another installed Playwright channel';
  return null;
}

/** Runs the check for a project root. Never edits project files; writes only .chalko/ui/. */
export async function runUiCheck(rootDir, { config, launch } = {}) {
  const root = await realpath(resolve(rootDir));
  if (config === undefined) {
    const policy = await readPolicyFile(root);
    const raw = policy ? JSON.parse(policy.text) : {};
    config = parseUiConfig(raw.ui);
  }
  const ui = config || {},
    th = ui.thresholds ?? thresholdsFrom(),
    viewports = ui.viewports ?? DEFAULT_VIEWPORTS.map(v => [...v]),
    target = await discoverUiTarget(root, config);
  const result = {
    schema: 1,
    check: UI_CHECK_ID,
    startedAt: new Date().toISOString(),
    target: target.kind,
    routes: target.routes ?? [],
    viewports,
    thresholds: th.effective,
    loosened: th.loosened,
    views: [],
    interactionChecks: [],
    error: null,
  };
  if (target.kind === 'none') {
    result.error = 'No UI target: ' + target.reason;
    return finish(result, null);
  }
  const evidence = await privateEvidenceDir(root);
  let server,
    browser,
    manifest = null,
    plan = { routes: target.routes, affected: [], visualViews: null };
  const extraServices = [];
  // Screens the current session's changes reach are rendered too; the inventory also binds the capture packet to its revision.
  try {
    const { inspectRepository } = await import('../../src/project/repository.mjs');
    manifest = await inspectRepository(root);
  } catch (error) {
    result.captureError = clip('Inventory unavailable: ' + error.message, 300);
  }
  if (manifest && target.kind !== 'static') {
    try {
      const { uiPlan } = await import('./ui-routes.mjs'),
        { MAX_VISUAL_VIEWS } = await import('./vision-input.mjs');
      plan = await uiPlan(root, {
        routes: target.routes,
        viewports,
        manifest,
        maxViews: MAX_VISUAL_VIEWS,
        viewId: uiViewId,
      });
    } catch (error) {
      result.routePlanError = clip(error.message, 300);
    }
  }
  result.routes = plan.routes;
  result.affectedRoutes = plan.affected;
  try {
    validateReportTargets(ui.reportTotals ?? [], target.routes, manifest?.fileHashes);
    validateSlideTargets(ui.sections, target.routes, viewports);
    const reportTotals = await prepareReportTotals(
      root,
      ui.reportTotals ?? [],
      manifest?.fileHashes,
      resolveStaticFile,
    );
    for (const svc of ui.services ?? []) extraServices.push(await startConfiguredServer(root, svc));
    const live = target.autoPort ? await withFreePort(target) : target;
    server = target.kind === 'static' ? await startStaticServer(target.dir) : await startConfiguredServer(root, live);
    const allowedOrigins = new Set([server.origin, ...(ui.allowedLocalOrigins ?? [])]);
    result.target =
      target.kind === 'static'
        ? 'static ' + (relative(root, target.dir).replaceAll('\\', '/') || '.') + ' via ' + server.origin
        : 'server ' +
          server.origin +
          (target.framework
            ? ' (' + target.framework + ' dev server, zero-config)'
            : target.start
              ? ' (ui.start)'
              : '');
    if (ui.allowedLocalOrigins?.length) result.allowedLocalOrigins = [...ui.allowedLocalOrigins];
    browser = await (
      launch ??
      (() => loadChromium().launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' }))
    )();
    result.browser = browser.version();
    const mediaBudget = { remainingMs: MEDIA_CHECK_BUDGET };
    const sectionViews = [];
    for (const route of plan.routes)
      for (const vp of viewports) {
        const shot = join(evidence, 'view-' + uiViewId(route, vp) + '.png');
        const view = await inspectView(browser, {
          origin: server.origin,
          allowedOrigins,
          route,
          viewport: vp,
          shot,
          mediaBudget,
          sections: ui.sections ?? [],
          reportTotals: reportTotals.filter(total => total.route === route),
          evidenceDir: evidence,
          staticDir: target.kind === 'static' ? target.dir : null,
          projectRoot: root,
        });
        view.id = uiViewId(route, vp);
        if (view.screenshot) view.screenshot = relative(root, view.screenshot).replaceAll('\\', '/');
        if (Array.isArray(view.sectionCaptures)) {
          for (const sv of view.sectionCaptures) {
            if (sv.screenshot) sv.screenshot = relative(root, sv.screenshot).replaceAll('\\', '/');
            sectionViews.push(sv);
          }
          delete view.sectionCaptures;
        }
        view.problems = evaluateView(view, th.effective);
        if (!view.error) view.problems.push(...renderedProblems(view.renderedFindings));
        result.views.push(view);
      }
    if (sectionViews.length) result.sectionViews = sectionViews;
    if (target.kind === 'static') {
      const smoke = await runAutomaticSmoke(browser, server.origin, result.views);
      result.smokeChecks = smoke.checks;
      result.smokeLimitReached = smoke.limitReached;
      for (const view of result.views) {
        delete view.smokeControls;
        delete view.loadedPath;
      }
    }
    await runJourneys(
      browser,
      root,
      { origin: server.origin, allowedOrigins, routes: plan.routes ?? ['/'], viewports, revision: manifest?.revision },
      result,
    );
  } catch (error) {
    result.error = error.message;
  } finally {
    await browser?.close().catch(() => {});
    await server?.close?.().catch(() => {});
    for (const svc of extraServices.reverse()) await svc?.close?.().catch(() => {});
  }
  result.blockedRequests = [...new Set(result.views.flatMap(v => v.externalBlocked ?? []))];
  result.incompleteImages = result.views.reduce(
    (n, v) => n + (safeCount(v.media?.incompleteImages) ?? safeCount(v.media?.unloadedImages) ?? 0),
    0,
  );
  result.brokenImages = result.views.reduce((n, v) => n + (safeCount(v.media?.brokenImages) ?? 0), 0);
  result.unloadedImages = result.incompleteImages;
  result.coverageLimits = [...new Set(result.views.flatMap(v => v.coverageLimits ?? []))];
  if (result.smokeChecks?.some(check => check.status === 'inconclusive') || result.smokeLimitReached)
    result.coverageLimits.push(
      'Some automatic clicks could not be evaluated. See smokeChecks in .chalko/ui/ui-check.json.',
    );
  try {
    if (manifest) {
      const baseIds = result.views.filter(v => !v.journeyId && v.id).map(v => v.id);
      const journeyIds = result.views.filter(v => v.journeyId && v.id).map(v => v.id);
      const sectionIds = (result.sectionViews ?? []).filter(v => v.screenshot && v.id).map(v => v.id);
      const packetViews = [...new Set([...(plan.visualViews ?? baseIds), ...journeyIds, ...sectionIds])].slice(
        0,
        MAX_VISUAL_VIEWS,
      );
      result.capturePacketHash = await writeCapturePacket(root, result, manifest.revision, packetViews);
    }
  } catch (error) {
    result.captureError = clip(error.message, 300);
  }
  return finish(result, evidence);
}
/** Plays every checks/added/*.journey.json in the running app, each in a fresh browser context from the first rendered route at the first
 * viewport (real-app-test-20261126: a repair marked an input defect fixed while typing in the running app still failed, because the check
 * only rendered routes). Requests follow the views' policy; a total budget keeps the check inside its process limit. */
export const JOURNEY_BUDGET = JOURNEYS_TOTAL_WALL_MS;
export async function runJourneys(
  browser,
  root,
  { origin, allowedOrigins, routes, viewports, route, viewport, revision },
  result,
  now = () => performance.now(),
) {
  const routeList = routes ?? [route ?? '/'],
    vpList = viewports ?? (viewport ? [viewport] : []);
  const defaultRoute = route ?? routeList[0] ?? '/',
    defaultViewport = viewport ?? vpList[0];
  const plans = await readProductJourneys(root),
    deadline = now() + JOURNEY_BUDGET;
  if (plans.length)
    result.journeyStart = { route: defaultRoute, viewport: defaultViewport ? [...defaultViewport] : null };
  const allowRequest = q =>
    allowedOrigins.has(originOf(q.url())) ||
    (q.method() === 'GET' &&
      ['stylesheet', 'script', 'font', 'image', 'media'].includes(q.resourceType()) &&
      !q.isNavigationRequest());
  for (const plan of plans) {
    const jRoute = plan.route ?? defaultRoute,
      jViewport = plan.viewport ?? defaultViewport;
    if (plan.route !== undefined && !routeList.includes(plan.route)) {
      result.interactionChecks.push({
        schema: 1,
        id: plan.id,
        criterion: plan.criterion,
        scenarioHash: plan.scenarioHash,
        sourceRevision: revision,
        passed: false,
        steps: [
          {
            action: plan.steps[0].action,
            ...(plan.steps[0].target ? { target: plan.steps[0].target } : {}),
            passed: false,
            reason:
              'invalid_journey_route: ' + plan.route + ' is not in planned UI routes ' + JSON.stringify(routeList),
          },
        ],
        blockedRequests: [],
        elapsedMs: 0,
        scope: 'Not run: journey route is not in the configured/planned UI routes.',
      });
      continue;
    }
    if (plan.viewport !== undefined && !vpList.some(v => v[0] === plan.viewport[0] && v[1] === plan.viewport[1])) {
      result.interactionChecks.push({
        schema: 1,
        id: plan.id,
        criterion: plan.criterion,
        scenarioHash: plan.scenarioHash,
        sourceRevision: revision,
        passed: false,
        steps: [
          {
            action: plan.steps[0].action,
            ...(plan.steps[0].target ? { target: plan.steps[0].target } : {}),
            passed: false,
            reason:
              'invalid_journey_viewport: ' +
              plan.viewport.join('x') +
              ' is not in configured UI viewports ' +
              JSON.stringify(vpList.map(v => v.join('x'))),
          },
        ],
        blockedRequests: [],
        elapsedMs: 0,
        scope: 'Not run: journey viewport is not in the configured UI viewports.',
      });
      continue;
    }
    if (now() >= deadline) {
      // Not run: recorded as a failed journey whose first planned step did not run, so the evidence still covers every declared plan.
      result.interactionChecks.push({
        schema: 1,
        id: plan.id,
        criterion: plan.criterion,
        scenarioHash: plan.scenarioHash,
        sourceRevision: revision,
        passed: false,
        steps: [
          {
            action: plan.steps[0].action,
            ...(plan.steps[0].target ? { target: plan.steps[0].target } : {}),
            passed: false,
            reason: 'journey_total_budget: ' + JOURNEY_BUDGET + ' ms for all journeys used up',
          },
        ],
        blockedRequests: [],
        elapsedMs: 0,
        scope: 'Not run: the total journey budget was used up.',
      });
      continue;
    }
    const context = await browser.newContext({
      viewport: { width: jViewport[0], height: jViewport[1] },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      acceptDownloads: false,
      locale: 'en-US',
      timezoneId: 'UTC',
    });
    try {
      await context.routeWebSocket(
        () => true,
        ws =>
          allowedOrigins.has(socketOrigin(ws.url()))
            ? ws.connectToServer()
            : ws.close({ code: 1008, reason: 'External WebSocket blocked by the CHALKO UI check' }),
      );
      const page = await context.newPage();
      const onCapture = async (viewId, targetPage) => {
        if (result.views.length >= MAX_VISUAL_VIEWS || result.views.some(v => v.id === viewId)) return false;
        const shotDir = join(root, EVIDENCE_DIR);
        await mkdir(shotDir, { recursive: true, mode: 0o700 });
        const rel = EVIDENCE_DIR + '/view-' + viewId + '.png';
        const bytes = await targetPage.screenshot({ path: join(root, rel), fullPage: false });
        result.views.push({
          id: viewId,
          route: jRoute,
          viewport: [...jViewport],
          screenshot: rel,
          screenshotHash: hash(bytes),
          problems: [],
          journeyId: plan.id,
        });
        return true;
      };
      result.interactionChecks.push(
        await runProductJourney(page, origin + jRoute, plan, {
          sourceRevision: revision,
          allowRequest,
          navTimeoutMs: NAV_TIMEOUT,
          settleMs: IDLE_TIMEOUT,
          blockedFails: false,
          firstPartyOrigins: [...allowedOrigins],
          sharedDeadline: deadline,
          now,
          onCapture,
        }),
      );
    } finally {
      await context.close().catch(() => {});
    }
  }
}
/** Copies the screenshots and measurements into the capture packet the visual review reads (UI_CAPTURE_PACKET). The packet names
 * the source revision it was taken at, so the review never judges screenshots of other source. Writes only under .chalko/captures/. */
async function writeCapturePacket(root, result, revision, visualViews) {
  // The packet holds exactly the visual review's views, in its order; the check itself may have rendered more.
  const allViews = [...result.views, ...(result.sectionViews ?? [])];
  const byId = new Map(allViews.filter(v => v.screenshot && v.id).map(v => [v.id, v]));
  const shots = visualViews ? visualViews.map(id => byId.get(id)).filter(Boolean) : [...byId.values()];
  if (!shots.length || result.error || (visualViews && shots.length !== visualViews.length)) return;
  const dir = join(root, '.chalko', 'captures');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory() || !inside(root, await realpath(dir)))
    throw Error('Refusing to write the capture packet through a link');
  for (const f of await readdir(dir))
    if (/^chalko-ui(?:-.+\.png|\.json)$/.test(f)) await rm(join(dir, f), { force: true });
  const views = [];
  for (const v of shots) {
    const bytes = await readFile(join(root, v.screenshot)),
      path = '.chalko/captures/chalko-ui-' + v.id + '.png';
    if (hash(bytes) !== v.screenshotHash) throw Error('Rendered screenshot changed before publishing the capture');
    await writeFile(join(root, path), bytes, { mode: 0o600 });
    // Metric descriptions (metricInfo) stay in ui-check.json: they are descriptive only and would crowd the packet bound (visual-phase.mjs MAX_CAPTURE_PACKET_BYTES).
    // Per-text contrast samples (at most 52 short entries per view) let the gate check a model's contrast claim against the measurement.
    // Keep only bounded per-view media counts in the capture packet; full URL lists remain in ui-check.json so packet bytes stay bounded across 16 views.
    const compactMedia = v.media
      ? {
          totalImages: safeCount(v.media.totalImages) ?? 0,
          loadedImages: safeCount(v.media.loadedImages) ?? 0,
          brokenImages: safeCount(v.media.brokenImages) ?? 0,
          brokenLayoutImages: safeCount(v.media.brokenLayoutImages) ?? 0,
          incompleteImages: safeCount(v.media.incompleteImages) ?? safeCount(v.media.unloadedImages) ?? 0,
        }
      : null;
    views.push({
      id: v.id,
      path,
      sha256: v.screenshotHash,
      ...(v.metrics ? { metrics: v.metrics } : {}),
      ...(v.structure ? { structure: v.structure } : {}),
      ...(v.texts?.length ? { texts: v.texts } : {}),
      ...(compactMedia ? { media: compactMedia } : {}),
      ...(v.externalBlocked?.length ? { blockedRequests: v.externalBlocked } : {}),
      ...(v.coverageLimits?.length ? { coverageLimits: v.coverageLimits } : {}),
    });
  }
  // checkPassed:false marks a completed render whose measured views failed a threshold (overflow, overlap, contrast…). The check exits 1,
  // but these screenshots are exactly what visual diagnosis and repair need (visual-phase.mjs readVisualCapture).
  // A failed journey fails the check too: the visual phase reads checkPassed:false as a completed render with a quality failure.
  const checkPassed =
    allViews.every(v => !v.problems?.length) &&
    (result.interactionChecks ?? []).every(c => c.passed) &&
    (result.smokeChecks ?? []).every(c => c.status !== 'failed');
  const packet = JSON.stringify({
    schema: 1,
    producer: UI_CHECK_ID,
    revision,
    capturedAt: new Date().toISOString(),
    checkPassed,
    views,
    ...(result.interactionChecks?.length ? { interactionChecks: result.interactionChecks } : {}),
    ...(result.blockedRequests?.length ? { blockedRequests: result.blockedRequests } : {}),
    ...(safeCount(result.incompleteImages) !== null ? { incompleteImages: result.incompleteImages } : {}),
    ...(safeCount(result.brokenImages) !== null ? { brokenImages: result.brokenImages } : {}),
    ...(safeCount(result.unloadedImages) !== null ? { unloadedImages: result.unloadedImages } : {}),
    ...(result.coverageLimits?.length ? { coverageLimits: result.coverageLimits } : {}),
  });
  await writeFile(join(root, UI_CAPTURE_PACKET), packet, { mode: 0o600 });
  return hash(packet);
}
async function finish(result, evidence) {
  result.finishedAt = new Date().toISOString();
  result.passed =
    !result.error &&
    result.views.every(v => !v.problems?.length) &&
    (result.sectionViews ?? []).every(v => !v.problems?.length) &&
    (result.interactionChecks ?? []).every(c => c.passed) &&
    (result.smokeChecks ?? []).every(c => c.status !== 'failed');
  result.text = formatReport(result);
  if (evidence)
    await writeFile(join(evidence, 'ui-check.json'), JSON.stringify({ ...result, text: undefined }, null, 1), {
      mode: 0o600,
    });
  return result;
}

/** Built-in check entry for the manifest, or null. A configured runtime-ui or chalko:ui check always wins; ui:false is an explicit opt-out in the protected config.
 * It plays checks/added/*.journey.json in the running app, so it is their consuming check (journeys: true). */
export async function builtInUiCheck(manifest, policy) {
  const config = parseUiConfig(policy?.ui);
  const reports = config?.reportTotals ?? [];
  if ((manifest.checks ?? []).some(c => c.id === 'runtime-ui' || c.id === UI_CHECK_ID)) {
    if (reports.length) fail('reportTotals requires the built-in chalko:ui check');
    if (config?.sections?.some(section => section.fit)) fail('sections fit requires the built-in chalko:ui check');
    return null;
  }
  const target = await discoverUiTarget(manifest.root, config);
  validateReportTargets(reports, target.routes, manifest.fileHashes);
  validateSlideTargets(config?.sections, target.routes, config?.viewports ?? DEFAULT_VIEWPORTS);
  if (target.kind === 'none') return null;
  const blocked = browserUnavailable();
  // The check always runs from the project root, so "." names it. An absolute root with spaces or non-ASCII letters (for example `Sağlık App`)
  // failed the safe-argument rule and could never be pre-approved for the agent to re-run.
  return {
    id: UI_CHECK_ID,
    command: ['node', UI_CHECK_SCRIPT.replaceAll('\\', '/'), '--root', '.'],
    cwd: manifest.root,
    required: true,
    builtIn: true,
    journeys: true,
    ...(reports.length ? { protectedInputs: [...new Set(reports.map(total => total.source))] } : {}),
    ...(blocked ? { blockedReason: blocked } : {}),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2),
    at = args.indexOf('--root'),
    root = at >= 0 ? args[at + 1] : process.cwd();
  const stop = () => stopAllProcesses({ final: true }).finally(() => process.exit(130));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const result = await runUiCheck(root);
    console.log(
      args.includes('--json')
        ? JSON.stringify({ ...result, text: undefined })
        : result.text + (result.capturePacketHash ? '\nCHALKO_CAPTURE_SHA256 ' + result.capturePacketHash : ''),
    );
    process.exitCode = result.passed ? 0 : 1;
  } catch (error) {
    console.log('CHALKO UI check could not run: ' + clip(error.message, 400));
    process.exitCode = 2;
  }
}
