import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  DEFAULT_VISUAL_CRITERIA,
  VISUAL_RUBRIC_PRESETS,
  VISUAL_RUBRIC_PRESET_NAMES,
  isStructuralPreset,
  resolveVisualCriteria,
} from '../scripts/chalko/visual-rubrics.mjs';
import {
  isVisualShorthand,
  expandVisualShorthand,
  visualPolicy,
  parseLoggedReview,
} from '../scripts/chalko/visual-phase.mjs';
import {
  parseVisualReview,
  reviewVisualImages,
  VISUAL_DIMENSIONS,
  MAX_STRUCTURAL_FINDINGS,
} from '../scripts/chalko/visual-review.mjs';
import {
  productJourney,
  productJourneyEvidence,
  runProductJourney,
  MAX_JOURNEY_CAPTURES,
} from '../scripts/chalko/product-journeys.mjs';

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
        controller.close();
      },
    }),
  };
}

test('visual rubric presets expose expected defaults and structural contracts', () => {
  assert.deepEqual(VISUAL_RUBRIC_PRESET_NAMES, ['default', 'service-page', 'presentation']);
  assert.equal(VISUAL_RUBRIC_PRESETS.default, DEFAULT_VISUAL_CRITERIA);
  for (const name of ['service-page', 'presentation']) {
    const text = VISUAL_RUBRIC_PRESETS[name];
    assert.ok(text.length > 100 && text.length < 8000);
    assert.match(text, /1-2 highest-impact structural issues/i);
    assert.match(text, /exact screen region/i);
    assert.match(text, /Never flag a color palette or typography choice solely for its aesthetic style/i);
  }
});

test('the default visual review asks for structural findings when the layout obscures the requested task', () => {
  const capture = { packet: '.chalko/captures/ui.json', views: ['desktop', 'mobile'] };
  const { criteria } = visualPolicy(expandVisualShorthand(true, capture));
  assert.match(criteria, /report it as a finding when the visible design obscures a requested primary task/i);
  assert.match(criteria, /screen region, customer requirement, user impact, and proposed structural revision/i);
  assert.match(criteria, /preserve the brief, requested content, and working interactions/i);
});

test('resolveVisualCriteria composes presets with custom criteria and rejects invalid inputs', () => {
  assert.equal(resolveVisualCriteria(), DEFAULT_VISUAL_CRITERIA);
  assert.equal(resolveVisualCriteria({ preset: 'service-page' }), VISUAL_RUBRIC_PRESETS['service-page']);
  assert.equal(resolveVisualCriteria({ criteria: 'Check price alignment.' }), 'Check price alignment.');

  const combined = resolveVisualCriteria({ preset: 'presentation', criteria: 'Slide 2 must show the flow.' });
  assert.ok(combined.startsWith(VISUAL_RUBRIC_PRESETS.presentation));
  assert.ok(combined.includes('Additional project criteria:\nSlide 2 must show the flow.'));

  assert.throws(() => resolveVisualCriteria({ preset: 'non-existent' }), /Unknown visual review preset/);
  assert.throws(() => resolveVisualCriteria({ preset: 123 }), /Unknown visual review preset/);
  assert.throws(() => resolveVisualCriteria({ criteria: '   ' }), /Invalid visual review criteria/);
  assert.throws(() => resolveVisualCriteria({ criteria: 'x'.repeat(8001) }), /exceed 8000 characters/);
});

test('visual-phase shorthand and policy accept preset and reject unknown presets', () => {
  assert.equal(isVisualShorthand({ preset: 'service-page' }), true);
  assert.equal(isVisualShorthand({ preset: 'presentation', criteria: 'Check sequence.' }), true);

  const expanded = expandVisualShorthand(
    { preset: 'service-page' },
    { packet: '.chalko/captures/chalko-ui.json', views: ['root-1440x1000', 'root-390x900'] },
  );
  const policy = visualPolicy(expanded);
  assert.equal(policy.packet, '.chalko/captures/chalko-ui.json');
  assert.deepEqual(policy.views, ['root-1440x1000', 'root-390x900']);
  assert.equal(policy.criteria, VISUAL_RUBRIC_PRESETS['service-page']);

  const direct = visualPolicy({
    packet: '.chalko/captures/ui.json',
    views: ['root-1440x1000'],
    preset: 'presentation',
  });
  assert.equal(direct.criteria, VISUAL_RUBRIC_PRESETS.presentation);

  assert.throws(
    () => visualPolicy({ packet: '.chalko/captures/ui.json', views: ['root-1440x1000'], preset: 'unknown' }),
    /Invalid visual review policy/,
  );
  assert.throws(
    () => visualPolicy({ packet: '.chalko/captures/ui.json', views: ['root-1440x1000'] }),
    /Invalid visual review policy/,
  );
});

test('reviewVisualImages packages api-base64 images and parses clean pass offline', async () => {
  const expectedHash = createHash('sha256').update(VALID_1X1_PNG).digest('hex');
  let capturedRequest = null;

  const result = await reviewVisualImages(
    {
      adapter: 'api',
      model: 'vision-test-model',
      prompt: 'Evaluate the attached screenshot.',
      imageInputs: [{ id: 'root-1440x1000', data: VALID_1X1_PNG, expectedHash }],
    },
    {
      env: { CHALKO_API_BASE_URL: 'https://api.example.test/v1', CHALKO_API_KEY: 'test-key' },
      fetchApi: async (url, init) => {
        capturedRequest = { url, body: JSON.parse(init.body) };
        return jsonResponse({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  reviewedImages: ['root-1440x1000'],
                  assessments: VISUAL_DIMENSIONS.map(dimension => ({
                    imageId: 'root-1440x1000',
                    dimension,
                    status: 'pass',
                    observation: 'Verified cleanly in screenshot.',
                  })),
                  findings: [],
                  improvementReviews: [
                    {
                      imageId: 'root-1440x1000',
                      status: 'reviewed',
                      observation: 'Primary flow, hierarchy, and viewport cohesion inspected.',
                    },
                  ],
                  opportunities: [],
                  summary: 'Screenshot satisfies visual rubric.',
                  limits: ['Static screenshot only.'],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
        });
      },
    },
  );

  assert.equal(capturedRequest.url, 'https://api.example.test/v1/chat/completions');
  const content = capturedRequest.body.messages[0].content;
  assert.equal(Array.isArray(content), true);
  assert.equal(content.length, 2);
  assert.equal(content[0].type, 'text');
  assert.equal(content[1].type, 'image_url');
  assert.ok(content[1].image_url.url.startsWith('data:image/png;base64,'));

  assert.equal(result.status, 'completed');
  assert.equal(result.imageTransport, 'api-base64');
  assert.equal(result.visualReview.status, 'passed');
  assert.equal(result.visualReview.findings.length, 0);
});

test('reviewVisualImages parses structural findings and opportunities over api-base64 offline', async () => {
  const expectedHash = createHash('sha256').update(VALID_1X1_PNG).digest('hex');

  const result = await reviewVisualImages(
    {
      adapter: 'api',
      model: 'vision-test-model',
      prompt: VISUAL_RUBRIC_PRESETS['service-page'],
      imageInputs: [{ id: 'root-1440x1000', data: VALID_1X1_PNG, expectedHash }],
    },
    {
      env: { CHALKO_API_BASE_URL: 'https://api.example.test/v1', CHALKO_API_KEY: 'test-key' },
      fetchApi: async () =>
        jsonResponse({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  reviewedImages: ['root-1440x1000'],
                  assessments: VISUAL_DIMENSIONS.map(dimension => ({
                    imageId: 'root-1440x1000',
                    dimension,
                    status: dimension === 'hierarchy' ? 'finding' : 'pass',
                    observation:
                      dimension === 'hierarchy'
                        ? 'Middle service grid gives equal weight to disconnected cards.'
                        : 'Readable in static view.',
                  })),
                  findings: [
                    {
                      imageId: 'root-1440x1000',
                      dimension: 'hierarchy',
                      severity: 'medium',
                      title: 'Disconnected pricing and booking steps weaken primary decision flow',
                      expected:
                        'Combine service selection, specialist choice, and slot availability into one unified booking flow.',
                      actual:
                        'Middle section repeats identical 3-column cards and separates price inspection from slot selection.',
                      reproduction: ['Inspect middle services section and lower booking form at 1440x1000.'],
                    },
                  ],
                  improvementReviews: [
                    {
                      imageId: 'root-1440x1000',
                      status: 'reviewed',
                      observation: 'Reviewed decision flow and hierarchy pacing.',
                    },
                  ],
                  opportunities: [
                    {
                      imageId: 'root-1440x1000',
                      area: 'visual-design',
                      priority: 'high',
                      title: 'Unify cut selection, barber choice, and time slots into one decision panel',
                      observation: 'Services grid and booking form sit in separate equal-weight sections.',
                      userImpact: 'Visitors may scroll back and forth to match prices with open times.',
                      proposal: 'Place price summary beside interactive slot selection in one workspace.',
                      verification: {
                        method: 'render-check',
                        criterion: 'Service price and booking time appear together in the same section.',
                      },
                      tradeoff: 'Requires condensing repeated promo badges.',
                    },
                  ],
                  summary: 'One structural decision-flow issue identified.',
                  limits: ['Static screenshot only.'],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 150, completion_tokens: 110, total_tokens: 260 },
        }),
    },
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.imageTransport, 'api-base64');
  assert.equal(result.visualReview.status, 'findings');
  assert.equal(result.visualReview.findings.length, 1);
  assert.equal(result.visualReview.opportunities.length, 1);
  assert.equal(result.visualReview.opportunities[0].area, 'visual-design');
});

test('structuralContract keeps the 2 most severe findings and requires 4 evidence fields in parseVisualReview', () => {
  const receipts = [{ id: 'desktop-opening', sha256: 'a'.repeat(64), width: 1440, height: 1000, bytes: 100 }];
  const makeFinding = (dimension, extra = {}) => ({
    imageId: 'desktop-opening',
    dimension,
    severity: 'medium',
    title: 'Equal-weight sections split service comparison from booking',
    expected: 'Combine service selection, specialist choice, and slot availability into one coherent flow.',
    actual: 'Three identical card rows separate pricing from the lower booking form.',
    reproduction: ['Inspect desktop-opening hero and middle service grid.'],
    region: 'Middle service grid and lower booking section',
    criterion: 'Primary decision flow',
    userImpact: 'Visitors must scroll repeatedly to compare prices with available times.',
    structuralRevision:
      'Merge service selection, specialist picker, and live time slots into one two-column workspace.',
    ...extra,
  });
  const makePayload = findings =>
    JSON.stringify({
      reviewedImages: ['desktop-opening'],
      assessments: VISUAL_DIMENSIONS.map(dimension => ({
        imageId: 'desktop-opening',
        dimension,
        status: findings.some(f => f.dimension === dimension) ? 'finding' : 'pass',
        observation: 'Observed in desktop-opening.',
      })),
      findings,
      improvementReviews: [{ imageId: 'desktop-opening', status: 'reviewed', observation: 'Reviewed structure.' }],
      opportunities: [],
      summary: 'Structural contract test.',
      limits: ['Static screenshot only.'],
    });

  assert.equal(MAX_STRUCTURAL_FINDINGS, 2);

  // Valid 2 structural findings with all 4 fields
  const parsed = parseVisualReview(makePayload([makeFinding('hierarchy'), makeFinding('layout')]), receipts, {
    requireImprovementReview: true,
    structuralContract: true,
  });
  assert.equal(parsed.status, 'findings');
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.findings[0].region, 'Middle service grid and lower booking section');
  assert.equal(parsed.findings[0].criterion, 'Primary decision flow');
  assert.ok(parsed.findings[0].userImpact.length > 0);
  assert.ok(parsed.findings[0].structuralRevision.length > 0);

  // More than 2 findings: the review is kept (it used to be voided, so nothing reached the agent); the 2 most severe are sent, in
  // their reported order within a severity, and the rest stay in the record as overflowFindings.
  const over = parseVisualReview(
    makePayload([
      { ...makeFinding('hierarchy'), severity: 'low' },
      { ...makeFinding('layout'), severity: 'medium' },
      { ...makeFinding('typography'), severity: 'high' },
      { ...makeFinding('readability'), severity: 'medium' },
    ]),
    receipts,
    { requireImprovementReview: true, structuralContract: true },
  );
  assert.equal(over.status, 'findings');
  assert.deepEqual(
    over.findings.map(f => f.dimension),
    ['layout', 'typography'],
  );
  assert.deepEqual(
    over.overflowFindings.map(f => f.dimension),
    ['hierarchy', 'readability'],
  );
  assert.equal(over.sharedFindingAssessments.length, 0, 'overflow findings still back their assessments');
  assert.equal(parsed.overflowFindings, undefined);
  // The gate re-reads the logged review and compares it with the saved record. Re-reading without the structural contract kept all
  // findings, so every review with overflow was rejected as differing from its evidence (2026-12-05 slop deck v3, 3/3 pairs).
  const overRaw = {
    text: makePayload([
      { ...makeFinding('hierarchy'), severity: 'low' },
      { ...makeFinding('layout'), severity: 'medium' },
      { ...makeFinding('typography'), severity: 'high' },
    ]),
  };
  const relogged = parseLoggedReview(overRaw, receipts, { structuralContract: true });
  assert.deepEqual(
    relogged,
    parseVisualReview(overRaw.text, receipts, { requireImprovementReview: true, structuralContract: true }),
  );
  assert.equal(relogged.findings.length, 2);
  assert.notDeepEqual(parseLoggedReview(overRaw, receipts), relogged, 'the contract changes the reparse');

  // Rejects missing any of the 4 required evidence fields
  for (const field of ['region', 'criterion', 'userImpact', 'structuralRevision']) {
    const missing = makeFinding('hierarchy');
    delete missing[field];
    assert.throws(
      () =>
        parseVisualReview(makePayload([missing]), receipts, {
          requireImprovementReview: true,
          structuralContract: true,
        }),
      /lacks required evidence fields/,
    );
  }
});

test('visualPolicy enables structuralContract for structural presets and preserves default policy shape', () => {
  assert.equal(isStructuralPreset('service-page'), true);
  assert.equal(isStructuralPreset('presentation'), true);
  assert.equal(isStructuralPreset('default'), false);

  const serviceExpanded = expandVisualShorthand(
    { preset: 'service-page' },
    { packet: '.chalko/captures/chalko-ui.json', views: ['root-1440x1000'] },
  );
  assert.equal(visualPolicy(serviceExpanded).structuralContract, true);

  const defaultExpanded = expandVisualShorthand(true, {
    packet: '.chalko/captures/chalko-ui.json',
    views: ['root-1440x1000'],
  });
  assert.equal(Object.hasOwn(visualPolicy(defaultExpanded), 'structuralContract'), false);

  const optOut = visualPolicy({
    packet: '.chalko/captures/chalko-ui.json',
    views: ['root-1440x1000'],
    preset: 'presentation',
    structuralContract: false,
  });
  assert.equal(Object.hasOwn(optOut, 'structuralContract'), false);
});

test('productJourney validates opt-in capture on assertion steps and runProductJourney invokes onCapture only on pass', async () => {
  assert.equal(MAX_JOURNEY_CAPTURES, 4);

  const valid = productJourney({
    schema: 1,
    id: 'deck-slides',
    criterion: 'Capture slide 4 after advancing from cover.',
    steps: [
      { action: 'press', target: { selector: 'body' }, key: 'ArrowRight' },
      {
        action: 'assertContains',
        target: { selector: '#slideCounter' },
        expected: '2 / 7',
        capture: 'slide-2-middle',
      },
    ],
  });
  assert.equal(valid.steps[1].capture, 'slide-2-middle');

  // Reject capture on non-assertion step
  assert.throws(
    () =>
      productJourney({
        schema: 1,
        id: 'bad-action',
        criterion: 'Cannot capture on click.',
        steps: [
          { action: 'click', target: { selector: '#next' }, capture: 'after-click' },
          { action: 'assertVisible', target: { selector: '#slide' }, expected: true },
        ],
      }),
    /only allowed on assertion steps/,
  );

  // Reject duplicate or invalid capture IDs
  assert.throws(
    () =>
      productJourney({
        schema: 1,
        id: 'dup-capture',
        criterion: 'Duplicate capture IDs rejected.',
        steps: [
          { action: 'assertVisible', target: { selector: '#a' }, expected: true, capture: 'same-id' },
          { action: 'assertVisible', target: { selector: '#b' }, expected: true, capture: 'same-id' },
        ],
      }),
    /Invalid or duplicate product journey capture ID/,
  );

  // Reject > 4 captures
  assert.throws(
    () =>
      productJourney({
        schema: 1,
        id: 'too-many',
        criterion: 'Exceeds max captures.',
        steps: [1, 2, 3, 4, 5].map(n => ({
          action: 'assertVisible',
          target: { selector: '#s' + n },
          expected: true,
          capture: 'cap-' + n,
        })),
      }),
    /exceeds maximum capture count/,
  );

  // Verify runProductJourney invokes onCapture only when assertion passes
  const captured = [];
  const fakePage = {
    route: async () => {},
    unroute: async () => {},
    on: () => {},
    off: () => {},
    goto: async () => {},
    waitForLoadState: async () => {},
    locator: () => ({
      press: async () => {},
      innerText: async () => '2 / 7',
    }),
  };
  const passRun = await runProductJourney(fakePage, 'http://127.0.0.1:4123/', valid, {
    sourceRevision: 'rev-1',
    onCapture: async id => {
      captured.push(id);
    },
  });
  assert.equal(passRun.passed, true);
  assert.deepEqual(captured, ['slide-2-middle']);
  assert.equal(passRun.steps[1].captured, true);
  assert.equal(passRun.steps[1].capture, 'slide-2-middle');
  const verify = () => productJourneyEvidence([valid], [passRun], 'rev-1');
  assert.deepEqual(verify(), [passRun]);
  passRun.steps[1].capture = 'a-different-view';
  assert.throws(verify, /capture/i);
  delete passRun.steps[1].capture;
  assert.deepEqual(verify(), [passRun], 'legacy receipts with only a captured flag still replay');
  const skipped = await runProductJourney(fakePage, 'http://127.0.0.1:4123/', valid, {
    sourceRevision: 'rev-1',
    onCapture: async () => false,
  });
  assert.equal(skipped.steps[1].captured, undefined);
  assert.equal(skipped.steps[1].capture, undefined);

  // Failing assertion must NOT invoke onCapture
  const capturedFail = [];
  const failingPage = {
    ...fakePage,
    locator: () => ({
      press: async () => {},
      innerText: async () => '1 / 7',
    }),
  };
  const failRun = await runProductJourney(failingPage, 'http://127.0.0.1:4123/', valid, {
    sourceRevision: 'rev-1',
    maxJourneyMs: 400,
    onCapture: async id => {
      capturedFail.push(id);
    },
  });
  assert.equal(failRun.passed, false);
  assert.deepEqual(capturedFail, []);
});

test('interaction affordance left unreviewed on a page with no measured controls is not applicable, not incomplete', async () => {
  const { settleVisualReview } = await import('../scripts/chalko/visual-review.mjs');
  const sha = 'a'.repeat(64);
  const review = (unreviewed, { findings = [], improvement = 'complete' } = {}) => ({
    status: 'incomplete',
    findings,
    assessments: [],
    unreviewed,
    improvementReview: { status: improvement },
    imageReceipts: [
      { id: 'page', sha256: sha },
      { id: 'page--s1', sha256: sha },
    ],
  });
  const ia = id => ({ imageId: id, dimension: 'interaction-affordance' });
  const none = { page: { 'controls.checked': 0 } };
  // The page and its section view (which carries no metrics of its own) have no interactive control.
  const settled = settleVisualReview(review([ia('page'), ia('page--s1')]), { metrics: none });
  assert.equal(settled.status, 'passed');
  assert.deepEqual(
    settled.notApplicable.map(n => n.imageId),
    ['page', 'page--s1'],
  );
  assert.deepEqual(settled.unreviewed, []);
  assert.equal(settled.rawStatus, 'incomplete');
  // Findings still count once the gap is not applicable.
  const finding = {
    imageId: 'page',
    dimension: 'hierarchy',
    severity: 'medium',
    title: 'Tone conflicts with the brief',
  };
  assert.equal(settleVisualReview(review([ia('page')], { findings: [finding] }), { metrics: none }).status, 'findings');
  // Still incomplete: controls on the page, no measurement, another unreviewed dimension, or an incomplete improvement review.
  for (const [label, r, metrics] of [
    ['controls measured', review([ia('page')]), { page: { 'controls.checked': 3 } }],
    ['no measurement', review([ia('page')]), {}],
    ['other dimension', review([ia('page'), { imageId: 'page', dimension: 'layout' }]), none],
    ['improvement incomplete', review([ia('page')], { improvement: 'incomplete' }), none],
  ])
    assert.equal(settleVisualReview(r, { metrics }).status, 'incomplete', label);
  // A review incomplete for a reason other than unreviewed dimensions is left alone.
  assert.equal(settleVisualReview(review([]), { metrics: none }).status, 'incomplete');
});
