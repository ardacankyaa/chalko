import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { thresholdsFrom } from '../src/checks/ui/config.mjs';
import { formatReport } from '../src/checks/ui/run.mjs';
import { unmeasuredParts } from '../src/checks/ui/view.mjs';
import { evaluate } from '../src/evaluate/evaluate.mjs';
import { discover } from '../src/project/discovery.mjs';

const report = views =>
  formatReport({
    loosened: [],
    views,
    journeys: [],
    error: null,
    passed: true,
    target: 'static .',
    routes: ['/'],
    viewports: [[1280, 800]],
  });
const CUT = { texts: { measured: 20000, of: null }, controls: { measured: 5000, of: 6200 } };

test('a part left unmeasured counts only where a threshold needs it', () => {
  const parts = (width, thresholds) =>
    unmeasuredParts({ viewport: [width, 800], cut: CUT }, thresholdsFrom(thresholds).effective).map(({ part }) => part);
  assert.deepEqual(parts(1280), ['texts', 'controls']);
  assert.deepEqual(parts(1280, { 'contrast.belowAA': null }), ['controls']);
  // Target size is enforced on mobile only, so with the other control thresholds off it still needs every control there.
  const targetsOnly = { 'controls.unnamed': null, 'overlap.area': null, 'contrast.belowAA': null };
  assert.deepEqual([parts(390, targetsOnly), parts(1280, targetsOnly)], [['controls'], []]);
  assert.deepEqual(unmeasuredParts({ viewport: [1280, 800] }, thresholdsFrom().effective), [], 'a view that failed');
});

test('what the UI check did not measure makes the result partial, and the report names it by view', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-ui-report-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>Shop</title><p>Orders</p>\n');
  const unmeasured = [
    { part: 'texts', measured: 20000, of: null },
    { part: 'focus', measured: 812, of: 6200 },
  ];
  const views = ['/', '/a', '/b', '/c', '/d'].map((route, i) => ({
    route,
    viewport: [1280, 800],
    problems: [],
    unmeasured: i ? unmeasured.slice(0, 1) : unmeasured,
  }));
  views[1].unmeasured.push({ part: 'focus', measured: 0, of: 40 });
  const output = report(views);
  assert.deepEqual(output.split('\n').slice(0, -1), [
    'Not measured: text contrast at /@1280x800 (only the first 20000 pieces of text), /a@1280x800 (only the first 20000 pieces of text), /b@1280x800 (only the first 20000 pieces of text) and 2 more view(s)',
    'Not measured: focus indicators at /@1280x800 (only the first 812 of 6200 controls), /a@1280x800 (none of 40 controls)',
  ]);
  // Chrome is not needed: the UI check's process is a stand-in that prints the report of a passing run.
  const discoverProject = async folder => {
    const manifest = await discover(folder);
    manifest.checks = manifest.checks.map(({ blockedReason: _b, blockedBy: _by, ...check }) => check);
    return manifest;
  };
  const evaluated = async text =>
    evaluate(
      { root, baseline: null, options: { trustChecks: true, requireTests: false, maxMinutes: 2 } },
      { discoverProject, execute: async () => ({ status: 'passed', exitCode: 0, output: text }) },
    );
  const about = result => result.coverage.filter(line => line.startsWith('The rendered UI check'));
  assert.deepEqual(
    about(await evaluated(output)),
    output
      .split('\n')
      .slice(0, 2)
      .map(line => line.replace('Not measured:', 'The rendered UI check measured only part of a page:') + '.'),
  );
  assert.deepEqual(about(await evaluated(report([{ ...views[0], unmeasured: [] }]))), []);
});

test('coverage limits past the third are counted, not dropped', () => {
  const limited = count => [
    {
      route: '/',
      viewport: [1280, 800],
      problems: [],
      coverageLimits: Array.from({ length: count }, (_, i) => 'L' + i),
    },
  ];
  const lines = count => report(limited(count)).split('\n').slice(0, -1);
  assert.deepEqual(lines(3), ['Coverage limit: L0', 'Coverage limit: L1', 'Coverage limit: L2']);
  assert.deepEqual(lines(5), [...lines(3), 'Coverage limit: 2 more, listed in .chalko/ui/ui-check.json']);
});
