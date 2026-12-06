import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import http from 'node:http';
import { verificationPreview } from '../qa/preview.mjs';
test('verification owns an ephemeral static preview and closes it without a manually started server', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-preview-'));
  t.after(async () => {
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist/index.html'), '<p>own preview marker</p>');
  const app = await verificationPreview({ root, url: undefined });
  t.after(() => app.close());
  assert.equal(await (await fetch(app.url)).text(), '<p>own preview marker</p>');
  assert.equal(app.owned, true);
  assert.equal((await fetch(new URL('/api/local/session', app.url))).status, 404);
  await app.close();
  await app.close();
  await assert.rejects(fetch(app.url));
});
test('explicit verification URL stays caller-owned after closing verification', async t => {
  const server = http.createServer((req, res) => res.end('external marker'));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(
    () =>
      new Promise(r => {
        server.closeAllConnections();
        server.close(r);
      }),
  );
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const app = await verificationPreview({ url });
  assert.equal(app.url, url);
  assert.equal(app.owned, false);
  await app.close();
  assert.equal(await (await fetch(url)).text(), 'external marker');
});
