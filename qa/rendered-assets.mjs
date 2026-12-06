import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const RENDER_SOURCES = Object.freeze([
  'web/index.html',
  'web/legacy-storage.mjs',
  'web/style.css',
  'web/app.mjs',
  'web/local-connection.mjs',
  'web/verification-view.mjs',
  'web/mark.svg',
  'docs/brand.css',
  'docs/brand-wordmark.svg',
  'docs/fonts/geist-latin-ext-wght-normal.woff2',
  'docs/fonts/geist-latin-wght-normal.woff2',
  'docs/fonts/ibm-plex-mono-latin-400-normal.woff2',
  'docs/fonts/ibm-plex-mono-latin-ext-400-normal.woff2',
  'src/adapter-contract.mjs',
  'src/engine.mjs',
  'src/demo.mjs',
  'src/exports.mjs',
  'src/i18n.mjs',
  'src/integration.mjs',
  'src/memory.mjs',
  'src/worker.mjs',
]);
export async function renderAssetManifest(sourceRoot) {
  const manifest = {};
  for (const source of RENDER_SOURCES) {
    const file = join(sourceRoot, source),
      info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024)
      throw Error('Unsupported render source: ' + source);
    const route = '/' + source.replace(/^web\//, ''),
      sha256 = digest(await readFile(file));
    manifest[route] = { source, sha256 };
    if (source === 'web/index.html') manifest['/'] = manifest[route];
  }
  return manifest;
}
/** Hash the actual browser response body, not a separate freshness request. */
export async function inspectRenderedResponse(response, manifest, origin) {
  const url = new URL(response.url());
  if (url.origin !== origin) return null;
  const expected = manifest[url.pathname];
  if (!expected && !/\.(?:html|css|mjs|js|svg|png|jpe?g|webp|woff2?)$/i.test(url.pathname)) return null;
  if (!expected)
    return { route: url.pathname, status: response.status(), matches: false, reason: 'unbound_static_asset' };
  try {
    const bytes = await response.body(),
      servedHash = digest(bytes),
      status = response.status();
    return {
      route: url.pathname,
      source: expected.source,
      sourceHash: expected.sha256,
      servedHash,
      status,
      matches: status === 200 && servedHash === expected.sha256,
    };
  } catch {
    return {
      route: url.pathname,
      source: expected.source,
      status: response.status(),
      matches: false,
      reason: 'response_body_unavailable',
    };
  }
}
