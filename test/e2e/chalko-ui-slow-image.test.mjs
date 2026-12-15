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
 * answers 10 s after the image is requested, so the idle wait times out while it is pending (as long as that wait starts
 * within about 5 s of the request), and the 10 s media wait that follows still sees the image arrive.
 * Playwright never withdraws a fired networkidle, and Chrome can request a lazy image later than the 500 ms of quiet that
 * fires it. The page's load beacon therefore stays open until the image is requested, so the network is never idle first. */
async function slowImageHost(t, delayMs, events) {
  let releaseLoad = null,
    imageRequested = false;
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://host').pathname,
      answer = () => {
        events.push([path + ' answered', Date.now()]);
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(png);
      };
    events.push([path + ' requested', Date.now()]);
    if (path === '/load.png') {
      if (imageRequested) return answer();
      // Bounded, so a page that never requests the image still finishes and fails the assertions below.
      const fallback = setTimeout(answer, 8000);
      releaseLoad = () => (clearTimeout(fallback), answer());
      req.on('close', () => clearTimeout(fallback));
      return;
    }
    imageRequested = true;
    releaseLoad?.();
    releaseLoad = null;
    const timer = setTimeout(answer, delayMs);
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
/** Each server event in order, in milliseconds from the start of the check, for the failure message. */
const timeline = (started, events, result) =>
  JSON.stringify({
    ms: events.map(([name, at]) => name + ' ' + (at - started)),
    error: result?.error ?? result?.views?.[0]?.error,
    notes: result?.views?.[0]?.notes,
    media: result?.views?.[0]?.media,
  });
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
      const events = [],
        host = await slowImageHost(t, 10000, events),
        root = await site(
          t,
          // The image is requested at load, so a slow navigation cannot consume its delay.
          '<img loading="' +
            loading +
            '" alt="Product" width="80" height="80">' +
            '<script>window.addEventListener("load", () => { new Image().src = "' +
            host +
            '/load.png"; document.images[0].src = "' +
            host +
            '/p.png"; });</script>',
        );
      const started = Date.now();
      const result = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
      events.push(['check finished', Date.now()]);
      const view = result.views[0],
        timings = timeline(started, events, result);
      assert.ok(view, 'the check captured the view: ' + timings);
      assert.ok(
        view.notes.some(n => /network not idle/.test(n)),
        'network idle timed out first: ' + timings,
      );
      assert.equal(view.media.loadedImages, 1, timings);
      assert.equal(view.media.incompleteImages, 0, timings);
      assert.ok(!view.notes.some(n => /images still loading/.test(n)), timings);
    },
  );
