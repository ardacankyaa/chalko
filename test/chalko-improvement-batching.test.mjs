import test from 'node:test';
import assert from 'node:assert/strict';
import {
  eligibleImprovements,
  improvementRepairEvidence,
  improvementStillProposed,
} from '../scripts/chalko/improvement-policy.mjs';
const candidate = (title, priority = 'low', method = 'render-check') => ({
  id: title,
  imageId: 'desktop',
  area: 'feedback',
  priority,
  title,
  observation: 'Current visible task friction.',
  proposal: 'A bounded correction.',
  userImpact: 'An unproven hypothesis.',
  verification: { method, criterion: 'Observe the specified result.' },
  tradeoff: 'Additional UI.',
});
test('explicit UX opt-in batches all locally testable priorities instead of deferring low items into later review cycles', () => {
  const opportunities = [
    candidate('First', 'high'),
    candidate('Second', 'medium'),
    candidate('Third'),
    candidate('Fourth', 'low', 'interaction-test'),
    candidate('Needs participants', 'low', 'user-study'),
  ];
  const review = { opportunities },
    visual = { status: 'passed', record: { scopeHash: 'current' }, review };
  assert.deepEqual(
    eligibleImprovements(review).map(o => o.id),
    ['First', 'Second', 'Third', 'Fourth'],
  );
  for (const mode of ['audit', 'fix']) {
    const state = { mode, options: { improveUX: true }, manifest: { checks: [{ journeys: true }] } },
      result = improvementRepairEvidence(state, visual);
    if (mode === 'audit') assert.equal(result, visual);
    else assert.equal(result.review.findings.length, 4);
  }
  assert.equal(improvementRepairEvidence({ mode: 'fix', options: { improveUX: false } }, visual), visual);
  const withoutJourneys = improvementRepairEvidence(
    { mode: 'fix', options: { improveUX: true }, manifest: { checks: [] } },
    visual,
  );
  assert.equal(withoutJourneys.review.findings.length, 3);
  assert.ok(withoutJourneys.review.findings.every(f => f.verification.method === 'render-check'));
});
test('a still-observed opportunity cannot resolve solely because a fresh reviewer lowers its priority', () => {
  const first = candidate('Persisting friction', 'medium'),
    visual = { status: 'passed', record: {}, review: { opportunities: [first] } },
    state = { mode: 'fix', options: { improveUX: true }, manifest: { checks: [] } };
  const finding = improvementRepairEvidence(state, visual).review.findings[0];
  assert.equal(improvementStillProposed(finding, { opportunities: [{ ...first, priority: 'low' }] }), true);
  assert.equal(improvementStillProposed(finding, { opportunities: [] }), false);
});

test('current demonstrated visual defects and authorized opportunities share a diagnosis without changing the review', () => {
  const state = { mode: 'fix', options: { improveUX: true }, manifest: { checks: [{ journeys: true }] } };
  const defect = { imageId: 'desktop', title: 'Confirmed overlap', dimension: 'layout', severity: 'medium' };
  const improvement = candidate('Make feedback specific', 'medium', 'interaction-test');
  const visual = {
    status: 'findings',
    record: { scopeHash: 'current' },
    review: { findings: [defect], opportunities: [improvement] },
  };
  const merged = improvementRepairEvidence(state, visual);
  assert.equal(merged.status, 'findings');
  assert.equal(merged.improvementExperiment, true);
  assert.deepEqual(
    merged.review.findings.map(f => [f.title, f.improvementId ?? null]),
    [
      [defect.title, null],
      [improvement.title, improvement.id],
    ],
  );
  assert.deepEqual(visual.review.findings, [defect]);
  const partial = { ...visual, status: 'incomplete' };
  assert.equal(improvementRepairEvidence(state, partial), partial);
});

// A repair builds the opportunities of the first review; a passing follow-up review that proposes new ones would force another
// full repair. The first review sets the scope.
test('the first fix-mode review sets the authorized improvements; later proposals are reported, not repaired', async () => {
  const { improvementScope } = await import('../scripts/chalko/improvement-policy.mjs');
  const state = {
    mode: 'fix',
    options: { improveUX: true },
    manifest: { checks: [], visualReview: { views: ['desktop'] } },
  };
  const first = [candidate('Group rows', 'high'), candidate('Show stock', 'medium')],
    firstVisual = { status: 'passed', record: {}, review: { opportunities: first } };
  assert.equal(
    improvementRepairEvidence(state, firstVisual).review.findings.length,
    2,
    'the first review authorizes its opportunities',
  );
  const later = [candidate('Show subtotals'), candidate('Reduce by one', 'medium')],
    followUp = { status: 'passed', record: {}, review: { opportunities: later } };
  assert.equal(
    improvementRepairEvidence(state, followUp),
    followUp,
    'new proposals after the first review start no repair',
  );
  assert.deepEqual(improvementScope(state, followUp.review).authorized, []);
  assert.deepEqual(
    improvementScope(state, followUp.review).later.map(o => o.id),
    ['Show subtotals', 'Reduce by one'],
  );
  assert.deepEqual(
    state.improvementScope.later.map(o => o.title),
    ['Show subtotals', 'Reduce by one'],
    'later proposals stay visible for a person',
  );
  // An authorized opportunity the repair did not achieve is still repaired.
  const missed = {
    status: 'passed',
    record: {},
    review: { opportunities: [{ ...first[1], priority: 'low' }, ...later] },
  };
  assert.deepEqual(
    improvementRepairEvidence(state, missed).review.findings.map(f => f.title),
    ['Show stock'],
  );
  // A changed visual policy starts a new scope.
  const changed = { ...state, manifest: { ...state.manifest, visualReview: { views: ['desktop', 'mobile'] } } };
  assert.equal(improvementRepairEvidence(changed, followUp).review.findings.length, 2);
  // Without a recorded scope every eligible opportunity still counts, as before.
  assert.equal(improvementScope({ ...state, improvementScope: undefined }, followUp.review).authorized.length, 2);
});
test('the evidence reason counts only authorized improvements once a scope is recorded', async () => {
  const { verificationGate } = await import('../scripts/chalko/evidence.mjs');
  const { improvementScope } = await import('../scripts/chalko/improvement-policy.mjs');
  const reason = 'Authorized UX improvements remain without a clean current follow-up review';
  const later = [candidate('Show subtotals'), candidate('Reduce by one', 'medium')];
  const state = () => ({
    mode: 'fix',
    options: { improveUX: true },
    revision: 'r',
    manifest: { files: ['app.mjs'], stack: [], checks: [], visualReview: { views: ['desktop'] } },
    evidence: [],
    findings: [],
    reviews: [],
    reviewJobs: [],
    visualReviews: [{ revision: 'r', visualReview: { status: 'passed', opportunities: later } }],
  });
  assert.ok(
    verificationGate(state(), 'r').reasons.includes(reason),
    'without a recorded scope every eligible opportunity is authorized',
  );
  const recorded = state();
  improvementScope(recorded, { opportunities: [] }, { record: true });
  assert.deepEqual(improvementScope(recorded, { opportunities: later }).authorized, []);
  assert.ok(
    !verificationGate(recorded, 'r').reasons.includes(reason),
    'proposals outside the recorded scope do not hold the gate',
  );
});
// Proposals from a follow-up review go to repair in one polish round, and only when a later round remains to fix what they
// introduce. Later rounds fix defects and finish authorized work without adding proposals.
test('one polish round adds proposals after the first review; later rounds only stabilize', async () => {
  const { improvementScope } = await import('../scripts/chalko/improvement-policy.mjs');
  const state = {
    mode: 'fix',
    revision: 'r1',
    iterations: 0,
    options: { improveUX: true, maxIterations: 4 },
    manifest: { checks: [], visualReview: { views: ['mobile'] } },
  };
  const first = [candidate('Group rows', 'high')];
  assert.equal(
    improvementRepairEvidence(state, { status: 'passed', record: {}, review: { opportunities: first } }).review.findings
      .length,
    1,
  );
  const second = [candidate('Give the cart rows more room')];
  const same = { status: 'passed', record: {}, review: { opportunities: second } };
  assert.equal(improvementRepairEvidence(state, same), same, 'the same revision re-evaluated adds nothing');
  Object.assign(state, { revision: 'r2', iterations: 1 });
  assert.deepEqual(
    improvementRepairEvidence(state, {
      status: 'passed',
      record: {},
      review: { opportunities: second },
    }).review.findings.map(f => f.title),
    ['Give the cart rows more room'],
  );
  const third = [candidate('Style Remove as a secondary action')];
  Object.assign(state, { revision: 'r3', iterations: 2 });
  const thirdReview = { status: 'passed', record: {}, review: { opportunities: third } };
  assert.equal(improvementRepairEvidence(state, thirdReview), thirdReview, 'the one polish round is used');
  const fourth = [candidate('Name each Reduce button')];
  Object.assign(state, { revision: 'r4', iterations: 3 });
  const last = { status: 'passed', record: {}, review: { opportunities: fourth } };
  assert.equal(
    improvementRepairEvidence(state, last),
    last,
    'only the last round remains, and it is kept for defects and authorized work',
  );
  assert.deepEqual(
    improvementScope(state, { opportunities: fourth }).later.map(o => o.id),
    ['Name each Reduce button'],
  );
  assert.deepEqual(
    improvementScope(state, { opportunities: [...second, ...fourth] }).authorized.map(o => o.id),
    ['Give the cart rows more room'],
    'an authorized proposal stays authorized until achieved',
  );
  assert.ok(state.improvementScope.later.some(o => o.title === 'Name each Reduce button'));
});
// Each authorized interaction improvement needs its own journey file. Only as many improvements as fit within the eight-journey
// limit are authorized; the rest go to a person.
test('interaction improvements are authorized only while the journey limit leaves room', async () => {
  const { improvementScope } = await import('../scripts/chalko/improvement-policy.mjs');
  const { MAX_PRODUCT_JOURNEYS } = await import('../scripts/chalko/product-journeys.mjs');
  assert.equal(MAX_PRODUCT_JOURNEYS, 8);
  const many = n => Array.from({ length: n }, (_, i) => candidate('Journey ' + i, 'low', 'interaction-test'));
  const state = {
    mode: 'fix',
    revision: 'r1',
    iterations: 0,
    options: { improveUX: true, maxIterations: 4 },
    manifest: { checks: [{ journeys: true }], files: ['app.js'], visualReview: { views: ['m'] } },
  };
  const first = improvementRepairEvidence(state, {
    status: 'passed',
    record: {},
    review: { opportunities: [...many(10), candidate('Static fix')] },
  });
  assert.equal(first.review.findings.filter(f => f.verification.method === 'interaction-test').length, 8);
  assert.ok(
    first.review.findings.some(f => f.title === 'Static fix'),
    'render-checked proposals need no journey',
  );
  assert.deepEqual(
    state.improvementScope.later.map(o => o.title),
    ['Journey 8', 'Journey 9'],
  );
  Object.assign(state, { revision: 'r2', iterations: 1 });
  const more = [candidate('Another journey', 'low', 'interaction-test')];
  assert.deepEqual(improvementScope(state, { opportunities: more }, { record: true }).authorized, [], 'no room left');
  const taken = {
    mode: 'fix',
    revision: 'r1',
    iterations: 0,
    options: { improveUX: true, maxIterations: 4 },
    manifest: {
      checks: [{ journeys: true }],
      files: ['checks/added/a.journey.json', 'checks/added/b.journey.json', 'checks/added/c.journey.json'],
      visualReview: { views: ['m'] },
    },
  };
  assert.equal(
    improvementScope(taken, { opportunities: many(10) }, { record: true }).authorized.length,
    5,
    'existing journeys count',
  );
});
