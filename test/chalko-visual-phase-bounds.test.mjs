import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const sha = createHash('sha256').update(png).digest('hex');
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-bounds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const n=1;\n');
  const producer = `import{mkdir,writeFile}from'node:fs/promises';import{createHash}from'node:crypto';import{inspectRepository}from${JSON.stringify(new URL('../scripts/chalko/repository.mjs', import.meta.url).href)};const m=await inspectRepository(process.cwd());await mkdir('.chalko/captures',{recursive:true});await writeFile('.chalko/captures/view.png',Buffer.from(${JSON.stringify(png.toString('base64'))},'base64'));const packet=JSON.stringify({schema:1,revision:m.revision,capturedAt:new Date().toISOString(),views:[{id:'main',path:'.chalko/captures/view.png',sha256:${JSON.stringify(sha)}}]});await writeFile('.chalko/captures/review.json',packet);console.log('CHALKO_CAPTURE_SHA256 '+createHash('sha256').update(packet).digest('hex'));`;
  await writeFile(join(root, 'ui-check.mjs'), producer);
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'ui-check.mjs'] }],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['main'],
        criteria: 'A bounded synthetic pipeline test; no actual design claim.',
      },
    }),
  );
  return createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 8 });
}
function result(o) {
  if (o.purpose !== 'visual-review') {
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'Synthetic source response' }),
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
  return {
    status: 'completed',
    imageCleanup: { complete: true },
    imageReceipts: [{ id: 'main', sha256: sha, width: 1, height: 1, bytes: png.length }],
    usage: { inputTokens: 10, outputTokens: 5 },
    text: JSON.stringify({
      reviewedImages: ['main'],
      improvementReviews: [{ imageId: 'main', status: 'reviewed', observation: 'Synthetic improvement coverage.' }],
      opportunities: [],
      assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
        imageId: 'main',
        dimension,
        status: 'pass',
        observation: 'Synthetic fixture response, not a real visual inspection.',
      })),
      findings: [],
      summary: 'Synthetic pipeline response',
      limits: ['Not a real provider or design observation.'],
    }),
  };
}
test('a real capture subprocess and a separate status process preserve declared visual evidence', async t => {
  const s = await fixture(t);
  await runTask(s, { invokeAgent: async o => result(o) });
  assert.equal(s.status, 'verified');
  assert.equal(s.evidence[0].exitCode, 0);
  const harness = new URL('../scripts/chalko/harness.mjs', import.meta.url).href;
  const code =
    'import{loadTask,statusReport}from ' +
    JSON.stringify(harness) +
    ';const s=await loadTask(' +
    JSON.stringify(s.root) +
    ');const r=await statusReport(s);console.log(JSON.stringify({gate:r.gate.status,visual:r.visualReview.status,calls:r.agentCalls}));';
  const data = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: s.root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
    }),
  );
  assert.deepEqual(data, { gate: 'Verified', visual: 'passed', calls: s.calls });
});
test('source-only call budget cannot silently skip configured visual review', async t => {
  const s = await fixture(t);
  s.options.maxAgentCalls = 2;
  let visuals = 0;
  await runTask(s, {
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') visuals++;
      return result(o);
    },
  });
  assert.equal(visuals, 0);
  assert.equal(s.calls, 2);
  assert.equal(s.status, 'needs_review');
  assert.match(s.stopReason, /budget/i);
  assert.equal((await statusReport(s)).gate.status, 'Needs review');
});
test('unknown capped usage prevents later visual dispatch without inventing zero-token work', async t => {
  const s = await fixture(t);
  s.options.maxTokens = 1000;
  let calls = 0;
  await runTask(s, {
    invokeAgent: async o => {
      calls++;
      return { ...result(o), usage: null };
    },
  });
  assert.equal(calls, 1);
  assert.equal(s.usage.unknownCalls, 1);
  assert.equal(s.status, 'needs_review');
  assert.match(s.stopReason, /budget|unavailable/i);
});
test('a visual transport receipt mismatch retains usage and blocks completion', async t => {
  const s = await fixture(t);
  await runTask(s, {
    invokeAgent: async o => {
      const r = result(o);
      if (o.purpose === 'visual-review') r.imageReceipts[0].sha256 = 'a'.repeat(64);
      return r;
    },
  });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /receipt/i);
  assert.equal(s.calls, 3);
  assert.equal(s.usage.inputTokens, 30);
  assert.equal(s.usage.outputTokens, 15);
});
test('capture timestamp outside the successful command interval is not current evidence', async t => {
  const s = await fixture(t);
  let visuals = 0;
  await runTask(s, {
    executeCheck: async ({ command }) => {
      const startedAt = new Date().toISOString();
      await mkdir(join(s.root, '.chalko/captures'), { recursive: true });
      await writeFile(join(s.root, '.chalko/captures/view.png'), png);
      const captureText = JSON.stringify({
        schema: 1,
        revision: s.revision,
        capturedAt: new Date(0).toISOString(),
        views: [{ id: 'main', path: '.chalko/captures/view.png', sha256: sha }],
      });
      await writeFile(join(s.root, '.chalko/captures/review.json'), captureText);
      return {
        command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output:
          'Old capture fixture' +
          '\n' +
          'CHALKO_CAPTURE_SHA256 ' +
          createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') visuals++;
      return result(o);
    },
  });
  assert.equal(visuals, 0);
  assert.equal(s.status, 'needs_review');
  assert.match(s.stopReason, /capture/i);
});
test('altering the normalized visual result cannot override its saved provider output', async t => {
  const s = await fixture(t);
  await runTask(s, { invokeAgent: async o => result(o) });
  assert.equal(s.status, 'verified');
  s.visualReviews[0].visualReview.summary = 'An altered report that was never returned by the provider';
  assert.equal((await statusReport(s)).gate.status, 'Needs review');
});
