import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  ),
  sha = b => createHash('sha256').update(b).digest('hex');
test('authorized UX and source repairs share one grounded batch and still require fresh final review', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-merged-ux-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;export const hint=false;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['desktop'],
        criteria: 'Show the correct answer and a visible helpful hint.',
      },
    }),
  );
  const state = await createTask(root, 'fix', {
      adapter: 'codex',
      reviewStrategy: 'combined-small',
      repairStrategy: 'native',
      improveUX: true,
      trustChecks: true,
      concurrency: 1,
      maxIterations: 1,
      maxAgentCalls: 10,
    }),
    order = [];
  let batch,
    checks = 0;
  await runTask(state, {
    executeCheck: async o => {
      checks++;
      const startedAt = new Date().toISOString();
      await mkdir(join(root, '.chalko/captures'), { recursive: true });
      await writeFile(join(root, '.chalko/captures/desktop.png'), png);
      const captureText = JSON.stringify({
        schema: 1,
        revision: state.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desktop', path: '.chalko/captures/desktop.png', sha256: sha(png) }],
      });
      await writeFile(join(root, '.chalko/captures/review.json'), captureText);
      return {
        status: 'passed',
        exitCode: 0,
        command: o.command,
        startedAt,
        finishedAt: new Date().toISOString(),
        output:
          'Synthetic captured-pixel boundary; not visual-quality evidence.' +
          '\n' +
          'CHALKO_CAPTURE_SHA256 ' +
          createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      const usage = { inputTokens: 2, outputTokens: 1 },
        code = await readFile(join(root, 'app.js'), 'utf8');
      if (!o.readOnly) {
        order.push('repair');
        batch = JSON.parse(o.prompt.split('Fix only these findings: ')[1].split('\n')[0]);
        await writeFile(join(root, 'app.js'), 'export const answer=43;export const hint=true;\n');
        return { status: 'completed', usage, text: 'Synthetic repairs only.' };
      }
      if (o.purpose === 'visual-diagnosis') {
        order.push('diagnosis');
        const issues = JSON.parse(o.prompt.split('Visual findings: ')[1].split('\n')[0]);
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            diagnoses: issues.map(i => ({
              visualFindingId: i.id,
              path: 'app.js',
              line: 1,
              sourceHash: sha(code),
              anchor: 'export const hint=false;',
              reason: 'Current source explicitly disables the proposed hint.',
              reproduction: ['Inspect app.js'],
              evidence: ['Exact inspected source flag is false.'],
            })),
            unmapped: [],
            reviewedFiles: ['app.js'],
            reviewedCriteria: [],
            summary: 'Synthetic source-grounded proposal.',
          }),
        };
      }
      if (o.purpose === 'visual-review') {
        order.push('visual');
        const receipts = o.imageInputs.map(i => ({
          id: i.id,
          sha256: sha(i.data),
          width: 1,
          height: 1,
          bytes: i.data.length,
        }));
        return {
          status: 'completed',
          usage,
          imageReceipts: receipts,
          imageCleanup: { complete: true },
          text: JSON.stringify({
            reviewedImages: ['desktop'],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({
                imageId: 'desktop',
                dimension,
                status: 'pass',
                observation: 'Synthetic reviewer boundary only.',
              }),
            ),
            findings: [],
            improvementReviews: [{ imageId: 'desktop', status: 'reviewed', observation: 'Synthetic hint inspection.' }],
            opportunities: code.includes('hint=false')
              ? [
                  {
                    imageId: 'desktop',
                    area: 'feedback',
                    priority: 'medium',
                    title: 'Make the hint visible',
                    observation: 'Hint is not visible in this synthetic view.',
                    userImpact: 'Hypothesized clarity, unmeasured.',
                    proposal: 'Enable the visible hint.',
                    verification: { method: 'render-check', criterion: 'The declared view shows the hint.' },
                    tradeoff: 'Adds visible content.',
                  },
                ]
              : [],
            summary: 'Synthetic scheduling test, not native quality evidence.',
            limits: ['No actual browser or native-model judgment.'],
          }),
        };
      }
      order.push('source');
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          usage,
          text: JSON.stringify({
            reviewedFiles: files,
            reviewedCriteria: [],
            reviewedObjectives: ['source', 'architecture', 'security'],
            findings: code.includes('answer=42')
              ? [
                  {
                    title: 'Wrong answer',
                    severity: 'high',
                    path: 'app.js',
                    line: 1,
                    expected: '43',
                    actual: '42',
                    reproduction: ['Read app.js'],
                    evidence: ['The source exports42.'],
                  },
                ]
              : [],
          }),
        },
        () => code.includes('answer=42'),
      );
    },
  });
  assert.ok(batch.some(f => f.title === 'Wrong answer'));
  assert.ok(
    batch.some(f => f.origin === 'visual' && f.improvementId),
    'The same repair must include a current grounded UX candidate',
  );
  assert.deepEqual(
    order,
    ['source', 'visual', 'visual', 'diagnosis', 'repair', 'source', 'visual', 'visual'],
    'two independent visual reviewers per review of an authorized UX task',
  );
  assert.equal(checks, 2, 'Final checks rerun after mutation');
  assert.equal(state.iterations, 1);
  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal((await statusReport(state)).gate.status, 'Verified');
  assert.ok(state.findings.every(f => f.status === 'resolved'));
});
