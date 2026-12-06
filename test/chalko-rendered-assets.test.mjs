import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, relative, isAbsolute, sep } from 'node:path';
import { startServer } from '../scripts/serve.mjs';
import { RENDER_SOURCES, renderAssetManifest, inspectRenderedResponse } from '../qa/rendered-assets.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-render-assets-')),
    source = join(root, 'source'),
    served = join(root, 'dist');
  for (const path of RENDER_SOURCES) {
    const value = 'fixture bytes: ' + path + '\n',
      original = join(source, path),
      target = join(served, path.replace(/^web\//, ''));
    await mkdir(dirname(original), { recursive: true });
    await mkdir(dirname(target), { recursive: true });
    await writeFile(original, value);
    await writeFile(target, value);
  }
  const app = await startServer({ projectRoot: root, staticRoot: served, port: 0 });
  t.after(async () => {
    await app.close();
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  return { served, url: app.url, manifest: await renderAssetManifest(source) };
}
async function response(url) {
  const r = await fetch(url, { cache: 'no-store' });
  return { url: () => r.url, status: () => r.status, body: async () => Buffer.from(await r.arrayBuffer()) };
}
test('actual matching HTTP bytes bind to source and a visually inert stale CSS change is rejected', async t => {
  const f = await fixture(t),
    origin = new URL(f.url).origin;
  const original = await inspectRenderedResponse(await response(new URL('style.css', f.url)), f.manifest, origin);
  assert.equal(original.matches, true);
  assert.equal(original.source, 'web/style.css');
  assert.equal(original.sourceHash, original.servedHash);
  await appendFile(join(f.served, 'style.css'), '/* stale bytes */\n');
  const changed = await inspectRenderedResponse(await response(new URL('style.css', f.url)), f.manifest, origin);
  assert.equal(changed.matches, false);
  assert.equal(changed.sourceHash, original.sourceHash);
  assert.notEqual(changed.servedHash, original.servedHash);
});
test('missing and unbound served modules cannot silently pass source binding; foreign origins are not inspected', async t => {
  const f = await fixture(t),
    origin = new URL(f.url).origin;
  await rm(join(f.served, 'app.mjs'));
  const missing = await inspectRenderedResponse(await response(new URL('app.mjs', f.url)), f.manifest, origin);
  assert.equal(missing.matches, false);
  assert.equal(missing.status, 404);
  await writeFile(join(f.served, 'unknown.mjs'), 'export const unknown=true;');
  const unknown = await inspectRenderedResponse(await response(new URL('unknown.mjs', f.url)), f.manifest, origin);
  assert.equal(unknown.matches, false);
  assert.equal(unknown.reason, 'unbound_static_asset');
  let bodyRead = false;
  assert.equal(
    await inspectRenderedResponse(
      {
        url: () => 'https://example.invalid/app.mjs',
        body: async () => {
          bodyRead = true;
        },
      },
      f.manifest,
      origin,
    ),
    null,
  );
  assert.equal(bodyRead, false);
});
