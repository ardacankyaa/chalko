import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { visionInputReceipts } from '../../scripts/chalko/vision-input.mjs';
import { visualPolicy } from '../../scripts/chalko/visual-phase.mjs';
import { parseVisualReview } from '../../scripts/chalko/visual-review.mjs';
import { buildAgentCommand } from '../../scripts/chalko/agents.mjs';
import { PRODUCT_ID } from '../../qa/bench/product-fixture.mjs';
import { createMatchedPair, applyReferenceRepair } from '../../qa/bench/fixture.mjs';
import { registeredProductChecks } from '../../qa/bench/product-checks.mjs';
import { fingerprint } from '../../scripts/chalko/repository.mjs';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
// Header-only validation is the boundary being tested; these bytes are not a rendered product.
const hash = b => createHash('sha256').update(b).digest('hex');
const ids = ['desktop', 'mobile', 'desktop-populated', 'mobile-populated'];
const images = () => ids.map(id => ({ id, data: png, expectedHash: hash(png) }));
test('one bounded visual call can carry four independently hashed product states and rejects a fifth', () => {
  const receipts = visionInputReceipts(images());
  assert.deepEqual(
    receipts.map(i => i.id),
    ids,
  );
  assert.throws(() => visionInputReceipts([...images(), { id: 'extra', data: png, expectedHash: hash(png) }]), /count/);
  const argv = buildAgentCommand({
    adapter: 'codex',
    root: tmpdir(),
    readOnly: true,
    purpose: 'visual-review',
    imagePaths: ids.map(id => join(tmpdir(), id + '.png')),
  });
  assert.equal(argv.filter(v => v === '--image').length, 4);
  assert.ok(argv.includes('read-only'));
});
test('declared four-state coverage needs all twenty actual visual assessments', () => {
  const policy = { packet: '.chalko/captures/review.json', views: ids, criteria: 'Inspect every declared state.' };
  assert.deepEqual(visualPolicy(policy).views, ids);
  const receipts = ids.map(id => ({ id, sha256: hash(png), width: 1, height: 1, bytes: png.length }));
  const raw = {
    reviewedImages: ids,
    assessments: ids.flatMap(imageId =>
      ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
        imageId,
        dimension,
        status: 'pass',
        observation: 'Synthetic protocol assertion only.',
      })),
    ),
    findings: [],
    improvementReviews: ids.map(imageId => ({ imageId, status: 'reviewed', observation: 'Synthetic coverage only.' })),
    opportunities: [],
    summary: 'Synthetic visual transport coverage.',
    limits: ['Not native quality or participant evidence.'],
  };
  assert.equal(
    parseVisualReview(JSON.stringify(raw), receipts, { requireImprovementReview: true }).assessments.length,
    20,
  );
  raw.assessments.pop();
  assert.throws(() => parseVisualReview(JSON.stringify(raw), receipts, { requireImprovementReview: true }), /coverage/);
});
test('configured populated views capture the real cart at desktop and mobile while legacy empty views remain unchanged', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-populated-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pair = await createMatchedPair(base, { fixtureId: PRODUCT_ID }),
    fixture = { root: pair.arms.harness.root };
  await applyReferenceRepair(fixture.root, { fixtureId: PRODUCT_ID });
  const legacy = await registeredProductChecks(fixture.root);
  assert.deepEqual(
    legacy.images.map(i => i.id),
    ['desktop', 'mobile'],
  );
  await writeFile(join(fixture.root, 'chalko.config.json'), JSON.stringify({ visualReview: { views: ids } }));
  const before = await fingerprint(fixture.root),
    capture = await registeredProductChecks(fixture.root);
  assert.deepEqual(
    capture.images.map(i => i.id),
    ids,
  );
  assert.equal(capture.sourceRevision, before);
  assert.equal(await fingerprint(fixture.root), before);
  for (const view of ['desktop', 'mobile']) {
    const populated = capture.states.find(s => s.viewId === view + '-populated');
    assert.equal(populated.state, 'populated');
    assert.equal(populated.observed.quote, 'Total: $30.00');
    assert.match(populated.observed.cart, /Notebook/);
    assert.notEqual(
      capture.images.find(i => i.id === view).sha256,
      capture.images.find(i => i.id === view + '-populated').sha256,
    );
  }
  assert.equal(capture.passed, true);
});

test('registered browser verification executes additive journey assertions instead of treating their presence as proof', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-journeys-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pair = await createMatchedPair(base, { fixtureId: PRODUCT_ID }),
    root = pair.arms.harness.root;
  await applyReferenceRepair(root, { fixtureId: PRODUCT_ID });
  await import('node:fs/promises').then(fs => fs.mkdir(join(root, 'checks/added'), { recursive: true }));
  const plan = {
    schema: 1,
    id: 'quantity-feedback',
    criterion: 'Three notebooks produce a visible $30 total.',
    steps: [
      { action: 'fill', target: { selector: '#quantity' }, value: '3' },
      { action: 'click', target: { selector: '#add' } },
      { action: 'assertText', target: { selector: '#quote' }, expected: 'Total: $31.00' },
    ],
  };
  await writeFile(join(root, 'checks/added/quantity-feedback.journey.json'), JSON.stringify(plan));
  const failed = await registeredProductChecks(root);
  assert.equal(failed.passed, false);
  const result = failed.interactionChecks.find(c => c.id === plan.id);
  assert.ok(result);
  assert.equal(result.passed, false);
  assert.equal(result.steps.at(-1).actual, 'Total: $30.00');
  plan.steps.at(-1).expected = 'Total: $30.00';
  await writeFile(join(root, 'checks/added/quantity-feedback.journey.json'), JSON.stringify(plan));
  const passed = await registeredProductChecks(root);
  assert.equal(passed.passed, true);
  assert.equal(passed.interactionChecks[0].passed, true);
  assert.equal(passed.interactionChecks[0].criterion, plan.criterion);
  const before = await fingerprint(root);
  await registeredProductChecks(root);
  assert.equal(await fingerprint(root), before);
  plan.steps = [{ action: 'evaluate', value: 'throw new Error("untrusted code")' }];
  await writeFile(join(root, 'checks/added/quantity-feedback.journey.json'), JSON.stringify(plan));
  await assert.rejects(() => registeredProductChecks(root), /journey|action/i);
});

test('the stock check reads the available numerator, never the total stock denominator', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-stock-feedback-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pair = await createMatchedPair(base, { fixtureId: PRODUCT_ID }),
    root = pair.arms.harness.root;
  const app = join(root, 'app.js'),
    original = await readFile(app, 'utf8');
  const checkStock = async ({ ordinary, active }) => {
    const feedback = [ordinary, active].map(value => JSON.stringify(value));
    const stockScript = [
      'const stockNote=document.createElement("p");',
      'document.querySelector("main").append(stockNote);',
      'const updateStockNote=()=>{',
      ' stockNote.textContent=document.querySelector("#reservation").value==="active"?' +
        feedback[1] +
        ':' +
        feedback[0] +
        ';',
      '};',
      'updateStockNote();',
      'document.querySelector("#reservation").addEventListener("change",updateStockNote);',
    ];
    await writeFile(app, [original, ...stockScript, ''].join('\n'));
    const report = await registeredProductChecks(root, { fullProduct: true });
    const { output } = report.checks.find(check => check.id === 'rendered-product');
    return JSON.parse(output).checks.find(check => check.id === 'stock-feedback');
  };
  assert.equal((await checkStock({ ordinary: '5 of 5 available', active: '4 of 5 available' })).passed, true);
  assert.equal((await checkStock({ ordinary: '2 of 5 available', active: '4 of 5 available' })).passed, false);
});
