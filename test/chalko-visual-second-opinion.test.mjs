import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { combineVisualOpinions } from '../scripts/chalko/visual-review.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { UI_CAPTURE_PACKET } from '../scripts/chalko/ui-check.mjs';
// A single visual reviewer can miss a flaw or file it as a proposal; authorized UX repairs use two independent reviewers per view
// group, and either one's finding counts.
const dims = ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'];
const review = (ids, { finding = null, opps = [], incomplete = false } = {}) => ({
  protocol: 'visual-review-v2',
  status: incomplete ? 'incomplete' : finding ? 'findings' : 'passed',
  improvementReview: {
    status: incomplete ? 'incomplete' : 'complete',
    reviews: ids.map(id => ({ imageId: id, status: 'reviewed', observation: 'o' })),
    unreviewedImages: [],
    liveInteraction: 'unreviewed',
    userStudy: 'unreviewed',
  },
  opportunities: opps.map(t => ({ id: 'uiux:' + t, imageId: ids[0], area: 'feedback', priority: 'low', title: t })),
  assessments: ids.flatMap(id =>
    dims.map(d => ({
      imageId: id,
      dimension: d,
      status: finding && finding.imageId === id && finding.dimension === d ? 'finding' : 'pass',
      observation: 'o',
    })),
  ),
  findings: finding
    ? [{ ...finding, severity: 'low', title: finding.title, expected: 'e', actual: 'a', reproduction: ['r'] }]
    : [],
  unreviewed: [],
  sharedFindingAssessments: [],
  reviewedImages: [...ids],
  summary: 's',
  limits: ['l'],
  imageReceipts: ids.map(id => ({ id, sha256: 'a'.repeat(64) })),
  reportHash: 'h' + (finding?.title ?? '') + opps.join(),
});
test('a supported finding from either reviewer counts, proposals are merged once and coverage needs both reviewers', () => {
  const a = review(['m'], { opps: ['Show subtotals'] }),
    b = review(['m'], {
      finding: { imageId: 'm', dimension: 'readability', title: 'Cramped rows' },
      opps: ['Show subtotals', 'Name each button'],
    });
  const c = combineVisualOpinions(a, b, { supportedViews: ['m'] });
  assert.equal(c.status, 'findings');
  assert.deepEqual(
    c.findings.map(f => f.title),
    ['Cramped rows'],
  );
  assert.equal(c.assessments.find(x => x.dimension === 'readability').status, 'finding');
  assert.equal(c.assessments.length, 5);
  assert.deepEqual(
    c.opportunities.map(o => o.title),
    ['Show subtotals', 'Name each button'],
  );
  assert.deepEqual(c.reviewedImages, ['m']);
  assert.equal(c.reviewers, 2);
  assert.equal(combineVisualOpinions(a, review(['m'])).status, 'passed');
  assert.equal(combineVisualOpinions(a, review(['m'], { incomplete: true })).status, 'incomplete');
  const same = review(['m'], { finding: { imageId: 'm', dimension: 'readability', title: 'Cramped rows' } });
  assert.equal(combineVisualOpinions(same, b).findings.length, 1, 'the same finding is kept once');
});
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  ),
  sha = b => createHash('sha256').update(b).digest('hex');
test('an authorized UX repair task asks two fresh reviewers per view group, and the gate rebuilds the combined review from the log', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-second-opinion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1></main></html>',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ visualReview: true, ui: { static: '.', routes: ['/'] } }),
  );
  const s = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 12,
    improveUX: true,
  });
  const sessions = [],
    prompts = [];
  await runTask(s, {
    executeCheck: async ({ command }) => {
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
        checkPassed: true,
        views,
      });
      await writeFile(join(root, UI_CAPTURE_PACKET), captureText);
      return {
        command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output: 'fixture' + '\n' + 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        sessions.push(o.sessionId ?? 'new:' + sessions.length);
        prompts.push(o.prompt);
        const r = o.imageInputs.map(i => ({
          id: i.id,
          sha256: sha(i.data),
          width: 1,
          height: 1,
          bytes: i.data.length,
          mediaType: 'image/png',
        }));
        return {
          status: 'completed',
          imageReceipts: r,
          imageCleanup: { complete: true },
          usage: { inputTokens: 10, outputTokens: 5 },
          exitCode: 0,
          text: JSON.stringify({
            reviewedImages: r.map(i => i.id),
            improvementReviews: r.map(i => ({ imageId: i.id, status: 'reviewed', observation: 'Synthetic.' })),
            opportunities: [],
            assessments: r.flatMap(i =>
              dims.map(dimension => ({
                imageId: i.id,
                dimension,
                status: 'pass',
                observation: 'Fixture view examined.',
              })),
            ),
            findings: [],
            summary: 'Reviewer ' + sessions.length,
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
    },
  });
  assert.equal(sessions.length, 2, 'two reviewers for one group of views');
  // Telling every reviewer that any visible imperfection is a defect would keep spacing nits coming each round. The
  // reviewers keep the ordinary definition; the orchestrator decides which proposals are flaws (test below).
  for (const prompt of prompts) assert.doesNotMatch(prompt, /A visible flaw in a shown state/);
  const record = s.visualReviews.at(-1);
  assert.equal(record.visualReview.reviewers, 2);
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'passed', report.visualReview.reason);
  const logPath = join(root, record.log),
    saved = JSON.parse(await readFile(logPath, 'utf8'));
  assert.equal(saved.reviewers, 2);
  saved.groups[1].text = saved.groups[1].text.replace('Reviewer 2', 'Altered');
  await writeFile(logPath, JSON.stringify(saved, null, 2));
  assert.notEqual((await statusReport(s)).visualReview.status, 'passed', "the second reviewer's text is evidence too");
});
// Reviewers can agree on a proposal and still underclassify a visible flaw; the orchestrator sees the same images and can promote
// it to a finding to fix now. Once the authorized scope exists, the reviewers' proposals go to that orchestrator call.
test('the orchestrator turns a reviewer proposal that is a visible flaw into a finding, and the gate rebuilds it from the log', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-orchestrator-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1></main></html>',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ visualReview: true, ui: { static: '.', routes: ['/'] } }),
  );
  const s = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 12,
    improveUX: true,
  });
  s.improvementScope = {
    policy: createHash('sha256').update(JSON.stringify(s.manifest.visualReview)).digest('hex'),
    keys: [],
    later: [],
    revision: 'earlier',
    journeyCapacity: 8,
    journeys: 0,
    extendedRevision: 'earlier-2',
  };
  const proposal = {
    area: 'visual-design',
    priority: 'low',
    title: 'Remove empty divider rows',
    observation: 'Two empty ruled rows sit under the empty order.',
    proposal: 'Hide the rows when empty.',
    userImpact: 'Less clutter.',
    verification: { method: 'render-check', criterion: 'No empty rows.' },
    tradeoff: 'None.',
  };
  let orchestratorPrompt = null;
  await runTask(s, {
    executeCheck: async ({ command }) => {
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
        checkPassed: true,
        views,
      });
      await writeFile(join(root, UI_CAPTURE_PACKET), captureText);
      return {
        command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output: 'fixture' + '\n' + 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        const r = o.imageInputs.map(i => ({
          id: i.id,
          sha256: sha(i.data),
          width: 1,
          height: 1,
          bytes: i.data.length,
          mediaType: 'image/png',
        }));
        const orchestrator = o.prompt.startsWith('You are the orchestrator');
        if (orchestrator) orchestratorPrompt = o.prompt;
        const first = r[0].id,
          flaw = orchestrator
            ? [
                {
                  imageId: first,
                  dimension: 'layout',
                  severity: 'low',
                  title: proposal.title,
                  expected: 'No empty rows in the empty order.',
                  actual: 'Two empty ruled rows.',
                  reproduction: ['Open the empty order'],
                },
              ]
            : [];
        return {
          status: 'completed',
          imageReceipts: r,
          imageCleanup: { complete: true },
          usage: { inputTokens: 10, outputTokens: 5 },
          exitCode: 0,
          text: JSON.stringify({
            reviewedImages: r.map(i => i.id),
            improvementReviews: r.map(i => ({ imageId: i.id, status: 'reviewed', observation: 'Synthetic.' })),
            opportunities: orchestrator ? [] : [{ ...proposal, imageId: first }],
            assessments: r.flatMap(i =>
              dims.map(dimension => ({
                imageId: i.id,
                dimension,
                status: flaw.length && i.id === first && dimension === 'layout' ? 'finding' : 'pass',
                observation: 'Fixture view examined.',
              })),
            ),
            findings: flaw,
            summary: orchestrator ? 'Orchestrator' : 'Reviewer',
            limits: ['No live interaction.'],
          }),
        };
      }
      if (o.purpose === 'visual-diagnosis') {
        const issues = JSON.parse(o.prompt.split('Visual findings: ')[1].split('\n')[0]);
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          exitCode: 0,
          text: JSON.stringify({
            diagnoses: [],
            unmapped: issues.map(i => ({ visualFindingId: i.id, reason: 'Fixture stops here.' })),
            reviewedFiles: ['index.html'],
            reviewedCriteria: [],
            summary: 's',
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
    },
  });
  assert.ok(orchestratorPrompt, 'the orchestrator ran');
  assert.match(orchestratorPrompt, /Remove empty divider rows/);
  assert.match(orchestratorPrompt, /only when an ordinary user would see the shown state as broken or unfinished/);
  assert.match(
    orchestratorPrompt,
    /Spacing, density, emphasis, wording preferences and new or changed behavior are not findings/,
  );
  const record = s.visualReviews.at(-1);
  assert.equal(record.visualReview.orchestrator.findings, 1);
  assert.deepEqual(
    record.visualReview.findings.map(f => f.title),
    ['Remove empty divider rows'],
  );
  assert.equal(record.visualReview.opportunities.length, 1, 'the proposal itself is kept');
  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'findings');
  // Usage per stage, auxiliary calls apart, and the stages add up to the task totals.
  const stages = report.usageByStage;
  assert.equal(stages['visual-reviewer'].calls, 1);
  assert.equal(stages['visual-reviewer'].auxiliary, false);
  assert.equal(stages['visual-second-reviewer'].calls, 1);
  assert.equal(stages['visual-second-reviewer'].auxiliary, true);
  assert.equal(stages['visual-orchestrator'].calls, 1);
  assert.equal(stages['visual-orchestrator'].auxiliary, true);
  assert.ok(stages['source-review'].calls >= 1);
  assert.equal(
    Object.values(stages).reduce((n, x) => n + x.totalBudgetTokens, 0),
    s.usage.totalBudgetTokens,
  );
  assert.equal(
    Object.values(stages).reduce((n, x) => n + x.calls, 0),
    s.calls,
  );
  const logPath = join(root, record.log),
    saved = JSON.parse(await readFile(logPath, 'utf8'));
  assert.equal(saved.orchestrator.length, 1);
  saved.orchestrator[0].text = saved.orchestrator[0].text.replace('Orchestrator', 'Altered');
  await writeFile(logPath, JSON.stringify(saved, null, 2));
  const altered = await statusReport(s);
  assert.notEqual(altered.visualReview.status, 'findings', 'the orchestrator answer is evidence too');
  assert.notEqual(altered.gate.status, 'Verified');
});
// A low finding from one reviewer without a measured signal becomes a proposal, so an isolated spacing nit does not force another
// repair; the orchestrator can still turn it back into a finding when the view looks broken or unfinished. Agreement between
// reviewers, higher severity or a measured layout signal keeps it a finding.
test('a low finding from only one reviewer without a measured signal becomes a proposal; supported findings stay', () => {
  const low = (imageId, dimension, title, severity = 'low') => ({ imageId, dimension, title });
  const a = review(['m', 'd'], { finding: { imageId: 'm', dimension: 'layout', title: 'Uneven row spacing' } });
  const b = review(['m', 'd']);
  const c = combineVisualOpinions(a, b);
  assert.equal(c.status, 'passed');
  assert.deepEqual(c.findings, []);
  assert.equal(c.demoted, 1);
  assert.ok(
    c.opportunities.some(
      o =>
        o.title === 'Uneven row spacing' &&
        o.imageId === 'm' &&
        o.priority === 'low' &&
        o.verification.method === 'render-check',
    ),
  );
  assert.equal(c.assessments.find(x => x.imageId === 'm' && x.dimension === 'layout').status, 'pass');
  const both = combineVisualOpinions(
    a,
    review(['m', 'd'], { finding: { imageId: 'm', dimension: 'layout', title: 'Rows are unevenly spaced' } }),
  );
  assert.equal(both.status, 'findings', 'both reviewers saw a flaw on the same view and dimension');
  assert.equal(both.demoted, 0);
  assert.equal(
    combineVisualOpinions(a, b, { supportedViews: ['m'] }).status,
    'findings',
    'a measured layout signal on the view keeps it',
  );
  const high = { ...a, status: 'findings', findings: [{ ...a.findings[0], severity: 'medium' }] };
  assert.equal(combineVisualOpinions(high, b).status, 'findings', 'above low severity it stays');
});
test('the gate rebuilds demotion from the logged supported views, and logs from before demotion keep their original result', async () => {
  const { parseLoggedReview } = await import('../scripts/chalko/visual-phase.mjs');
  const receipts = [{ id: 'm', sha256: 'a'.repeat(64), width: 1, height: 1, bytes: 1, mediaType: 'image/png' }];
  const text = low =>
    JSON.stringify({
      reviewedImages: ['m'],
      improvementReviews: [{ imageId: 'm', status: 'reviewed', observation: 'Synthetic.' }],
      opportunities: [],
      assessments: dims.map(dimension => ({
        imageId: 'm',
        dimension,
        status: low && dimension === 'layout' ? 'finding' : 'pass',
        observation: 'Fixture view examined.',
      })),
      findings: low
        ? [
            {
              imageId: 'm',
              dimension: 'layout',
              severity: 'low',
              title: 'Uneven spacing',
              expected: 'Even spacing',
              actual: 'Uneven spacing',
              reproduction: ['Open the view'],
            },
          ]
        : [],
      summary: 's',
      limits: ['l'],
    });
  const group = t => ({ status: 'completed', text: t, imageReceipts: receipts, imageCleanup: { complete: true } });
  const raw = {
    status: 'completed',
    imageReceipts: receipts,
    imageCleanup: { complete: true },
    reviewers: 2,
    groups: [group(text(true)), group(text(false))],
  };
  assert.equal(
    parseLoggedReview(raw, receipts).status,
    'findings',
    'a log without supportedViews is rebuilt as before',
  );
  assert.equal(
    parseLoggedReview({ ...raw, supportedViews: [] }, receipts).status,
    'passed',
    'with the field the single low finding is a proposal',
  );
  assert.equal(parseLoggedReview({ ...raw, supportedViews: ['m'] }, receipts).status, 'findings');
  assert.throws(() => parseLoggedReview({ ...raw, supportedViews: ['other'] }, receipts), /evidence mismatch/);
});
