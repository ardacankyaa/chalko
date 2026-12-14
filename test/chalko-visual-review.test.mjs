import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVisualReview, settleVisualReview, VISUAL_DIMENSIONS } from '../scripts/chalko/visual-review.mjs';
const images = [
  { id: 'reference', sha256: 'a'.repeat(64), width: 600, height: 320, bytes: 100 },
  { id: 'candidate', sha256: 'b'.repeat(64), width: 600, height: 320, bytes: 100 },
];
const report = () => ({
  reviewedImages: ['reference', 'candidate'],
  assessments: images.flatMap(i =>
    ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
      imageId: i.id,
      dimension,
      status: 'pass',
      observation: 'Observed in the supplied screenshot.',
    })),
  ),
  findings: [],
  summary: 'Both static views inspected.',
  limits: ['Live interaction and backend behavior were not inspected.'],
});
test('complete static-image coverage is distinct from runtime and backend verification', () => {
  const result = parseVisualReview(JSON.stringify(report()), images);
  assert.equal(result.status, 'passed');
  assert.equal(result.assessments.length, 10);
  assert.deepEqual(VISUAL_DIMENSIONS, ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance']);
  assert.equal(result.limits.length, 1);
});
test('missing, duplicate and foreign image/dimension coverage cannot become a completed visual review', () => {
  const values = [];
  let r = report();
  r.reviewedImages.pop();
  values.push(r);
  r = report();
  r.assessments.pop();
  values.push(r);
  r = report();
  r.assessments[9] = { ...r.assessments[8] };
  values.push(r);
  r = report();
  r.assessments[0].imageId = 'unknown';
  values.push(r);
  r = report();
  r.assessments[0].dimension = 'all-quality';
  values.push(r);
  for (const value of values) assert.throws(() => parseVisualReview(JSON.stringify(value), images));
});
test('unreviewed dimensions remain incomplete even when every image was mentioned', () => {
  const r = report();
  r.assessments[0].status = 'unreviewed';
  r.assessments[0].observation = 'The supplied crop hides this region.';
  const result = parseVisualReview(JSON.stringify(r), images);
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.unreviewed, [{ imageId: 'reference', dimension: 'layout' }]);
});
test('a demonstrated image finding cannot be presented as a clean pass', () => {
  const r = report();
  r.assessments[5].status = 'finding';
  r.findings = [
    {
      imageId: 'candidate',
      dimension: 'layout',
      severity: 'medium',
      title: 'Actions overlap',
      expected: 'Two distinct action targets',
      actual: 'The second action covers the first',
      reproduction: ['Inspect the candidate image action row'],
    },
  ];
  const result = parseVisualReview(JSON.stringify(r), images);
  assert.equal(result.status, 'findings');
  assert.equal(result.findings.length, 1);
  // A "pass" or "unreviewed" mark that contradicts a reported finding is read as a finding, never as a pass.
  for (const mark of ['pass', 'unreviewed']) {
    r.assessments[5].status = mark;
    const read = parseVisualReview(JSON.stringify(r), images);
    assert.equal(read.status, 'findings');
    assert.equal(read.assessments[5].status, 'finding');
    assert.match(read.assessments[5].observation, new RegExp('Marked ' + mark + ' while reporting a finding'));
  }
  r.findings[0].dimension = 'all-quality';
  assert.throws(() => parseVisualReview(JSON.stringify(r), images), /Contradictory or invalid visual finding/);
});
test('one deduplicated image defect may affect several assessed dimensions without being repeated as three defects', () => {
  const r = report();
  for (const index of [5, 8, 9]) r.assessments[index].status = 'finding';
  r.findings = [
    {
      imageId: 'candidate',
      dimension: 'layout',
      severity: 'high',
      title: 'Action overlap',
      expected: 'Separate visible controls',
      actual: 'One control overlaps another and hides its label',
      reproduction: ['Inspect the candidate action row'],
    },
  ];
  const result = parseVisualReview(JSON.stringify(r), images);
  assert.equal(result.status, 'findings');
  assert.equal(result.findings.length, 1);
  assert.equal(result.assessments.filter(a => a.status === 'finding').length, 3);
});
test('a defect in a different image cannot substantiate an otherwise unsupported negative assessment', () => {
  const r = report();
  r.assessments[0].status = 'finding';
  r.assessments[5].status = 'finding';
  r.findings = [
    {
      imageId: 'candidate',
      dimension: 'layout',
      severity: 'high',
      title: 'Action overlap',
      expected: 'Separate controls',
      actual: 'Controls overlap',
      reproduction: ['Inspect candidate'],
    },
  ];
  assert.throws(() => parseVisualReview(JSON.stringify(r), images), /evidence/i);
});
test('a finding marker without evidence, malformed JSON or a missing receipt cannot certify visual coverage', () => {
  const r = report();
  r.assessments[0].status = 'finding';
  assert.throws(() => parseVisualReview(JSON.stringify(r), images));
  assert.throws(() => parseVisualReview('All images are fine', images));
  assert.throws(() => parseVisualReview(JSON.stringify(report()), []));
});

test('Polish retains an unresolved obstruction when measurements dismiss the top two findings', () => {
  const r = report();
  r.improvementReviews = images.map(({ id }) => ({
    imageId: id,
    status: 'reviewed',
    task: 'Identify paid items',
    outcome: 'obstructed',
    observation: 'Payment confirmation is hard to locate.',
  }));
  r.opportunities = [];
  r.findings = [...images, images[1]].map(({ id }, i) => ({
    imageId: id,
    dimension: i < 2 ? 'layout' : 'interaction-affordance',
    severity: i < 2 ? 'high' : 'medium',
    title: i < 2 ? 'Horizontal overflow' : 'Missing paid marker',
    region: 'Payment details',
    criterion: 'Show the paid items',
    expected: 'Payment visible',
    actual: 'Paid status is missing',
    userImpact: 'Duplicate payment',
    reproduction: ['Pay for tea'],
    structuralRevision: 'Show payment status beside the item',
  }));
  const review = parseVisualReview(JSON.stringify(r), images, { polish: true });
  const metrics = Object.fromEntries(images.map(({ id }) => [id, { 'overflow.horizontal': 0 }]));
  const settled = settleVisualReview(review, { metrics, polish: true });
  assert.equal(settled.status, 'findings');
  assert.deepEqual(
    settled.findings.map(f => f.title),
    ['Missing paid marker'],
  );
  assert.equal(settled.setAside.length, 2);
});

test('Polish requires a task outcome for each reviewed image and evidence for any obstacle', () => {
  const r = {
    ...report(),
    opportunities: [],
    improvementReviews: images.map(i => ({
      imageId: i.id,
      status: 'reviewed',
      observation: 'The line lists the paid item and outstanding amount.',
      task: 'Identify the remaining balance',
      outcome: 'clear',
    })),
  };
  const parse = () => parseVisualReview(JSON.stringify(r), images, { polish: true });
  assert.equal(parse().improvementReview.reviews[0].outcome, 'clear');
  delete r.improvementReviews[0].task;
  assert.throws(parse, /Polish/);
  r.improvementReviews[0].task = 'Check payment';
  r.improvementReviews[0].outcome = 'obstructed';
  assert.throws(parse, /Polish/);
  r.improvementReviews[0] = {
    imageId: 'reference',
    status: 'unreviewed',
    observation: 'The supplied pixels do not establish audio quality.',
  };
  assert.equal(parse().status, 'incomplete');
  r.improvementReviews = [];
  assert.equal(parse().status, 'incomplete');
});
