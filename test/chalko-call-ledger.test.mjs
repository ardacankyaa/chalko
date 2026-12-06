import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
// Every provider call can be traced to its owned files, model/effort route, the context it was given and its
// result; read-only reviews may run in parallel while editing sessions never overlap. Synthetic fixtures only.
test('the call ledger traces each call, and editing sessions run one at a time while reviews run in parallel', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-ledger-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const d of ['a', 'b', 'c']) {
    await mkdir(join(root, d));
    await writeFile(join(root, d, 'm.mjs'), 'export const v=42;\n');
  }
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'contract', command: [process.execPath, '-e', 'process.exit(0)'] }] }),
  );
  const s = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    repairStrategy: 'native',
    reviewStrategy: 'independent',
    concurrency: 3,
    maxAgentCalls: 30,
    maxIterations: 2,
  });
  let editing = 0,
    maxEditing = 0,
    reading = 0,
    maxReading = 0,
    firstReview = true;
  const overlap = Promise.withResolvers();
  await runTask(s, {
    invokeAgent: async o => {
      if (o.readOnly === false) {
        editing++;
        maxEditing = Math.max(maxEditing, editing);
        await new Promise(r => setTimeout(r, 30));
        for (const d of ['a', 'b', 'c']) await writeFile(join(root, d, 'm.mjs'), 'export const v=43;\n');
        editing--;
        return {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0 },
          exitCode: 0,
          text: 'done',
        };
      }
      reading++;
      maxReading = Math.max(maxReading, reading);
      if (reading > 1) overlap.resolve();
      if (firstReview) {
        firstReview = false;
        // A busy runner can take more than 30 ms to dispatch the second review. Wait for its entry.
        let timer;
        try {
          await Promise.race([overlap.promise, new Promise(r => (timer = setTimeout(r, 10000)))]);
        } finally {
          clearTimeout(timer);
        }
      }
      reading--;
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      const broken = [];
      for (const p of paths) if ((await readFile(join(root, p), 'utf8')).includes('42')) broken.push(p);
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 2, outputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0 },
          exitCode: 0,
          text: JSON.stringify({
            findings: broken.map(p => ({
              title: 'Wrong value in ' + p,
              severity: 'high',
              path: p,
              line: 1,
              expected: '43',
              actual: '42',
              reproduction: ['run'],
              evidence: [p + ':1'],
            })),
            reviewedFiles: paths,
            reviewedObjectives: ['source', 'architecture', 'security'],
            summary: 'x',
          }),
        },
        f => broken.includes(f.path),
      );
    },
  });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(maxEditing, 1, 'editing sessions never overlap');
  assert.ok(maxReading > 1, 'read-only reviews ran in parallel');
  const ledger = (await statusReport(s)).calls;
  assert.equal(ledger.length, s.calls, 'one entry per provider call');
  for (const e of ledger) {
    assert.ok(e.job && e.stage && typeof e.readOnly === 'boolean', JSON.stringify(e));
    assert.ok(Array.isArray(e.files) && e.fileCount >= e.files.length, 'owned files');
    assert.ok(e.route && 'model' in e.route && e.route.tier, 'route');
    assert.ok(e.promptBytes > 0, 'context size');
    assert.equal(e.status, 'completed');
    assert.ok(Number.isSafeInteger(e.tokens), JSON.stringify(e) + ' usage ' + JSON.stringify(s.usage).slice(0, 300));
  }
  const repair = ledger.find(e => !e.readOnly);
  assert.equal(repair.stage, 'repair');
  assert.equal(repair.route.tier, 'deep');
  assert.ok(repair.files.length > 0, 'the repair records the files its findings point at');
  assert.ok(
    ledger.some(e => e.readOnly && e.fileCount > 0),
    'a review records its assigned files',
  );
});
