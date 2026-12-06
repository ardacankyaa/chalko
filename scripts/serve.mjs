import './lib/legacy-env.mjs';
import http from 'node:http';
import { readFile, stat, realpath, mkdir, unlink } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createLocalController } from './lib/local-controller.mjs';
import { createBrowserInspector } from './lib/browser-inspector.mjs';
import { selfReviewConfig } from './lib/self-config.mjs';
import { saveState } from './runner.mjs';
import { verificationStatus } from './lib/verification-status.mjs';

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const json = (res, status, value) => {
  res
    .writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    })
    .end(JSON.stringify(value));
};
function equalToken(header, token) {
  const a = Buffer.from(String(header || '')),
    b = Buffer.from('Bearer ' + token);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1048576) throw Error('Request is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function startServer({
  projectRoot = process.cwd(),
  staticRoot = resolve('dist'),
  port = 4173,
  local = false,
  config: requestedConfig,
  inspector: providedInspector,
  allowRepair = false,
} = {}) {
  const project = await realpath(projectRoot),
    root = await realpath(staticRoot),
    token = randomBytes(32).toString('hex');
  let controller = null,
    ready = false,
    descriptor,
    verificationPending = null;
  const server = http.createServer(async (req, res) => {
    const actualPort = server.address()?.port,
      host = req.headers.host;
    if (!['127.0.0.1:' + actualPort, 'localhost:' + actualPort].includes(host)) {
      json(res, 403, { error: 'Invalid Host.' });
      return;
    }
    let pathname;
    try {
      pathname = new URL(req.url, 'http://' + host).pathname;
    } catch {
      json(res, 400, { error: 'Invalid request target.' });
      return;
    }
    if (pathname.startsWith('/api/local/')) {
      if (!local) {
        json(res, 404, { error: 'Local connection is disabled.' });
        return;
      }
      const origin = req.headers.origin,
        site = req.headers['sec-fetch-site'];
      if ((origin && origin !== 'http://' + host) || (site && !['same-origin', 'none'].includes(site))) {
        json(res, 403, { error: 'Cross-origin local access is denied.' });
        return;
      }
      if (!ready) {
        json(res, 503, { error: 'Local controller is starting.' });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/local/session') {
        json(res, 200, { apiVersion: 1, token });
        return;
      }
      if (!equalToken(req.headers.authorization, token)) {
        json(res, 401, { error: 'Local session required.' });
        return;
      }
      try {
        if (req.method === 'GET' && pathname === '/api/local/state') {
          json(res, 200, controller.snapshot());
          return;
        }
        if (req.method === 'GET' && pathname === '/api/local/verification') {
          // Concurrent readers share one hash/log inspection; no background model work.
          verificationPending ??= verificationStatus(project).finally(() => {
            verificationPending = null;
          });
          json(res, 200, await verificationPending);
          return;
        }
        if (req.method !== 'POST') {
          json(res, 405, { error: 'Unsupported local method.' });
          return;
        }
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
          json(res, 415, { error: 'JSON is required.' });
          return;
        }
        const input = await body(req);
        if (pathname === '/api/local/actions') {
          if (
            !input ||
            typeof input !== 'object' ||
            Array.isArray(input) ||
            Object.keys(input).length !== 1 ||
            !['start', 'pause', 'resume'].includes(input.command)
          )
            throw Error('Only start, pause or resume is accepted.');
          json(res, 200, await controller.action(input.command));
          return;
        }
        if (['/api/local/mcp', '/api/local/release'].includes(pathname)) {
          const owner = req.headers['x-chalko-client'];
          if (typeof owner !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(owner))
            throw Error('A valid client identity is required.');
          if (pathname.endsWith('/release')) {
            await controller.release(owner);
            json(res, 200, { released: true });
            return;
          }
          if (!input || input.jsonrpc !== '2.0' || Array.isArray(input) || typeof input.method !== 'string')
            throw Error('Invalid MCP request.');
          const response = await controller.rpc(input, owner);
          if (response === null) {
            res.writeHead(204).end();
            return;
          }
          json(res, 200, response);
          return;
        }
        json(res, 404, { error: 'Unknown local endpoint.' });
      } catch (e) {
        json(res, 400, { error: String(e.message).slice(0, 400) });
      }
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405).end();
      return;
    }
    try {
      let path = resolve(root, '.' + decodeURIComponent(pathname));
      if (path !== root && !path.startsWith(root + sep)) {
        res.writeHead(403).end();
        return;
      }
      if ((await stat(path)).isDirectory()) path = resolve(path, 'index.html');
      const resolved = await realpath(path);
      if (resolved !== root && !resolved.startsWith(root + sep)) {
        res.writeHead(403).end();
        return;
      }
      let content = await readFile(resolved);
      if (local && resolved === resolve(root, 'index.html'))
        content = Buffer.from(
          content.toString('utf8').replace('<head>', '<head>\n<meta name="chalko-local" content="enabled">'),
        );
      res.writeHead(200, {
        'Content-Type': types[extname(resolved)] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    }
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', done);
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/';
  try {
    if (local) {
      const config = requestedConfig
        ? structuredClone(requestedConfig)
        : selfReviewConfig(project, baseUrl, { allowRepair });
      // The project root is a real path; a requested root may spell the same folder another way (a Windows 8.3 short name
      // such as RUNNER~1, or a linked folder). It must resolve to that folder, and the controller then uses the real path.
      const requestedRoot = config.project?.root;
      let sameRoot = requestedRoot === project.replaceAll('\\', '/');
      if (!sameRoot && typeof requestedRoot === 'string')
        try {
          sameRoot = (await realpath(requestedRoot)) === project;
        } catch {}
      if (!sameRoot) throw Error('Local controller target must be the selected project root.');
      config.project.root = project.replaceAll('\\', '/');
      // The panel origin and the inspected application origin are distinct.
      if (!Object.hasOwn(config.project, 'baseUrl')) config.project.baseUrl = baseUrl;
      if (allowRepair === true) config.policy = { ...config.policy, autoRepair: true };
      const folder = resolve(project, '.chalko/live');
      await mkdir(folder, { recursive: true });
      controller = await createLocalController({
        config,
        legacyConfig: requestedConfig ? undefined : selfReviewConfig(project, baseUrl, { legacy: true }),
        checkpoint: resolve(folder, 'review.state.json'),
        inspector: providedInspector || createBrowserInspector({ evidenceRoot: resolve(folder, 'evidence') }),
      });
      descriptor = resolve(folder, 'controller.json');
      await saveState(descriptor, { url: baseUrl, token, project: config.project.root });
      ready = true;
      controller.activate();
    }
  } catch (e) {
    if (controller) await controller.close();
    await new Promise(r => server.close(r));
    throw e;
  }
  return {
    url: baseUrl,
    controller,
    server,
    async close() {
      ready = false;
      if (controller) await controller.close();
      server.closeAllConnections();
      await new Promise(r => server.close(r));
      if (descriptor) {
        try {
          const saved = JSON.parse(await readFile(descriptor, 'utf8'));
          if (saved.token === token) await unlink(descriptor);
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
      }
    },
  };
}
async function main() {
  const args = process.argv.slice(2),
    value = (key, fallback) => {
      const i = args.indexOf(key);
      return i < 0 ? fallback : args[i + 1];
    };
  const projectRoot = resolve(value('--project', '.'));
  const configPath = value('--review-config', null),
    config = configPath ? JSON.parse(await readFile(resolve(configPath), 'utf8')) : undefined;
  const app = await startServer({
    projectRoot,
    port: Number(process.env.PORT || 4173),
    local: args.includes('--local'),
    allowRepair: args.includes('--allow-repair'),
    config,
  });
  console.log('CHALKO: ' + app.url + (app.controller ? ' · local project connected' : ' · static demo'));
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
