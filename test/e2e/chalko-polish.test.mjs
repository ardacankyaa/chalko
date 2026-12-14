import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGate } from '../../scripts/chalko/gate.mjs';
import { loadTask, statusReport } from '../../scripts/chalko/harness.mjs';
import { browserUnavailable, startStaticServer, UI_CAPTURE_PACKET } from '../../scripts/chalko/ui-check.mjs';
import { loadChromium } from '../../scripts/chalko/playwright-loader.mjs';
import { visionInputReceipts } from '../../scripts/chalko/vision-input.mjs';
import { VISUAL_DIMENSIONS } from '../../scripts/chalko/visual-review.mjs';

const page = fixed => `<!doctype html><html lang="en"><title>Split bill</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:18px system-ui;color:#10252a;background:white;padding:20px}button{padding:16px;background:#153b36;color:white;border:0;font:inherit}button:focus-visible{outline:3px solid black;outline-offset:3px}</style>
<main><h1>Table 3</h1><p id="tea">Tea €3</p><p>Coffee €5</p><p id="balance">Remaining €8</p>
<button onclick="document.querySelector('#balance').textContent='Remaining €5';${fixed ? "document.querySelector('#tea').textContent='Tea €3 · Paid';" : ''}this.remove()">Pay for tea</button></main></html>`;
const journey = {
  schema: 1,
  id: 'split-bill',
  criterion: 'Pay for tea and show the remaining balance',
  viewport: [390, 900],
  steps: [
    { action: 'click', target: { selector: 'button' } },
    { action: 'assertText', target: { selector: '#balance' }, expected: 'Remaining €5', capture: 'after-payment' },
  ],
};

async function paymentProject(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-polish-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'checks', 'added'), { recursive: true });
  await writeFile(join(root, 'checks', 'added', 'split-bill.journey.json'), JSON.stringify(journey));
  await writeFile(join(root, 'index.html'), page(false));
  return root;
}

// Run the task without a gate. Derive both reference images locally so platform fonts can differ.
async function paymentReferences(t) {
  const root = await paymentProject(t);
  const browser = await loadChromium().launch({
    headless: true,
    channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome',
  });
  try {
    const server = await startStaticServer(root);
    try {
      const tab = await browser.newPage({
        viewport: { width: 390, height: 900 },
        locale: 'en-US',
        reducedMotion: 'reduce',
      });
      const capture = async fixed => {
        await writeFile(join(root, 'index.html'), page(fixed));
        await tab.goto(server.origin);
        await tab.getByRole('button', { name: 'Pay for tea' }).click();
        assert.equal(await tab.locator('#balance').innerText(), 'Remaining €5');
        assert.equal(await tab.locator('#tea').innerText(), fixed ? 'Tea €3 · Paid' : 'Tea €3');
        return createHash('sha256')
          .update(await tab.screenshot())
          .digest('hex');
      };
      const missing = await capture(false);
      const paid = await capture(true);
      assert.notEqual(missing, paid);
      return { missing, paid };
    } finally {
      await server.close();
    }
  } finally {
    await browser.close();
  }
}

// Recognize only the two known fixture images. This measures routing and replay, not model quality.
function review(opts, references) {
  const imageReceipts = visionInputReceipts(opts.imageInputs);
  const payment = imageReceipts.find(r => r.id === 'after-payment');
  assert.ok(payment && [references.missing, references.paid].includes(payment.sha256), 'Unknown payment capture');
  const obstructed = payment.sha256 === references.missing;
  const reviewedImages = imageReceipts.map(r => r.id);
  const finding = {
    imageId: 'after-payment',
    dimension: 'interaction-affordance',
    severity: 'high',
    title: 'No paid marker',
    region: 'Tea row',
    criterion: 'Show paid items',
    actual: 'Both rows still look unpaid',
    expected: 'Tea marked paid',
    userImpact: 'May charge twice',
    reproduction: ['Pay for tea'],
    structuralRevision: 'Show paid status next to tea',
  };
  const text = JSON.stringify({
    reviewedImages,
    assessments: reviewedImages.flatMap(imageId =>
      VISUAL_DIMENSIONS.map(dimension => ({
        imageId,
        dimension,
        status: 'pass',
        observation: 'Text and controls are visible.',
      })),
    ),
    findings: obstructed ? [finding] : [],
    improvementReviews: reviewedImages.map(imageId => ({
      imageId,
      status: 'reviewed',
      task: 'Identify paid items',
      outcome: obstructed && imageId === finding.imageId ? 'obstructed' : 'clear',
      observation:
        imageId === finding.imageId ? (obstructed ? finding.actual : 'Tea is marked paid') : 'Pay for tea is available',
    })),
    opportunities: [
      {
        imageId: finding.imageId,
        area: 'visual-design',
        priority: 'high',
        title: 'Change accent',
        observation: 'Accent is green',
        proposal: 'Use blue',
        userImpact: 'Aesthetic preference',
        tradeoff: 'Brand mismatch',
        taste: true,
        verification: { method: 'user-study', criterion: 'Prefer blue' },
      },
    ],
    summary: 'Synthetic outcome',
    limits: ['Only visible states'],
  });
  return {
    status: 'completed',
    adapter: opts.adapter,
    imageReceipts,
    imageCleanup: { complete: true },
    text,
    route: { adapter: opts.adapter, model: 'fixture' },
    exitCode: 0,
  };
}

test('Polish keeps a timed-out visual review pending after a successful payment check', async t => {
  const unavailable = browserUnavailable();
  if (unavailable) return t.skip(unavailable);
  const root = await paymentProject(t);
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ visualReview: { polish: true } }));
  const calls = [];
  const result = await runGate({
    harness: 'claude',
    root,
    input: { session_id: 'timeout', cwd: root, hook_event_name: 'Stop', stop_hook_active: false },
    options: { trustChecks: true, checksOnly: true, requireTests: false, visualReviewAdapter: 'codex' },
    deps: {
      taskDeps: {
        invokeAgent: async opts => {
          calls.push(opts.purpose);
          return { status: 'blocked', reason: 'timeout', providerInvoked: true, usage: null, text: '' };
        },
      },
    },
  });
  assert.deepEqual(calls, ['visual-review']);
  assert.equal(result.kind, 'not_actionable');
  assert.match(result.output.systemMessage, /timeout/);
  const report = await statusReport(await loadTask(root));
  assert.equal(report.scopeCoverage.uiInteractionChecks.find(c => c.id === journey.id)?.passed, true);
  assert.equal(report.gate.status, 'Blocked');
  assert.equal(report.visualReview.polish, true);
  assert.equal(report.visualReview.status, 'pending');
  assert.equal(report.usage.unknownCalls, 1);
});

test('Polish routes a demonstrated payment issue once, rechecks real pixels and keeps taste advisory', async t => {
  const unavailable = browserUnavailable();
  if (unavailable) return t.skip(unavailable);
  const references = await paymentReferences(t);
  const verifyRoot = await paymentProject(t);
  const checks = { trustChecks: true, checksOnly: true, requireTests: false };
  const unexpectedCalls = [];
  const checkResult = await runGate({
    harness: 'claude',
    root: verifyRoot,
    input: { session_id: 'verify', cwd: verifyRoot, hook_event_name: 'Stop', stop_hook_active: false },
    options: checks,
    deps: {
      taskDeps: {
        invokeAgent: async opts => {
          unexpectedCalls.push(opts.purpose);
          throw Error('Checks-only gate must not invoke a reviewer');
        },
      },
    },
  });
  assert.deepEqual(unexpectedCalls, []);
  assert.equal(checkResult.decision, 'allow', JSON.stringify(checkResult.output));
  assert.equal(checkResult.kind, 'not_actionable');
  assert.match(checkResult.output.systemMessage, /source review not run/);
  const checksReport = await statusReport(await loadTask(verifyRoot));
  assert.equal(checksReport.scopeCoverage.uiInteractionChecks.find(c => c.id === journey.id)?.passed, true);
  assert.equal(checksReport.visualReview.configured, false);
  assert.notEqual(checksReport.gate.status, 'Verified');
  const packet = JSON.parse(await readFile(join(verifyRoot, UI_CAPTURE_PACKET), 'utf8'));
  assert.equal(packet.checkPassed, true);
  assert.equal(packet.views.find(v => v.id === 'after-payment')?.sha256, references.missing);

  const root = await paymentProject(t);
  const calls = [];
  const stop = (active = false) =>
    runGate({
      harness: 'claude',
      root,
      input: { session_id: 'split', cwd: root, hook_event_name: 'Stop', stop_hook_active: active },
      options: { ...checks, visualReviewAdapter: 'codex' },
      deps: {
        taskDeps: {
          invokeAgent: async opts => {
            calls.push(opts);
            return review(opts, references);
          },
        },
      },
    });
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ visualReview: { polish: true, brief: 'Show which items have been paid.' } }),
  );
  const first = await stop();
  assert.equal(first.decision, 'continue', JSON.stringify(first.output));
  assert.match(first.output.reason, /round 1\/2/);
  assert.match(first.output.reason, /No paid marker/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].purpose, 'visual-review');
  assert.match(calls[0].prompt, /Polish: independently/);
  assert.match(calls[0].prompt, /Show which items have been paid/);
  assert.match(calls[0].prompt, /split-bill/);
  assert.match(calls[0].prompt, /"capture":"after-payment"/);
  const paid = opts => visionInputReceipts(opts.imageInputs).find(i => i.id === 'after-payment');
  assert.equal(paid(calls[0]).width, 390);
  assert.equal(paid(calls[0]).sha256, references.missing);
  const before = await statusReport(await loadTask(root));
  assert.equal(before.visualReview.status, 'findings');
  assert.equal(
    before.visualReview.improvementReview.reviews.find(r => r.imageId === 'after-payment').outcome,
    'obstructed',
  );
  assert.equal(before.visualReview.findings[0].imageHash, references.missing);
  await writeFile(join(root, 'index.html'), page(true));
  const second = await stop(true);
  // No source reviewer was authorized. Even a clean visual pass must preserve that coverage gap.
  assert.equal(second.kind, 'not_actionable', JSON.stringify(second.output));
  assert.match(second.output.systemMessage, /source review not run/);
  assert.equal(calls.length, 2);
  assert.notEqual(paid(calls[0]).sha256, paid(calls[1]).sha256);
  assert.equal(paid(calls[1]).sha256, references.paid);
  assert.doesNotMatch(calls[1].prompt, /No paid marker/);
  const report = await statusReport(await loadTask(root));
  assert.equal(report.visualReview.polish, true);
  assert.equal(report.visualReview.status, 'passed');
  assert.equal(report.visualReview.interactionEvidence.checks.find(c => c.id === journey.id).passed, true);
  assert.equal(
    report.visualReview.interactionEvidence.checks.find(c => c.id === journey.id).steps[1].capture,
    'after-payment',
  );
  assert.equal(report.visualReview.mediaCoverage.video, 'unreviewed');
  assert.equal(report.visualReview.mediaCoverage.audio, 'unreviewed');
  assert.equal(report.visualReview.improvementReview.reviews.find(r => r.imageId === 'after-payment').outcome, 'clear');
  assert.match(await readFile(join(root, '.chalko', 'gate-report.md'), 'utf8'), /Tea is marked paid/);
  // Replay in reverse order without another provider call. A new call alone cannot establish a fix.
  for (const [input, expected] of [
    [calls[1], 'clear'],
    [calls[0], 'obstructed'],
  ]) {
    const replay = JSON.parse(review(input, references).text);
    assert.equal(replay.improvementReviews.find(r => r.imageId === 'after-payment').outcome, expected);
  }
});
