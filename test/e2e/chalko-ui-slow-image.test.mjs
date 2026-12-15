import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runUiCheck, parseUiConfig, browserUnavailable } from '../../scripts/chalko/ui-check.mjs';

const chrome = browserUnavailable();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
/** A remote image that outlasts the 5 s network-idle wait must not be captured as an empty tile. The image host
 * here answers 10 s after page load, so network idle times out first even when a loaded runner starts that wait up to
 * 5.5 s after load (idle also needs 500 ms without requests); the 10 s media wait that follows still sees the image arrive. */
async function slowImageHost(t, delayMs) {
  const server = createServer((req, res) => {
    const timer = setTimeout(() => {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(png);
    }, delayMs);
    req.on('close', () => clearTimeout(timer));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(
    () =>
      new Promise(r => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  );
  return 'http://127.0.0.1:' + server.address().port;
}
async function site(t, html) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-slow-img-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>Slow</title><body><main><h1>Catalog</h1>' +
      html +
      '</main></body></html>',
  );
  return root;
}
for (const loading of ['lazy'])
  test(
    'a ' +
      loading +
      ' in-viewport image slower than network idle is loaded before the capture (an eager one already holds the load event)',
    { skip: chrome ?? false, timeout: 120000 },
    async t => {
      const host = await slowImageHost(t, 10000),
        root = await site(
          t,
          // The network-idle timeout starts after load. A slow navigation must not consume the image delay.
          '<img loading="' +
            loading +
            '" alt="Product" width="80" height="80">' +
            '<script>window.addEventListener("load", () => { document.images[0].src = "' +
            host +
            '/p.png"; });</script>',
        );
      const result = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
      const view = result.views[0];
      assert.ok(
        view.notes.some(n => /network not idle/.test(n)),
        'network idle timed out first: ' + JSON.stringify(view.notes),
      );
      assert.equal(view.media.loadedImages, 1, JSON.stringify(view.media));
      assert.equal(view.media.incompleteImages, 0);
      assert.ok(!view.notes.some(n => /images still loading/.test(n)), JSON.stringify(view.notes));
    },
  );
