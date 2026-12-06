import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failedCheckSummary, uiCheckFailureLocation } from '../scripts/chalko/check-output.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { main } from '../scripts/chalko.mjs';

const UI_FAIL_OUTPUT = [
  'contrast > 0 (WCAG AA contrast) at /@1440x1000=1.6, /@390x900=1.6: button "Low contrast"',
  'unnamedControls > 0 (accessible name) at /@1440x1000=1, /@390x900=1: button.icon-only',
  'smallTargets > 0 (tap target size >= 24px) at /@1440x1000=1, /@390x900=1: button "Tiny" (10x10)',
  'CHALKO UI check FAILED: 3 problem type(s) in 2/2 views (static .; 2 view(s) = 1 route(s) x 1440x1000, 390x900; initial render only, no clicks). Details and screenshots: .chalko/ui/ui-check.json',
  'CHALKO_CAPTURE_SHA256 abcdef0123456789',
].join('\n');

test('uiCheckFailureLocation maps static HTML routes and collects viewports', () => {
  const loc = uiCheckFailureLocation(UI_FAIL_OUTPUT, ['package.json', 'index.html', 'styles.css']);
  assert.deepEqual(loc, {
    path: 'index.html',
    routes: ['/'],
    viewports: ['1440x1000', '390x900'],
    location: 'index.html (1440x1000, 390x900)',
  });

  const sub = uiCheckFailureLocation(
    'load failed at /pages/about.html@1280x720: HTTP 500\nCHALKO UI check FAILED: 1 problem type(s)',
    ['pages/about.html'],
  );
  assert.equal(sub.path, 'pages/about.html');
  assert.equal(sub.location, 'pages/about.html (1280x720)');
});

test('failedCheckSummary surfaces concrete UI defects and non-UI error lines', () => {
  const uiSummary = failedCheckSummary('chalko:ui', UI_FAIL_OUTPUT);
  assert.ok(uiSummary);
  assert.match(uiSummary, /contrast/);
  assert.match(uiSummary, /1\.6/);
  assert.match(uiSummary, /unnamedControls/);
  assert.match(uiSummary, /smallTargets/);
  assert.doesNotMatch(uiSummary, /CHALKO_CAPTURE_SHA256/);

  const plainSummary = failedCheckSummary('test', 'TAP version 13\nnot ok 1 - expected 2 to equal 3\n');
  assert.equal(plainSummary, 'not ok 1 - expected 2 to equal 3');
});

test('chalko status/audit text output shows failing check root cause and UI page/viewport location', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-finding-loc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ui-loc-fixture' }));
  await writeFile(join(root, 'index.html'), '<!doctype html><html><body><button></button></body></html>\n');

  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  await runTask(state, {
    executeCheck: async check => ({
      command: check.command,
      status: 'failed',
      exitCode: 1,
      output: UI_FAIL_OUTPUT,
    }),
  });
  const report = await statusReport(state);
  const uiFinding = report.findings.find(f => f.id === 'check:chalko:ui');
  assert.ok(uiFinding);
  assert.equal(uiFinding.path, 'index.html');
  assert.equal(uiFinding.location, 'index.html (1440x1000, 390x900)');
  assert.deepEqual(uiFinding.viewports, ['1440x1000', '390x900']);
  assert.match(uiFinding.summary, /contrast.*unnamedControls.*smallTargets/);
  assert.equal(report.handoff.open[0].location, 'index.html (1440x1000, 390x900)');

  const logs = [];
  t.mock.method(console, 'log', v => logs.push(String(v)));
  const exit = await main(['status', root]);
  assert.equal(exit, 2);
  const printed = logs.join('\n');
  assert.match(printed, /• Check failed: chalko:ui \(exit 1\) — .*contrast.*unnamedControls.*smallTargets/);
  assert.match(printed, /index\.html \(1440x1000, 390x900\) Validation failed: chalko:ui/);
  assert.doesNotMatch(printed, /package\.json:1/);
});

test('preflight hides internal jargon by default, reveals it with --verbose, and warns on HTML targets and broken hooks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-preflight-clean-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  // Root-level pages are auto-discovered; a nested page is not, so it still needs ui configuration.
  await mkdir(join(root, 'pages'), { recursive: true });
  await writeFile(join(root, 'pages', 'report.html'), '<!doctype html><html><body><h1>Report</h1></body></html>\n');
  await mkdir(join(root, '.claude'), { recursive: true });
  await writeFile(
    join(root, '.claude', 'settings.local.json'),
    JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command:
                  '"' +
                  process.execPath +
                  '" "/nonexistent/moved-chalko/scripts/chalko.mjs" gate --harness claude --root "' +
                  root +
                  '"',
              },
            ],
          },
        ],
      },
    }),
  );

  const logs = [];
  t.mock.method(console, 'log', v => logs.push(String(v)));
  assert.equal(await main(['preflight', root, '--agent', 'claude']), 0);
  const concise = logs.join('\n');
  assert.doesNotMatch(concise, /badges:/);
  assert.doesNotMatch(concise, /Launcher-alive supervision/);
  assert.doesNotMatch(concise, /KILL_ON_JOB_CLOSE/);
  assert.match(concise, /HTML file\(s\) found \(pages\/report\.html\) but no UI check is configured/);
  assert.match(concise, /Installed hook issue detected/);
  assert.match(concise, /--hooks-only/);
  assert.match(concise, /Pass --verbose/);

  logs.length = 0;
  assert.equal(await main(['preflight', root, '--agent', 'claude', '--verbose']), 0);
  const verbose = logs.join('\n');
  assert.match(verbose, /Adapter contract:/);
  assert.match(verbose, /badges:/);
  assert.match(verbose, /Launcher-alive supervision:/);
  assert.doesNotMatch(verbose, /Pass --verbose/);
});
