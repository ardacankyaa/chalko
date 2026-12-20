// What the UI check renders and how it is served: a server the config names (started by ui.start when given), the project's own
// Next or Vite dev server, or a folder of static files served read-only on 127.0.0.1.
import http from 'node:http';
import net from 'node:net';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkEnvironment, startService } from '../../platform/process.mjs';
import { START_TIMEOUT_MS } from './config.mjs';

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
const BUILD_SOURCES = new Set(['.ts', '.tsx', '.jsx', '.vue', '.svelte', '.scss', '.sass', '.less', '.coffee']);
const SENSITIVE = /secret|credential|private[-_]?key|service[-_]?account|^id_(?:rsa|dsa|ecdsa|ed25519)/i;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Without an index.html, at most this many root-level pages are rendered; more need ui.routes. */
export const MAX_ROOT_PAGES = 4;

const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
};

/** Local script and style references that need a build step: such a page cannot be served as it is. */
export function buildTimeReferences(html) {
  return [...String(html).matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*["']?([^"'\s>]+)/gi)]
    .map(match => match[1])
    .filter(url => !/^(?:[a-z]+:)?\/\//i.test(url) && !/^(?:data|blob|mailto):/i.test(url))
    .filter(url => BUILD_SOURCES.has(extname(url.split(/[?#]/)[0]).toLowerCase()));
}

// Dev servers for frameworks whose pages need a build: the project's own installed binary, run with node on a free port.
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
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  const dependencies = { ...(manifest?.dependencies ?? {}), ...(manifest?.devDependencies ?? {}) };
  for (const framework of FRAMEWORKS) {
    if (typeof dependencies[framework.name] !== 'string') continue;
    const bin = join(root, framework.bin);
    try {
      const real = await realpath(bin);
      if (!inside(root, real) || !(await stat(real)).isFile()) throw Error();
    } catch {
      return {
        name: framework.name,
        missing:
          'package.json lists ' +
          framework.name +
          ' but ' +
          framework.bin +
          ' is not installed; run the project install first',
      };
    }
    return { name: framework.name, start: ['node', bin, ...framework.args('{port}')], timeout: framework.timeout };
  }
  return null;
}

async function readPage(dir, name) {
  try {
    const info = await lstat(join(dir, name));
    return info.isFile() && info.size <= MAX_FILE_BYTES ? await readFile(join(dir, name), 'utf8') : null;
  } catch {
    return null;
  }
}

function staticTarget(dir, pages, routes) {
  for (const { name, html } of pages) {
    const build = buildTimeReferences(html);
    if (build.length)
      return {
        kind: 'none',
        unavailable: true,
        reason: name + ' loads build-time sources (' + build.slice(0, 3).join(', ') + '); set ui.url and ui.start',
      };
  }
  return { kind: 'static', dir, routes };
}

/**
 * The render target: { kind: 'server', ... }, { kind: 'static', dir, routes } or { kind: 'none', reason }. Reads files only.
 * Without config, a root index.html (or up to MAX_ROOT_PAGES root-level pages) or a Next or Vite dependency is the target.
 * A none target with unavailable set is a UI Chalko found and cannot render as things stand, such as a Vite app whose
 * dependencies are not installed; without it there is no UI, or ui is false.
 */
export async function discoverUiTarget(root, config) {
  if (config === false) return { kind: 'none', reason: 'ui is false in chalko.config.json' };
  const ui = config ?? {};
  if (ui.url) {
    const url = new URL(ui.url);
    return {
      kind: 'server',
      origin: url.origin,
      start: ui.start ?? null,
      readyPath: ui.readyPath ?? url.pathname,
      routes: ui.routes ?? [url.pathname + url.search],
      startTimeoutMs: ui.startTimeoutMs ?? START_TIMEOUT_MS,
    };
  }
  if (!ui.static) {
    const framework = await detectFramework(root);
    if (framework?.missing) return { kind: 'none', unavailable: true, reason: framework.missing };
    if (framework)
      return {
        kind: 'server',
        framework: framework.name,
        freePort: true,
        start: framework.start,
        readyPath: '/',
        routes: ui.routes ?? ['/'],
        startTimeoutMs: framework.timeout,
      };
  }
  const dir = resolve(root, ui.static ?? '.');
  if (!inside(root, dir)) return { kind: 'none', unavailable: true, reason: 'ui.static is outside the project' };
  const index = await readPage(dir, 'index.html');
  if (index !== null) return staticTarget(dir, [{ name: 'index.html', html: index }], ui.routes ?? ['/']);
  // Configured routes name the pages, so a missing index.html does not matter; a missing page fails the check itself.
  if (ui.routes) return { kind: 'static', dir, routes: ui.routes };
  if (ui.static) return { kind: 'none', unavailable: true, reason: 'ui.static has no index.html; set ui.routes' };
  const pages = (await readdir(dir, { withFileTypes: true }))
    .filter(
      entry =>
        entry.isFile() && /\.html?$/i.test(entry.name) && !entry.name.startsWith('.') && !SENSITIVE.test(entry.name),
    )
    .map(entry => entry.name)
    .sort();
  if (!pages.length) return { kind: 'none', reason: 'no index.html and no ui config' };
  if (pages.length > MAX_ROOT_PAGES)
    return {
      kind: 'none',
      unavailable: true,
      reason:
        pages.length + ' root HTML files and no index.html (' + pages.slice(0, 3).join(', ') + ', …); set ui.routes',
    };
  const found = [];
  for (const name of pages) {
    const html = await readPage(dir, name);
    if (html !== null) found.push({ name, html });
  }
  return staticTarget(
    dir,
    found,
    found.map(page => '/' + encodeURIComponent(page.name)),
  );
}

/**
 * Maps a request path to a file under root, or null. Refuses dot segments (.git, .env, .chalko), traversal, backslashes,
 * sensitive names, links anywhere on the path, hard links, unknown types and files over 8 MiB.
 */
export async function resolveStaticFile(rootDir, urlPath) {
  const root = await realpath(rootDir);
  let path;
  try {
    path = decodeURIComponent(String(urlPath).split(/[?#]/)[0]);
  } catch {
    return null;
  }
  if (!path.startsWith('/') || /[\0\\]/.test(path)) return null;
  const parts = path.split('/').slice(1);
  if (parts.at(-1) === '') parts[parts.length - 1] = 'index.html';
  if (parts.some(part => !part || part.startsWith('.') || part.includes(':') || SENSITIVE.test(part))) return null;
  const file = join(root, ...parts);
  if (!inside(root, file)) return null;
  try {
    let info = await stat(file);
    if (info.isDirectory()) return (await realpath(file)) === file ? { redirect: path.replace(/\/?$/, '/') } : null;
    const type = MIME[extname(file).toLowerCase()];
    if (!type) return null;
    info = await lstat(file);
    // A link anywhere on the path changes the real path.
    if (!info.isFile() || info.nlink !== 1 || (await realpath(file)) !== file) return null;
    if (info.size > MAX_FILE_BYTES) return { tooLarge: true };
    return { file, type, size: info.size };
  } catch {
    return null;
  }
}

/** The port a listening TCP server is bound to. */
const portOf = server => /** @type {import('node:net').AddressInfo} */ (server.address()).port;

/** A read-only server for a folder on 127.0.0.1: GET and HEAD only, and the Host header must match, against DNS rebinding. */
export async function startStaticServer(dir) {
  const root = await realpath(dir);
  const server = http.createServer(async (request, response) => {
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (request.headers.host !== '127.0.0.1:' + portOf(server)) return response.writeHead(421, headers).end();
    if (!['GET', 'HEAD'].includes(request.method))
      return response.writeHead(405, { ...headers, Allow: 'GET, HEAD' }).end();
    const pathname = String(request.url).split(/[?#]/)[0];
    const hit = await resolveStaticFile(root, pathname);
    // Chrome's own favicon probe is not a page defect.
    if (!hit) return response.writeHead(pathname === '/favicon.ico' ? 204 : 404, headers).end();
    if (hit.redirect) return response.writeHead(301, { ...headers, Location: hit.redirect }).end();
    if (hit.tooLarge) return response.writeHead(413, headers).end();
    try {
      const bytes = await readFile(hit.file);
      response.writeHead(200, { ...headers, 'Content-Type': hit.type, 'Content-Length': bytes.length });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch {
      response.writeHead(404, headers).end();
    }
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done(undefined));
  });
  let closing;
  return {
    origin: 'http://127.0.0.1:' + portOf(server),
    close: () =>
      (closing ??= new Promise(done => {
        server.closeAllConnections();
        server.close(() => done(undefined));
      })),
  };
}

const freePort = () =>
  new Promise((done, fail) => {
    const probe = net.createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const port = portOf(probe);
      probe.close(() => done(port));
    });
  });

const answers = async (url, timeoutMs = 1500) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
};

/**
 * Starts a configured or framework server and waits until readyPath answers. A port that answers before the server was started is
 * refused: the check would test an unknown server. Without start, the server must already run.
 * @returns {Promise<{ origin: string, close: () => Promise<void> }>}
 */
export async function startServer(root, target, { label = 'ui.start', now = Date.now } = {}) {
  let { origin, start } = target;
  if (target.freePort) {
    const port = String(await freePort());
    origin = 'http://127.0.0.1:' + port;
    start = start.map(word => (word === '{port}' ? port : word));
  }
  const ready = new URL(target.readyPath, origin).href;
  if (!start) {
    if (!(await answers(ready, 3000))) throw Error(origin + ' does not answer and ui.start is not set');
    return { origin, close: async () => {} };
  }
  if (await answers(ready))
    throw Error('Something already answers at ' + origin + ' before ' + label + ' ran; stop it or change the url');
  const service = await startService({
    command: start,
    cwd: root,
    env: { ...checkEnvironment(), BROWSER: 'none', CI: '1' },
  });
  if (service.reason) throw Error(label + ' could not start: ' + service.reason);
  const end = now() + target.startTimeoutMs;
  try {
    while (!(await answers(ready, 1000))) {
      const exited = service.exited();
      if (exited)
        throw Error(
          label +
            ' exited before ' +
            ready +
            ' answered (' +
            exited +
            '): ' +
            service.output().trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300),
        );
      if (now() >= end) throw Error(label + ' did not answer at ' + ready + ' within ' + target.startTimeoutMs + ' ms');
      await new Promise(done => setTimeout(done, 250));
    }
  } catch (error) {
    await service.stop();
    throw error;
  }
  return { origin, close: service.stop };
}
