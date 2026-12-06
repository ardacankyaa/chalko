import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, statusReport } from '../../scripts/chalko/harness.mjs';
import { runUiCheck, browserUnavailable, UI_CAPTURE_PACKET } from '../../scripts/chalko/ui-check.mjs';
import { DEFAULT_VISUAL_CRITERIA } from '../../scripts/chalko/visual-phase.mjs';
import { inspectRepository } from '../../scripts/chalko/repository.mjs';
// Synthetic fixtures only: fake reviewers and a fake capture, plus one real-Chrome capture when a browser is installed.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const sha = b => createHash('sha256').update(b).digest('hex');
async function site(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-builtin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1><p>Hello</p></main></html>',
  );
  if (config !== undefined) await writeFile(join(root, 'chalko.config.json'), JSON.stringify(config));
  return root;
}
test("visualReview: true reviews the built-in UI check's screenshots, one view per route and viewport", async t => {
  const s = await createTask(await site(t, { visualReview: true }), 'audit', { adapter: 'codex', trustChecks: true });
  assert.deepEqual(s.manifest.visualReview, {
    packet: UI_CAPTURE_PACKET,
    views: ['root-1440x1000', 'root-390x900'],
    criteria: DEFAULT_VISUAL_CRITERIA,
  });
  assert.ok(s.manifest.checks.some(c => c.id === 'chalko:ui'));
  const custom = await createTask(
    await site(t, {
      visualReview: { criteria: 'Turkish labels must fit their buttons.' },
      ui: { viewports: [[390, 844]] },
    }),
    'audit',
    { adapter: 'codex', trustChecks: true },
  );
  assert.deepEqual(custom.manifest.visualReview, {
    packet: UI_CAPTURE_PACKET,
    views: ['root-390x844'],
    criteria: 'Turkish labels must fit their buttons.',
  });
});
test('the shorthand refuses a project without a UI target, more than sixteen views and empty criteria', async t => {
  const plain = await mkdtemp(join(tmpdir(), 'chalko-visual-plain-'));
  t.after(() => rm(plain, { recursive: true, force: true }));
  await writeFile(join(plain, 'app.js'), 'export const a=1;\n');
  await writeFile(join(plain, 'chalko.config.json'), JSON.stringify({ visualReview: true }));
  await assert.rejects(createTask(plain, 'audit', { adapter: 'codex' }), /needs the built-in UI check/);
  const many = await site(t, {
    visualReview: true,
    ui: { static: '.', routes: ['/', '/a', '/b', '/c', '/d', '/e', '/f', '/g', '/h'] },
  });
  await assert.rejects(
    createTask(many, 'audit', { adapter: 'codex' }),
    /at most 16 views, but ui routes x viewports give 18/,
  );
  await assert.rejects(
    createTask(await site(t, { visualReview: { criteria: ' ' } }), 'audit', { adapter: 'codex' }),
    /Invalid visual review policy/,
  );
});
test('the visual phase accepts the built-in chalko:ui check as the capture producer', async t => {
  const root = await site(t, { visualReview: true }),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 8 });
  let visuals = 0;
  const capture = async ({ command }) => {
    const startedAt = new Date().toISOString();
    await mkdir(join(root, '.chalko/captures'), { recursive: true });
    const views = s.manifest.visualReview.views.map(id => ({
      id,
      path: '.chalko/captures/chalko-ui-' + id + '.png',
      sha256: sha(png),
    }));
    for (const v of views) await writeFile(join(root, v.path), png);
    const captureText = JSON.stringify({
      schema: 1,
      producer: 'chalko:ui',
      revision: s.revision,
      capturedAt: new Date().toISOString(),
      views,
    });
    await writeFile(join(root, UI_CAPTURE_PACKET), captureText);
    return {
      command,
      status: 'passed',
      exitCode: 0,
      startedAt,
      finishedAt: new Date().toISOString(),
      output:
        'fixture capture' + '\n' + 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
    };
  };
  const invokeAgent = async o => {
    if (o.purpose === 'visual-review') {
      visuals++;
      const imageReceipts = o.imageInputs.map(i => ({
        id: i.id,
        sha256: sha(i.data),
        width: 1,
        height: 1,
        bytes: i.data.length,
        mediaType: 'image/png',
      }));
      return {
        status: 'completed',
        imageReceipts,
        imageCleanup: { complete: true },
        usage: { inputTokens: 10, outputTokens: 5 },
        exitCode: 0,
        text: JSON.stringify({
          reviewedImages: imageReceipts.map(i => i.id),
          improvementReviews: imageReceipts.map(i => ({
            imageId: i.id,
            status: 'reviewed',
            observation: 'Synthetic coverage.',
          })),
          opportunities: [],
          assessments: imageReceipts.flatMap(i =>
            ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
              imageId: i.id,
              dimension,
              status: 'pass',
              observation: 'Fixture view examined.',
            })),
          ),
          findings: [],
          summary: 'Fixture',
          limits: ['No live interaction.'],
        }),
      };
    }
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      usage: { inputTokens: 10, outputTokens: 5 },
      exitCode: 0,
      text: JSON.stringify({
        findings: [],
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'Fixture',
      }),
    };
  };
  await runTask(s, { executeCheck: capture, invokeAgent });
  assert.equal(visuals, 1);
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'passed', report.visualReview.reason);
  assert.equal(report.gate.status, 'Verified', report.gate.reasons.join('; '));
});
test('a built-in UI check that measured a defect still feeds its screenshots to the visual review, and the work stays not Verified', async t => {
  // C1: overflow or overlap made chalko:ui exit 1, and the visual phase then refused its screenshots, so `fix` stopped before diagnosis and repair.
  const reviewer = calls => async o => {
    if (o.readOnly === false) {
      calls.repair++;
      return {
        status: 'completed',
        usage: { inputTokens: 10, outputTokens: 5 },
        exitCode: 0,
        text: 'No source change in this fixture.',
      };
    }
    if (o.purpose === 'visual-review') {
      calls.visual++;
      const imageReceipts = o.imageInputs.map(i => ({
        id: i.id,
        sha256: sha(i.data),
        width: 1,
        height: 1,
        bytes: i.data.length,
        mediaType: 'image/png',
      }));
      return {
        status: 'completed',
        imageReceipts,
        imageCleanup: { complete: true },
        usage: { inputTokens: 10, outputTokens: 5 },
        exitCode: 0,
        text: JSON.stringify({
          reviewedImages: imageReceipts.map(i => i.id),
          improvementReviews: imageReceipts.map(i => ({
            imageId: i.id,
            status: 'reviewed',
            observation: 'Synthetic coverage.',
          })),
          opportunities: [],
          assessments: imageReceipts.flatMap(i =>
            ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
              imageId: i.id,
              dimension,
              status: 'pass',
              observation: 'Fixture view examined.',
            })),
          ),
          findings: [],
          summary: 'Fixture',
          limits: ['No live interaction.'],
        }),
      };
    }
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      usage: { inputTokens: 10, outputTokens: 5 },
      exitCode: 0,
      text: JSON.stringify({
        findings: [],
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'Fixture',
      }),
    };
  };
  const run = async ({ exitCode, checkPassed, reason = null, mode = 'audit' }) => {
    const root = await site(t, { visualReview: true }),
      s = await createTask(root, mode, { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 12 }),
      calls = { visual: 0, repair: 0 };
    const capture = async ({ command }) => {
      const startedAt = new Date().toISOString();
      await mkdir(join(root, '.chalko/captures'), { recursive: true });
      const views = s.manifest.visualReview.views.map(id => ({
        id,
        path: '.chalko/captures/chalko-ui-' + id + '.png',
        sha256: sha(png),
      }));
      for (const v of views) await writeFile(join(root, v.path), png);
      const captureText = JSON.stringify({
        schema: 1,
        producer: 'chalko:ui',
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        ...(checkPassed === undefined ? {} : { checkPassed }),
        views,
      });
      await writeFile(join(root, UI_CAPTURE_PACKET), captureText);
      return {
        command,
        status: 'failed',
        exitCode,
        reason,
        startedAt,
        finishedAt: new Date().toISOString(),
        output:
          'root-390x900: horizontal overflow 42px' +
          '\n' +
          'CHALKO_CAPTURE_SHA256 ' +
          createHash('sha256').update(captureText).digest('hex'),
      };
    };
    await runTask(s, { executeCheck: capture, invokeAgent: reviewer(calls) });
    return { s, calls, report: await statusReport(s) };
  };
  const measured = await run({ exitCode: 1, checkPassed: false });
  assert.equal(measured.calls.visual, 1, 'the screenshots of the failing render were reviewed');
  assert.doesNotMatch(String(measured.s.stopReason), /Visual capture unavailable/);
  assert.equal(measured.report.visualReview.status, 'passed', measured.report.visualReview.reason);
  assert.notEqual(measured.report.gate.status, 'Verified', 'the failed UI check still blocks Verified');
  assert.ok(measured.s.findings.some(f => f.id === 'check:chalko:ui' && f.status !== 'resolved'));
  const fixing = await run({ exitCode: 1, checkPassed: false, mode: 'fix' });
  assert.equal(fixing.calls.visual, 1);
  assert.equal(fixing.calls.repair, 1, 'fix reaches a repair for the failing UI check');
  assert.match(String(fixing.s.stopReason), /No progress: repair did not change source/);
  for (const [label, input] of [
    ['a check that could not run (exit 2)', { exitCode: 2, checkPassed: false }],
    ['a packet that does not say the render failed its thresholds', { exitCode: 1 }],
    ['a runner timeout', { exitCode: 1, checkPassed: false, reason: 'Command timeout' }],
  ]) {
    const other = await run(input);
    assert.equal(other.calls.visual, 0, label);
    assert.match(String(other.s.stopReason), /Visual capture unavailable/, label);
  }
});
test('the real UI check writes a capture packet bound to the current source revision', async t => {
  if (browserUnavailable()) {
    t.skip('no browser');
    return;
  }
  const root = await site(t, { ui: { viewports: [[390, 844]] } }),
    result = await runUiCheck(root);
  assert.equal(result.passed, true, result.text);
  const packet = JSON.parse(await readFile(join(root, UI_CAPTURE_PACKET), 'utf8'));
  assert.equal(packet.schema, 1);
  assert.equal(packet.revision, (await inspectRepository(root)).revision);
  assert.deepEqual(
    packet.views.map(v => v.id),
    ['root-390x844'],
  );
  assert.equal(packet.views[0].sha256, sha(await readFile(join(root, packet.views[0].path))));
  assert.ok(packet.views[0].metrics && typeof packet.views[0].metrics === 'object');
});
test('the visual reviewer sees earlier findings so it does not reverse their direction', async () => {
  const { earlierVisualFindings } = await import('../../scripts/chalko/harness.mjs');
  assert.equal(earlierVisualFindings({ visualReviews: [] }), '');
  const state = {
    visualReviews: [
      {
        visualReview: {
          findings: [
            {
              imageId: 'root-1280x800',
              dimension: 'layout',
              severity: 'medium',
              title: 'Desktop layout stretches mobile design across 1280px',
              expected: 'Content constrained to a readable max width',
            },
          ],
        },
      },
      {
        visualReview: {
          findings: [
            {
              imageId: 'root-1280x800',
              dimension: 'layout',
              severity: 'medium',
              title: 'Desktop layout stretches mobile design across 1280px',
              expected: 'Content constrained to a readable max width',
            },
          ],
        },
      },
    ],
  };
  const text = earlierVisualFindings(state);
  assert.match(text, /stretches mobile design across 1280px/);
  assert.equal(text.split('stretches mobile design').length - 1, 1, 'repeats are listed once');
  assert.match(text, /Do not reverse an earlier finding's direction/);
});
test('a capture packet another run rewrote makes the gate re-run the built-in UI check instead of reusing it', async t => {
  const root = await site(t, { visualReview: true }),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 8 });
  let captures = 0;
  const capture = async ({ command }) => {
    captures++;
    const startedAt = new Date().toISOString();
    await mkdir(join(root, '.chalko/captures'), { recursive: true });
    const views = s.manifest.visualReview.views.map(id => ({
      id,
      path: '.chalko/captures/chalko-ui-' + id + '.png',
      sha256: sha(png),
    }));
    for (const v of views) await writeFile(join(root, v.path), png);
    const captureText = JSON.stringify({
      schema: 1,
      producer: 'chalko:ui',
      revision: s.revision,
      capturedAt: new Date().toISOString(),
      views,
    });
    await writeFile(join(root, UI_CAPTURE_PACKET), captureText);
    return {
      command,
      status: 'passed',
      exitCode: 0,
      startedAt,
      finishedAt: new Date().toISOString(),
      output:
        'fixture capture' + '\n' + 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
    };
  };
  const invokeAgent = async o => {
    if (o.purpose === 'visual-review') {
      const imageReceipts = o.imageInputs.map(i => ({
        id: i.id,
        sha256: sha(i.data),
        width: 1,
        height: 1,
        bytes: i.data.length,
        mediaType: 'image/png',
      }));
      return {
        status: 'completed',
        imageReceipts,
        imageCleanup: { complete: true },
        usage: { inputTokens: 10, outputTokens: 5 },
        exitCode: 0,
        text: JSON.stringify({
          reviewedImages: imageReceipts.map(i => i.id),
          improvementReviews: imageReceipts.map(i => ({
            imageId: i.id,
            status: 'reviewed',
            observation: 'Synthetic coverage.',
          })),
          opportunities: [],
          assessments: imageReceipts.flatMap(i =>
            ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
              imageId: i.id,
              dimension,
              status: 'pass',
              observation: 'Fixture view examined.',
            })),
          ),
          findings: [],
          summary: 'Fixture',
          limits: ['No live interaction.'],
        }),
      };
    }
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      usage: { inputTokens: 10, outputTokens: 5 },
      exitCode: 0,
      text: JSON.stringify({
        findings: [],
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'Fixture',
      }),
    };
  };
  await runTask(s, { executeCheck: capture, invokeAgent });
  assert.equal(captures, 1);
  await writeFile(
    join(root, UI_CAPTURE_PACKET),
    JSON.stringify({
      schema: 1,
      producer: 'chalko:ui',
      revision: s.revision,
      capturedAt: new Date().toISOString(),
      views: [],
    }),
  );
  s.visualReviews = [];
  await runTask(s, { executeCheck: capture, invokeAgent });
  assert.equal(captures, 2, 'the rewritten packet was not reused');
  assert.equal((await statusReport(s)).visualReview.status, 'passed');
});
