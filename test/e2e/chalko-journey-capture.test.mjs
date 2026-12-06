import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { discover } from '../../scripts/chalko/discovery.mjs';
import { browserUnavailable, UI_CAPTURE_PACKET, UI_CHECK_SCRIPT } from '../../scripts/chalko/ui-check.mjs';

const execFileAsync = promisify(execFile);

const DECK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Journey Capture Test Deck</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #111; color: #f5f5f5; padding: 32px; }
    button { min-height: 44px; padding: 8px 18px; background: #f5f5f5; color: #111; border: 0; border-radius: 6px; font-weight: 600; cursor: pointer; }
    button:focus-visible { outline: 3px solid #7dd3fc; outline-offset: 2px; }
    .slide { display: none; }
    .slide.active { display: block; }
  </style>
</head>
<body>
  <main>
    <p id="counter">1 / 2</p>
    <section id="s1" class="slide active"><h1>Cover Slide</h1><p>Opening thesis.</p></section>
    <section id="s2" class="slide"><h1>Second Slide</h1><p>Concrete workflow example.</p></section>
    <button id="nextBtn" type="button">Next slide</button>
  </main>
  <script>
    document.getElementById('nextBtn').addEventListener('click', () => {
      document.getElementById('s1').classList.remove('active');
      document.getElementById('s2').classList.add('active');
      document.getElementById('counter').textContent = '2 / 2';
    });
  </script>
</body>
</html>`;

const JOURNEY = {
  schema: 1,
  id: 'advance-slide',
  criterion: 'Clicking Next slide advances to slide 2 and captures it.',
  steps: [
    { action: 'click', target: { selector: '#nextBtn' } },
    {
      action: 'assertContains',
      target: { selector: '#counter' },
      expected: '2 / 2',
      capture: 'slide-2-middle',
    },
  ],
};

test('ui-check CLI carries journey capture into capture packet and manifest in both static and ui.url modes', async t => {
  const unavailable = browserUnavailable();
  if (unavailable) {
    t.skip('Browser unavailable: ' + unavailable);
    return;
  }

  for (const mode of ['static', 'server']) {
    const root = await mkdtemp(join(tmpdir(), 'chalko-journey-cap-'));
    let server = null;
    try {
      await mkdir(join(root, 'checks', 'added'), { recursive: true });
      await writeFile(join(root, 'index.html'), DECK_HTML);
      await writeFile(join(root, 'checks', 'added', 'advance-slide.journey.json'), JSON.stringify(JOURNEY, null, 2));

      const config = { visualReview: { preset: 'presentation' } };
      if (mode === 'server') {
        server = http.createServer((req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(DECK_HTML);
        });
        await new Promise(ok => server.listen(0, '127.0.0.1', ok));
        config.ui = { url: `http://127.0.0.1:${server.address().port}/` };
      }
      await writeFile(join(root, 'chalko.config.json'), JSON.stringify(config, null, 2));

      const { stdout } = await execFileAsync(process.execPath, [UI_CHECK_SCRIPT, '--root', '.'], {
        cwd: root,
        encoding: 'utf8',
      });
      assert.match(stdout, /CHALKO UI check passed/);
      assert.match(stdout, /CHALKO_CAPTURE_SHA256 [a-f0-9]{64}/);

      const packetRaw = await readFile(join(root, UI_CAPTURE_PACKET), 'utf8');
      const packet = JSON.parse(packetRaw);
      assert.equal(packet.checkPassed, true);
      const packetIds = packet.views.map(v => v.id);
      assert.deepEqual(packetIds, ['root-1440x1000', 'root-390x900', 'slide-2-middle']);

      const slideView = packet.views.find(v => v.id === 'slide-2-middle');
      const pngBytes = await readFile(resolve(root, slideView.path));
      assert.equal(createHash('sha256').update(pngBytes).digest('hex'), slideView.sha256);

      const manifest = await discover(root);
      assert.equal(manifest.visualReview.structuralContract, true);
      assert.deepEqual(manifest.visualReview.views, ['root-1440x1000', 'root-390x900', 'slide-2-middle']);
    } finally {
      server?.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});
