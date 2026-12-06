import test from 'node:test';
import assert from 'node:assert/strict';
import { productJourney, productJourneyEvidence } from '../scripts/chalko/product-journeys.mjs';
import { parseArguments } from '../scripts/chalko.mjs';
const raw = () => ({
  schema: 1,
  id: 'remove-line',
  criterion: 'The row can be removed.',
  steps: [
    { action: 'click', target: { role: 'button', name: 'Remove' } },
    { action: 'assertCount', target: { selector: '#cart button' }, expected: 0 },
  ],
});
const proof = p => ({
  schema: 1,
  id: p.id,
  criterion: p.criterion,
  scenarioHash: p.scenarioHash,
  sourceRevision: 'revision',
  passed: true,
  blockedRequests: [],
  steps: p.steps.map(s => ({
    action: s.action,
    target: s.target,
    passed: true,
    ...(s.expected !== undefined ? { expected: s.expected, actual: s.expected } : {}),
  })),
});
test('UI journey plans reject script, URL, empty assertions and unbounded work before any browser action', () => {
  for (const change of [
    p => p.steps.push({ action: 'evaluate', value: 'arbitrary code' }),
    p => (p.url = 'https://example.com/'),
    p => (p.steps = p.steps.filter(s => s.action === 'click')),
    p => (p.steps = Array(21).fill(p.steps[1])),
    p => (p.steps[0].target = { selector: '#cart', role: 'button', name: 'Remove' }),
    p => (p.steps[1].expected = -1),
  ]) {
    const p = raw();
    change(p);
    assert.throws(() => productJourney(p), /journey/i);
  }
  assert.equal(productJourney(raw()).steps.length, 2);
});
test('a labeled pass cannot override a stale, foreign, changed or contradictory actual interaction receipt', () => {
  const p = productJourney(raw()),
    valid = proof(p);
  assert.equal(productJourneyEvidence([p], [valid], 'revision')[0].passed, true);
  for (const change of [
    r => (r.sourceRevision = 'old'),
    r => (r.id = 'foreign'),
    r => (r.criterion = 'Another task'),
    r => (r.scenarioHash = 'b'.repeat(64)),
    r => (r.steps[1].actual = 2),
    r => (r.steps[1].expected = 1),
    r => (r.steps[0].target = { selector: '#clear' }),
    r => r.steps.pop(),
  ]) {
    const r = structuredClone(valid);
    change(r);
    assert.throws(() => productJourneyEvidence([p], [r], 'revision'), /evidence|assertion|expectation|completion/i);
  }
  const failed = structuredClone(valid);
  failed.steps[1].actual = 2;
  failed.steps[1].passed = false;
  failed.passed = false;
  assert.equal(productJourneyEvidence([p], [failed], 'revision')[0].passed, false);
});
test('explicit UX execution policy is available for fix/resume and rejected on a read-only audit command', () => {
  assert.equal(parseArguments(['fix', '.', '--improve-ux']).options.improveUX, true);
  assert.equal(parseArguments(['resume', '.', '--improve-ux']).options.improveUX, true);
  assert.throws(() => parseArguments(['audit', '.', '--improve-ux']), /fix or resume/);
});

test('explicit UX work fails before dispatch if the visual scope is missing', async t => {
  const fs = await import('node:fs/promises'),
    path = await import('node:path'),
    os = await import('node:os');
  const { createTask, runTask, statusReport } = await import('../scripts/chalko/harness.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chalko-ux-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'app.js'), 'export const value=1;\n');
  await assert.rejects(() => createTask(root, 'fix', { improveUX: true }), /visualReview configured/);
  const state = await createTask(root, 'fix');
  state.options.improveUX = true;
  await runTask(state, { invokeAgent: async () => assert.fail('No model dispatch without a visual scope') });
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /visualReview configured/);
  const report = await statusReport(state);
  assert.ok(report.gate.reasons.some(reason => reason.includes('visualReview configured')));
});
test('declarative journeys require a consuming check and become immutable validation inputs', async t => {
  const fs = await import('node:fs/promises'),
    path = await import('node:path'),
    os = await import('node:os');
  const { createTask } = await import('../scripts/chalko/harness.mjs'),
    { protectedValidationFiles } = await import('../scripts/chalko/protection.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chalko-journey-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'checks/added'), { recursive: true });
  await fs.writeFile(path.join(root, 'app.js'), 'export const value=1;\n');
  await fs.writeFile(path.join(root, 'checks/added/remove-line.journey.json'), JSON.stringify(raw()));
  const config = { checks: [{ id: 'local-validator', command: [process.execPath, '-e', 'process.exit(0)'] }] };
  await fs.writeFile(path.join(root, 'chalko.config.json'), JSON.stringify(config));
  await assert.rejects(() => createTask(root, 'audit', { trustChecks: true }), /consuming validation check/);
  config.checks[0].journeys = true;
  await fs.writeFile(path.join(root, 'chalko.config.json'), JSON.stringify(config));
  const state = await createTask(root, 'audit', { trustChecks: true });
  assert.ok((await protectedValidationFiles(state.manifest)).includes('checks/added/remove-line.journey.json'));
});

test('declared journey coverage cannot be satisfied by omitting missing receipts', () => {
  const p = productJourney(raw()),
    other = productJourney({ ...raw(), id: 'other' });
  assert.throws(() => productJourneyEvidence([p], undefined, 'revision'), /missing|incomplete|coverage/i);
  assert.throws(() => productJourneyEvidence([p], [], 'revision'), /missing|incomplete|coverage/i);
  assert.throws(() => productJourneyEvidence([p, other], [proof(p)], 'revision'), /missing|incomplete|coverage/i);
  assert.deepEqual(productJourneyEvidence([], undefined, 'revision'), []);
});
