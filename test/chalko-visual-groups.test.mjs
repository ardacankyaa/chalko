import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { UI_CAPTURE_PACKET } from '../scripts/chalko/ui-check.mjs';
import { visualGroups } from '../scripts/chalko/visual-phase.mjs';
import { mergeVisualReviews } from '../scripts/chalko/visual-review.mjs';
// C4: a product with more screens than one provider call takes (four images) is reviewed in groups and judged as one review.
// Synthetic fixtures only: a fake capture and a fake reviewer.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const sha = b => createHash('sha256').update(b).digest('hex');
const dimensions = ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'];
async function site(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-groups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1></main></html>',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ visualReview: true, ui: { static: '.', routes: ['/', '/cart', '/account'] } }),
  );
  return root;
}
const capture =
  (root, s, pad = 0) =>
  async ({ command }) => {
    const startedAt = new Date().toISOString();
    await mkdir(join(root, '.chalko/captures'), { recursive: true });
    const views = s.manifest.visualReview.views.map(id => ({
      id,
      path: '.chalko/captures/chalko-ui-' + id + '.png',
      sha256: sha(png),
    }));
    for (const v of views) await writeFile(join(root, v.path), png);
    const captureText =
      JSON.stringify({
        schema: 1,
        producer: 'chalko:ui',
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        checkPassed: true,
        views,
      }) + ' '.repeat(pad);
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
const reviewer =
  (calls, { findingOn = null } = {}) =>
  async o => {
    if (o.purpose === 'visual-review') {
      const imageReceipts = o.imageInputs.map(i => ({
        id: i.id,
        sha256: sha(i.data),
        width: 1,
        height: 1,
        bytes: i.data.length,
        mediaType: 'image/png',
      }));
      calls.push(imageReceipts.map(i => i.id));
      const bad = imageReceipts.some(i => i.id === findingOn);
      const assessments = imageReceipts.flatMap(i =>
        dimensions.map(dimension => ({
          imageId: i.id,
          dimension,
          status: bad && i.id === findingOn && dimension === 'layout' ? 'finding' : 'pass',
          observation: 'Fixture view examined.',
        })),
      );
      const findings = bad
        ? [
            {
              imageId: findingOn,
              dimension: 'layout',
              severity: 'medium',
              title: 'Footer overlaps the checkout button',
              expected: 'Button fully visible',
              actual: 'Footer covers it',
              reproduction: ['Open the view'],
            },
          ]
        : [];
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
          assessments,
          findings,
          summary: 'Fixture group',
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
test('six declared views are reviewed in two provider calls and verified as one review', async t => {
  const root = await site(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 12 }),
    calls = [];
  assert.equal(s.manifest.visualReview.views.length, 6, 'three routes at two viewports');
  await runTask(s, { executeCheck: capture(root, s), invokeAgent: reviewer(calls) });
  assert.deepEqual(
    calls.map(c => c.length),
    [4, 2],
    'at most four images per call, declared order kept',
  );
  assert.deepEqual(calls.flat(), s.manifest.visualReview.views);
  const record = s.visualReviews.at(-1);
  assert.equal(record.groups, 2);
  assert.equal(record.visualReview.reviewedImages.length, 6);
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'passed', report.visualReview.reason);
  assert.equal(report.gate.status, 'Verified', report.gate.reasons.join('; '));
  // The gate rebuilds the merged review from the logged groups; an altered group text no longer matches the saved review.
  const logPath = join(root, record.log),
    saved = JSON.parse(await readFile(logPath, 'utf8'));
  saved.groups[1].text = saved.groups[1].text.replace('Fixture group', 'Altered');
  await writeFile(logPath, JSON.stringify(saved, null, 2));
  const altered = await statusReport(s);
  assert.notEqual(altered.visualReview.status, 'passed');
  assert.notEqual(altered.gate.status, 'Verified');
});
test('a finding in the second group is reported with its own view and blocks Verified', async t => {
  const root = await site(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 12 }),
    calls = [];
  const last = s.manifest.visualReview.views.at(-1);
  await runTask(s, { executeCheck: capture(root, s), invokeAgent: reviewer(calls, { findingOn: last }) });
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'findings');
  assert.deepEqual(
    report.visualReview.findings.map(f => f.imageId),
    [last],
  );
  assert.notEqual(report.gate.status, 'Verified');
});
test('a quota stop in the second group keeps the first group and resumes the second in its own session', async t => {
  const { loadTask, saveTask } = await import('../scripts/chalko/harness.mjs');
  const root = await site(t);
  let s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 12 });
  const calls = [],
    sessions = [],
    base = reviewer(calls);
  let quotaOnce = true;
  const invokeAgent = async o => {
    if (o.purpose === 'visual-review' && o.imageInputs.length === 2) {
      sessions.push(o.sessionId ?? null);
      if (quotaOnce) {
        quotaOnce = false;
        calls.push(o.imageInputs.map(i => i.id));
        await o.onSession?.('ses-group-2');
        return {
          status: 'quota',
          reason: 'usage_limit_reached',
          retryAt: new Date(Date.now() + 60000).toISOString(),
          providerInvoked: true,
          sessionId: 'ses-group-2',
          usage: { inputTokens: 3, outputTokens: 1 },
          text: '',
        };
      }
    }
    return base(o);
  };
  await runTask(s, { executeCheck: capture(root, s), invokeAgent });
  s = await loadTask(root);
  assert.equal(s.status, 'waiting_limit');
  assert.deepEqual(
    calls.map(c => c.length),
    [4, 2],
  );
  assert.equal(Object.keys(s.visualGroupProgress.done).length, 1, 'the first group is saved');
  s.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(s);
  s = await loadTask(root);
  await runTask(s, { executeCheck: capture(root, s), invokeAgent });
  assert.deepEqual(
    calls.map(c => c.length),
    [4, 2, 2],
    'only the interrupted group runs again',
  );
  assert.deepEqual(sessions, [null, 'ses-group-2'], 'the interrupted group resumes its own provider session');
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'passed', report.visualReview.reason);
  assert.equal(s.visualGroupProgress, undefined, 'progress is cleared once the review is recorded');
});
test('a capture packet larger than 64 KiB is read up to the bound sixteen views need', async t => {
  const { MAX_CAPTURE_PACKET_BYTES } = await import('../scripts/chalko/visual-phase.mjs');
  assert.equal(MAX_CAPTURE_PACKET_BYTES, 262144, '64 KiB per group of four views');
  const ok = await site(t),
    s = await createTask(ok, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 12 }),
    calls = [];
  await runTask(s, { executeCheck: capture(ok, s, 90000), invokeAgent: reviewer(calls) });
  assert.equal(
    (await statusReport(s)).visualReview.status,
    'passed',
    'an 90 KB packet (Codex measured 85,553 bytes for 16 views) is accepted',
  );
  const big = await site(t),
    b = await createTask(big, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 12 });
  await runTask(b, { executeCheck: capture(big, b, MAX_CAPTURE_PACKET_BYTES), invokeAgent: reviewer([]) });
  assert.match(String(b.stopReason), /Visual capture unavailable/, 'beyond the bound it is still refused');
});
test('groups keep at most four views in declared order, and the merged review is incomplete when any group is', () => {
  assert.deepEqual(visualGroups(['a', 'b', 'c', 'd']), [['a', 'b', 'c', 'd']]);
  assert.deepEqual(visualGroups(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']), [
    ['a', 'b', 'c', 'd'],
    ['e', 'f', 'g', 'h'],
    ['i'],
  ]);
  const part = (ids, status) => ({
    status,
    improvementReview: { status: 'complete', reviews: [], unreviewedImages: [] },
    opportunities: [],
    assessments: [],
    findings: status === 'findings' ? [{ imageId: ids[0] }] : [],
    unreviewed: status === 'incomplete' ? [{ imageId: ids[0], dimension: 'layout' }] : [],
    sharedFindingAssessments: [],
    reviewedImages: ids,
    summary: 's',
    limits: ['l'],
    imageReceipts: ids.map(id => ({ id })),
    reportHash: 'h' + ids[0],
    scope: 'x',
  });
  assert.equal(mergeVisualReviews([part(['a'], 'passed'), part(['b'], 'passed')]).status, 'passed');
  assert.equal(mergeVisualReviews([part(['a'], 'findings'), part(['b'], 'passed')]).status, 'findings');
  assert.equal(mergeVisualReviews([part(['a'], 'findings'), part(['b'], 'incomplete')]).status, 'incomplete');
  const merged = mergeVisualReviews([part(['a', 'b'], 'passed'), part(['c'], 'passed')]);
  assert.deepEqual(merged.reviewedImages, ['a', 'b', 'c']);
  assert.deepEqual(merged.limits, ['l'], 'shared limits are listed once');
  assert.equal(merged.groups, 2);
  const single = part(['a'], 'passed');
  assert.equal(mergeVisualReviews([single]), single, 'one group is returned unchanged');
});
