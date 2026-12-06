import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  runTask,
  loadTask,
  saveTask,
  statusReport,
  buildReviewJobs,
  inlineFits,
  INLINE_BUDGET,
} from '../scripts/chalko/harness.mjs';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { unifiedDiff, DELTA_BUDGET } from '../scripts/chalko/review-delta.mjs';
import { gatePolicy, runGate } from '../scripts/chalko/gate.mjs';
import { suppliedPriorFindings } from './support/prior-verdicts.mjs';
// Synthetic reviewers only: these tests exercise scope, prompt and coverage bookkeeping, never provider quality.
const usage = { inputTokens: 10, outputTokens: 5 };
async function repo(t, { extra = 14 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-gate-eff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'TASK.md'), 'CRITERION_MARKER: b() returns 2.\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'tests', command: [process.execPath, '-e', 'process.exit(0)'] }] }),
  );
  await writeFile(
    join(root, 'src/a.mjs'),
    "import {b} from './b.mjs';\nexport const a=()=>b()+1; // IMPORTER_MARKER\n",
  );
  await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>1;\n');
  for (let i = 0; i < extra; i++)
    await writeFile(
      join(root, 'src/m' + i + '.mjs'),
      'export const m' + i + '=' + i + '; // UNRELATED_MARKER_' + i + '\n',
    );
  return root;
}
const options = {
  adapter: 'claude',
  reviewStrategy: 'combined-inline',
  reviewContext: 'inline-small',
  trustChecks: true,
  concurrency: 1,
  maxAgentCalls: 6,
};
const assigned = prompt => JSON.parse(prompt.split('Assigned paths: ')[1].split('\n')[0]);
const finding = (path, title) => ({
  path,
  line: 1,
  title,
  severity: 'high',
  expected: 'correct',
  actual: 'wrong',
  reproduction: ['read ' + path],
  evidence: [path + ':1'],
});
// Clean coverage of whatever was assigned, plus the caller's findings and prior-finding verdicts.
const reviewer =
  (plan, seen = []) =>
  async o => {
    const step = plan[seen.length] ?? {};
    seen.push(o);
    return {
      status: 'completed',
      usage,
      text: JSON.stringify({
        findings: step.findings ?? [],
        reviewedFiles: assigned(o.prompt),
        reviewedCriteria: ['TASK.md'],
        reviewedObjectives: ['source', 'architecture', 'security'],
        ...(step.verdicts ? { priorFindings: step.verdicts } : {}),
        summary: 'synthetic',
      }),
    };
  };
const rerun = async (state, invokeAgent) => {
  state.status = 'pending';
  return runTask(state, { invokeAgent });
};

test('combined-inline keeps one comprehensive scope up to the inline budget and splits above it', async t => {
  const root = await repo(t, { extra: 24 }),
    manifest = await inspectRepository(root);
  assert.ok(manifest.files.length > 24);
  const [job, ...rest] = buildReviewJobs(manifest, '', { strategy: 'combined-inline', reviewContext: 'inline-small' });
  assert.equal(rest.length, 0);
  assert.equal(job.kind, 'comprehensive');
  assert.deepEqual(job.reviewObjectives, ['source', 'architecture', 'security']);
  assert.deepEqual([...job.files].sort(), [...manifest.files].sort());
  assert.ok(job.deltaContext);
  assert.equal(
    buildReviewJobs(manifest, '', { strategy: 'combined-small', reviewContext: 'inline-small' }).at(-1).kind,
    'architecture',
    'combined-small keeps its 24-file limit',
  );
  assert.equal(
    buildReviewJobs(manifest, '', { strategy: 'combined-inline', reviewContext: 'tools' }).at(-1).kind,
    'architecture',
    'medium repositories combine only when the inline transport is selected',
  );
  assert.equal(
    buildReviewJobs({ ...manifest, fileContextBytes: undefined }, '', {
      strategy: 'combined-inline',
      reviewContext: 'inline-small',
    }).at(-1).kind,
    'architecture',
  );
  const atSmallBound = { ...manifest, files: manifest.files.slice(0, 24) };
  assert.equal(
    buildReviewJobs(atSmallBound, '', { strategy: 'combined-small', reviewContext: 'tools' }).at(-1).kind,
    'comprehensive',
    '24 known small files remain eligible',
  );
  const aboveSmallBound = { ...manifest, files: manifest.files.slice(0, 25) };
  assert.equal(
    buildReviewJobs(aboveSmallBound, '', { strategy: 'combined-small', reviewContext: 'tools' }).at(-1).kind,
    'architecture',
    '25 files exceed the small-only policy',
  );
  const many = { ...manifest, files: Array.from({ length: INLINE_BUDGET.files + 1 }, (_, i) => 'f' + i + '.js') };
  many.fileSizes = Object.fromEntries(many.files.map(f => [f, 10]));
  many.fileContextBytes = Object.fromEntries(many.files.map(f => [f, 100]));
  many.fileHashes = Object.fromEntries(many.files.map(f => [f, '0'.repeat(64)]));
  assert.equal(inlineFits(many), false);
  assert.equal(inlineFits({ ...many, files: many.files.slice(0, INLINE_BUDGET.files) }), true);
  assert.equal(inlineFits({ ...many, files: ['f0.js'], fileSizes: { 'f0.js': INLINE_BUDGET.bytes + 1 } }), false);
  assert.equal(
    inlineFits({ ...many, files: ['f0.js', 'f1.js'], fileContextBytes: { 'f0.js': 40000, 'f1.js': 40000 } }),
    false,
    'serialized snapshots must fit the 80,000-byte inline context',
  );
});

test('one combined inline call covers every file and all objectives; missing objectives still fail coverage', async t => {
  const root = await repo(t),
    state = await createTask(root, 'audit', options),
    seen = [];
  await runTask(state, { invokeAgent: reviewer([], seen) });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].purpose, 'inline-review');
  assert.match(seen[0].prompt, /UNRELATED_MARKER_13/);
  assert.match(seen[0].prompt, /IMPORTER_MARKER/);
  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal((await statusReport(state)).reviewedScopes, 1);
  const second = await createTask(await repo(t), 'audit', options);
  await runTask(second, {
    invokeAgent: async o => ({
      status: 'completed',
      usage,
      text: JSON.stringify({ findings: [], reviewedFiles: assigned(o.prompt), reviewedCriteria: ['TASK.md'] }),
    }),
  });
  assert.notEqual(second.status, 'verified');
  assert.match(second.stopReason, /objectives/);
});

test('Codex takes the same tool-free inline route in the gate policy', async t => {
  const root = await repo(t),
    state = await createTask(root, 'audit', { ...options, ...gatePolicy('codex', { trustChecks: true }).task }),
    seen = [];
  await runTask(state, { invokeAgent: reviewer([], seen) });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].adapter, 'codex');
  assert.equal(seen[0].purpose, 'inline-review');
  assert.equal(state.reviews[0].transport.mode, 'inline');
  assert.equal(state.status, 'verified', state.stopReason);
});

test('a later round sends a bounded delta: diff, prior findings, changed files and neighbors, then settles verdicts', async t => {
  const root = await repo(t),
    state = await createTask(root, 'audit', options),
    seen = [];
  await runTask(state, {
    invokeAgent: reviewer(
      [
        {
          findings: [
            {
              ...finding('src/b.mjs', 'b returns 1'),
              evidence: ['src/b.mjs:1', 'the constant is mirrored in src/m7.mjs'],
            },
          ],
        },
      ],
      seen,
    ),
  });
  const first = state.findings.find(f => f.path === 'src/b.mjs');
  assert.equal(first.status, 'open');
  assert.ok(state.reviewDeltaBase);
  assert.ok((await readdir(join(root, '.chalko/review-blobs'))).length >= 15);
  await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>2;\n');
  await rerun(
    state,
    reviewer(
      [
        {},
        {
          findings: [finding('src/a.mjs', 'a double counts')],
          verdicts: [{ id: first.id, status: 'resolved', evidence: 'src/b.mjs:1 now returns 2' }],
        },
      ],
      seen,
    ),
  );
  const delta = seen[1].prompt;
  assert.equal(seen[1].purpose, 'inline-review');
  assert.match(delta, /Delta re-review/);
  assert.match(delta, /-export const b=\(\)=>1;/);
  assert.match(delta, /\+export const b=\(\)=>2;/);
  assert.match(delta, /@@ -1,2 \+1,2 @@/);
  assert.ok(delta.includes(first.id));
  assert.match(delta, /IMPORTER_MARKER/, 'an unchanged importer of the changed file is re-inspected');
  assert.match(delta, /CRITERION_MARKER/);
  assert.doesNotMatch(delta, /UNRELATED_MARKER_3/, 'unrelated unchanged files are not resent');
  assert.deepEqual(
    assigned(delta),
    ['src/a.mjs', 'src/b.mjs', 'src/m7.mjs'],
    'files named in prior finding evidence are re-inspected',
  );
  assert.match(delta, /UNRELATED_MARKER_7/);
  assert.equal(first.status, 'resolved');
  const added = state.findings.find(f => f.path === 'src/a.mjs');
  assert.equal(added.status, 'open');
  const record = state.reviews.at(-1);
  assert.equal(record.transport.mode, 'delta');
  assert.deepEqual(
    suppliedPriorFindings(delta).map(r => r.id),
    record.transport.priorFindings,
    'one resolution context feeds the delta prompt and its settlement',
  );
  assert.deepEqual(
    [...record.reviewedFiles].sort(),
    [...state.reviewJobs[0].files].sort(),
    'carried coverage plus delta coverage spans every current file',
  );
  assert.ok(record.transport.carriedFiles.includes('src/m3.mjs'));
  assert.ok(record.coverageLimits.some(l => /unchanged file\(s\) keep coverage/.test(l)));
  assert.deepEqual(record.findings, [added.id]);
  assert.notEqual(state.status, 'verified');
  await writeFile(join(root, 'src/a.mjs'), "import {b} from './b.mjs';\nexport const a=()=>b(); // IMPORTER_MARKER\n");
  await rerun(
    state,
    reviewer(
      [
        {},
        {},
        {
          verdicts: [
            { id: first.id, status: 'resolved', evidence: 'src/b.mjs:1 still returns 2' },
            { id: added.id, status: 'resolved', evidence: 'src/a.mjs:2 returns b() directly without doubling' },
          ],
        },
      ],
      seen,
    ),
  );
  assert.ok(
    seen[2].prompt.includes(first.id),
    'a previously resolved finding in scope is re-asked, so a restored defect cannot pass silently',
  );
  assert.equal(seen.length, 3);
  assert.equal(added.status, 'resolved');
  assert.equal(state.status, 'verified', state.stopReason);
  const report = await statusReport(state);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(report.reviewedScopes, 1);
  assert.equal(report.metrics.verifiedResolvedFindings, 2);
  assert.ok(Buffer.byteLength(seen[2].prompt) < Buffer.byteLength(seen[0].prompt));
});

test('a delta without a verdict for every prior finding is incomplete coverage, never Verified', async t => {
  const root = await repo(t),
    state = await createTask(root, 'audit', options),
    seen = [];
  await runTask(state, { invokeAgent: reviewer([{ findings: [finding('src/b.mjs', 'b returns 1')] }], seen) });
  await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>2;\n');
  for (const verdicts of [
    [],
    [{ id: 'unknown', status: 'resolved', evidence: 'x' }],
    [{ id: state.findings[0].id, status: 'maybe', evidence: 'x' }],
    undefined,
  ]) {
    await rerun(state, reviewer([{ verdicts }], []));
    assert.equal(state.status, 'blocked');
    assert.match(
      state.stopReason,
      /Incomplete source review: (every assigned prior finding needs an explicit verdict|invalid prior finding verdict)/,
    );
    assert.equal(
      state.reviews.at(-1)?.transport?.mode === 'delta' && state.reviews.at(-1).revision === state.revision,
      false,
      'no delta record is accepted',
    );
    assert.notEqual(state.findings[0].status, 'resolved');
    assert.notEqual((await statusReport(state)).gate.status, 'Verified');
  }
  // A finding reported again stays open even if its verdict claims resolution.
  await rerun(
    state,
    reviewer(
      [
        {
          findings: [finding('src/b.mjs', 'b returns 1')],
          verdicts: [{ id: state.findings[0].id, status: 'resolved', evidence: 'claimed' }],
        },
      ],
      [],
    ),
  );
  assert.equal(state.findings[0].status, 'open');
});

test('large diffs, tampered snapshots, criteria changes and missing bases fall back to a full inline review', async t => {
  const full = p => !/Delta re-review/.test(p) && /UNRELATED_MARKER_3/.test(p);
  {
    const root = await repo(t),
      state = await createTask(root, 'audit', options),
      seen = [];
    await runTask(state, { invokeAgent: reviewer([], seen) });
    await writeFile(
      join(root, 'src/m0.mjs'),
      Array.from({ length: 1800 }, (_, i) => 'export const value' + i + '=' + i + ';').join('\n'),
    );
    await rerun(state, reviewer([], seen));
    assert.ok(full(seen[1].prompt));
    assert.equal(state.reviews.at(-1).transport.deltaFallback, 'diff-over-bound');
    assert.ok(DELTA_BUDGET.diffBytes === 32768);
    assert.equal(state.status, 'verified', state.stopReason);
  }
  {
    const root = await repo(t),
      state = await createTask(root, 'audit', options),
      seen = [];
    await runTask(state, { invokeAgent: reviewer([], seen) });
    const id = state.reviewDeltaBase.fileHashes['src/b.mjs'];
    await writeFile(join(root, '.chalko/review-blobs', id), 'tampered');
    await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>2;\n');
    await rerun(state, reviewer([], seen));
    assert.ok(full(seen[1].prompt));
    assert.equal(state.reviews.at(-1).transport.deltaFallback, 'base-snapshot-missing');
  }
  {
    const root = await repo(t),
      state = await createTask(root, 'audit', options),
      seen = [];
    await runTask(state, { invokeAgent: reviewer([], seen) });
    await writeFile(join(root, 'TASK.md'), 'CRITERION_MARKER: b() returns 3.\n');
    await rerun(state, reviewer([], seen));
    assert.ok(full(seen[1].prompt));
    assert.equal(state.reviews.at(-1).transport.deltaFallback, 'review-context-changed');
  }
  {
    const root = await repo(t),
      state = await createTask(root, 'audit', options),
      seen = [];
    await runTask(state, { invokeAgent: reviewer([], seen) });
    state.options.models = { standard: { model: 'other-model' } };
    await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>2;\n');
    await rerun(state, reviewer([], seen));
    assert.equal(state.reviews.at(-1).transport.deltaFallback, 'reviewer-changed');
  }
});

test('a context request from a delta reviewer falls back once to the full tool review', async t => {
  const root = await repo(t),
    state = await createTask(root, 'audit', options),
    seen = [];
  await runTask(state, { invokeAgent: reviewer([], seen) });
  await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>2;\n');
  let n = 0;
  await rerun(state, async o => {
    seen.push(o);
    if (n++ === 0) {
      assert.match(o.prompt, /Delta re-review/);
      return { status: 'completed', usage, text: '{"needsContext":true,"reason":"Need src/m3.mjs"}' };
    }
    assert.equal(o.purpose, undefined);
    return reviewer([], [])(o);
  });
  assert.equal(n, 2);
  assert.equal(state.reviews.at(-1).transport.mode, 'tools');
  assert.equal(state.status, 'verified', state.stopReason);
});

test('legacy combined-small gate checkpoints still load and switch to combined-inline without a delta base', async t => {
  const root = await repo(t, { extra: 2 }),
    legacy = await createTask(root, 'audit', { ...options, reviewStrategy: 'combined-small' }, { origin: 'gate' });
  delete legacy.reviewDeltaBase;
  await runTask(legacy, { invokeAgent: reviewer([], []) });
  assert.equal(legacy.status, 'needs_review');
  assert.ok(
    (await statusReport(legacy)).gate.reasons.includes('Regression-test criterion lacks current gate evidence'),
  );
  const raw = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  delete raw.reviewDeltaBase;
  await writeFile(join(root, '.chalko/task.json'), JSON.stringify(raw));
  const state = await loadTask(root);
  assert.equal(state.options.reviewStrategy, 'combined-small');
  assert.equal(state.reviewDeltaBase, undefined);
  state.options = { ...state.options, ...gatePolicy('claude', { trustChecks: true }).task };
  await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>2;\n');
  const seen = [];
  await rerun(state, reviewer([], seen));
  assert.equal(seen.length, 1);
  assert.doesNotMatch(seen[0].prompt, /Delta re-review/);
  assert.equal(state.reviews.at(-1).transport.deltaFallback, 'no-base-review');
  assert.equal(state.status, 'needs_review');
  assert.ok((await statusReport(state)).gate.reasons.includes('Regression-test criterion lacks current gate evidence'));
  await saveTask(state);
  assert.ok((await loadTask(root)).reviewDeltaBase.fileHashes['src/b.mjs']);
});

test('gate rounds cost one reviewer call each: full first, delta after the agent edits', async t => {
  const root = await repo(t),
    seen = [];
  const deps = {
    sessionHead: async () => null,
    taskDeps: {
      invokeAgent: async o => {
        seen.push(o);
        return reviewer([{ findings: [finding('src/b.mjs', 'b returns 1')] }], [])(o);
      },
    },
  };
  const stop = active => ({ session_id: 's1', cwd: root, hook_event_name: 'Stop', stop_hook_active: active });
  const one = await runGate({ harness: 'claude', input: stop(false), root, options: { trustChecks: true }, deps });
  assert.equal(one.decision, 'continue');
  assert.equal(seen.length, 1);
  assert.match(one.output.reason, /b returns 1/);
  await writeFile(join(root, 'src/b.mjs'), 'export const b=()=>2;\n');
  const id = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8')).findings[0].id;
  deps.taskDeps.invokeAgent = async o => {
    seen.push(o);
    return reviewer([{ verdicts: [{ id, status: 'resolved', evidence: 'src/b.mjs:1 returns 2' }] }], [])(o);
  };
  const two = await runGate({ harness: 'claude', input: stop(true), root, options: { trustChecks: true }, deps });
  assert.equal(seen.length, 2);
  assert.match(seen[1].prompt, /Delta re-review/);
  assert.equal(two.decision, 'allow');
  assert.equal(two.status, 'Needs review');
  assert.equal(two.kind, 'coverage_unknown', 'the synthetic session deliberately has no Git baseline');
  assert.match(await readFile(join(root, '.chalko/gate-report.md'), 'utf8'), /combined-inline/);
});

test('unified diffs report exact hunks for edits, additions and removals', () => {
  assert.equal(
    unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', 'x.js'),
    '--- a/x.js\n+++ b/x.js\n@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n \n',
  );
  assert.equal(unifiedDiff(null, 'n\n', 'new.js'), '--- /dev/null\n+++ b/new.js\n@@ -0,0 +1,2 @@\n+n\n+\n');
  assert.equal(unifiedDiff('o\n', null, 'old.js'), '--- a/old.js\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-o\n-\n');
  assert.equal(unifiedDiff('same', 'same', 's.js'), '');
  const lines = Array.from({ length: 40 }, (_, i) => 'l' + i),
    edited = [...lines];
  edited[2] = 'X';
  edited[35] = 'Y';
  assert.equal((unifiedDiff(lines.join('\n'), edited.join('\n'), 'two.js').match(/^@@/gm) || []).length, 2);
  assert.equal(
    unifiedDiff(
      Array.from({ length: 3000 }, (_, i) => 'a' + i).join('\n'),
      Array.from({ length: 3000 }, (_, i) => 'b' + i).join('\n'),
      'big.js',
    ),
    null,
  );
});
