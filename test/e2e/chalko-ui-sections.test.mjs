import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runUiCheck, browserUnavailable, parseUiConfig } from '../../scripts/chalko/ui-check.mjs';

const skipReason = browserUnavailable();

test(
  'chalko:ui captures configured ui.sections screenshots and records neutral DOM structure metrics in real Chrome',
  { skip: skipReason || false },
  async t => {
    const dir = await mkdtemp(join(tmpdir(), 'chalko-e2e-sections-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(
      join(dir, 'index.html'),
      [
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Deck</title>',
        '<style>body{font-family:Georgia,serif;font-size:16px;margin:0;color:#111;background:#fff}h1{font-size:32px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.card{width:180px;height:90px;background:#f4f4f4}</style>',
        '</head><body>',
        '<section id="cover" style="padding:24px"><h1>Quarterly Review</h1><p>Concrete metric narrative.</p></section>',
        '<section id="cards" class="grid"><div class="card">A</div><div class="card">B</div><div class="card">C</div></section>',
        '</body></html>',
      ].join(''),
    );
    const result = await runUiCheck(dir, {
      config: parseUiConfig({
        viewports: [[1280, 720]],
        sections: [
          { id: 'cover', selector: '#cover' },
          { id: 'cards', selector: '#cards' },
        ],
      }),
    });
    assert.equal(result.passed, true);
    assert.equal(result.views.length, 1);
    assert.equal(result.views[0].structure.h1Count, 1);
    assert.equal(result.views[0].structure.h1BodyRatio, 2);
    assert.equal(result.views[0].structure.repeatedCardGroups, 1);
    assert.equal(result.sectionViews.length, 2);
    assert.deepEqual(
      result.sectionViews.map(v => v.id),
      ['root-1280x720--cover', 'root-1280x720--cards'],
    );
    assert.ok(result.sectionViews.every(v => v.screenshot && v.screenshotHash && !v.problems.length));
  },
);
