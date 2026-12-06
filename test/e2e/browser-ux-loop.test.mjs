import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createMatchedPair, applyReferenceRepair } from '../../qa/bench/fixture.mjs';
import { PRODUCT_ID } from '../../qa/bench/product-fixture.mjs';
import { createTask, runTask, statusReport } from '../../scripts/chalko/harness.mjs';
const sha = b => createHash('sha256').update(b).digest('hex');
test('a bounded low-priority UX repair adds a protected declarative journey and requires its actual browser assertion to pass', async t => {
  for (const expected of ['Total: $30.00', 'Total: $31.00']) {
    const base = await mkdtemp(join(tmpdir(), 'chalko-ux-browser-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const pair = await createMatchedPair(base, { fixtureId: PRODUCT_ID }),
      root = pair.arms.harness.root;
    await applyReferenceRepair(root, { fixtureId: PRODUCT_ID });
    const config = JSON.parse(await readFile(join(root, 'chalko.config.json'), 'utf8'));
    config.visualReview.views.push('desktop-populated', 'mobile-populated');
    config.checks.forEach(c => (c.journeys = true));
    await writeFile(join(root, 'chalko.config.json'), JSON.stringify(config));
    await writeFile(
      join(root, 'TASK.md'),
      pair.task +
        '\nAuthorized additive browser assertions: checks/added/*.journey.json; original validation remains immutable.\n',
    );
    const original = await readFile(join(root, 'checks/public.mjs'), 'utf8'),
      state = await createTask(root, 'fix', {
        adapter: 'codex',
        trustChecks: true,
        concurrency: 1,
        repairStrategy: 'native',
        improveUX: true,
        maxIterations: 1,
        maxAgentCalls: 20,
      });
    let id,
      native = 0;
    const criterion = 'Three notebooks produce a visible $30 total.';
    const exists = async () => {
      try {
        await access(join(root, 'checks/added'));
        return true;
      } catch {
        return false;
      }
    };
    await runTask(state, {
      invokeAgent: async o => {
        const usage = { inputTokens: 2, outputTokens: 1 };
        if (o.readOnly === false) {
          native++;
          const f = JSON.parse(o.prompt.split('Fix only these findings: ')[1].split('\n')[0])[0];
          id = f.improvementCheckId;
          assert.equal(f.improvementVerification.criterion, criterion);
          await mkdir(join(root, 'checks/added'), { recursive: true });
          await writeFile(
            join(root, 'checks/added', id + '.journey.json'),
            JSON.stringify({
              schema: 1,
              id,
              criterion,
              steps: [
                { action: 'fill', target: { selector: '#quantity' }, value: '3' },
                { action: 'click', target: { selector: '#add' } },
                { action: 'assertText', target: { selector: '#quote' }, expected },
              ],
            }),
          );
          return {
            status: 'completed',
            usage,
            text: 'Synthetic provider added a data-only assertion; the real host browser must execute it.',
          };
        }
        if (o.purpose === 'visual-review') {
          const imageReceipts = o.imageInputs.map(i => ({
            id: i.id,
            sha256: sha(i.data),
            width: i.data.readUInt32BE(16),
            height: i.data.readUInt32BE(20),
            bytes: i.data.length,
          }));
          return {
            status: 'completed',
            usage,
            imageReceipts,
            imageCleanup: { complete: true },
            text: JSON.stringify({
              reviewedImages: imageReceipts.map(i => i.id),
              assessments: imageReceipts.flatMap(i =>
                ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
                  imageId: i.id,
                  dimension,
                  status: 'pass',
                  observation:
                    'Synthetic reviewer boundary; real pixels are transported but no native visual judgment is claimed.',
                })),
              ),
              findings: [],
              improvementReviews: imageReceipts.map(i => ({
                imageId: i.id,
                status: 'reviewed',
                observation: 'Synthetic improvement proposal coverage only.',
              })),
              opportunities: (await exists())
                ? []
                : [
                    {
                      imageId: 'desktop-populated',
                      area: 'feedback',
                      priority: 'low',
                      title: 'Keep quantity feedback covered by a live regression',
                      observation: 'The populated order shows a total; its update can be regression-protected.',
                      proposal: 'Add one actual browser assertion for quantity feedback.',
                      userImpact: 'Might prevent regressions; no measured benefit.',
                      verification: { method: 'interaction-test', criterion },
                      tradeoff: 'Adds validation work.',
                    },
                  ],
              summary: 'Synthetic policy test, not native model evidence.',
              limits: ['No participant or native-model quality evidence.'],
            }),
          };
        }
        if (o.purpose === 'visual-diagnosis') {
          const issues = JSON.parse(o.prompt.split('Visual findings: ')[1].split('\n')[0]),
            code = await readFile(join(root, 'app.js'), 'utf8'),
            anchor = code.split('\n')[0];
          return {
            status: 'completed',
            usage,
            text: JSON.stringify({
              diagnoses: issues.map(i => ({
                visualFindingId: i.id,
                path: 'app.js',
                line: 1,
                sourceHash: sha(code),
                anchor,
                reason:
                  'The current cart update is grounded in this inspected source; add behavioral regression coverage without changing its contract.',
                reproduction: ['Add three notebooks and read the displayed total'],
                evidence: ['The actual app.js source was read at this boundary.'],
              })),
              unmapped: [],
              reviewedFiles: ['app.js'],
              reviewedCriteria: JSON.parse(o.prompt.split('Required criteria: ')[1].split('\n')[0]),
              summary: 'Synthetic grounded proposal.',
            }),
          };
        }
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            findings: [],
            reviewedFiles: JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
            reviewedCriteria: JSON.parse(o.prompt.split('Required criteria paths: ')[1].split('\n')[0]),
            summary: 'Synthetic source boundary only.',
          }),
        };
      },
    });
    assert.equal(native, 1);
    assert.equal(await readFile(join(root, 'checks/public.mjs'), 'utf8'), original);
    const report = await statusReport(state),
      f = state.findings.find(f => f.improvementId);
    assert.ok(f);
    assert.equal(state.pendingMutation, false);
    if (expected === 'Total: $30.00') {
      assert.equal(report.gate.status, 'Verified', state.stopReason);
      assert.equal(f.status, 'resolved');
      assert.equal(report.metrics.verifiedResolvedFindings, 0);
      const packet = JSON.parse(await readFile(join(root, '.chalko/captures/review.json'), 'utf8'));
      assert.equal(packet.interactionChecks[0].id, id);
      assert.equal(packet.interactionChecks[0].passed, true);
    } else {
      assert.notEqual(report.gate.status, 'Verified');
      assert.notEqual(f.status, 'resolved');
      assert.ok(state.evidence.some(e => e.checkId === 'product-contracts' && e.status === 'failed'));
    }
  }
});
