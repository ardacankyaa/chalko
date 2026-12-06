import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reviewResolutionContext,
  reviewResolutionPrompt,
  settleReview,
  settleReviewFindings,
  applyReviewVerdicts,
  RESOLUTION_LIMITS,
  restatedFindings,
} from '../scripts/chalko/review-resolution.mjs';
import { createTask, runTask, statusReport, repairPromptBatch } from '../scripts/chalko/harness.mjs';
import { suppliedPriorFindings } from './support/prior-verdicts.mjs';
// Unit coverage of the one verdict contract shared by full and delta reviews; synthetic records, no provider calls.
const f = (id, path, line = 1, o = {}) => ({
  id,
  path,
  line,
  severity: 'medium',
  status: 'open',
  title: 't ' + id,
  expected: 'e',
  actual: 'a',
  jobId: 'j',
  ...o,
});
const job = { id: 'j', scopeHash: 'h', files: ['a.mjs', 'b.mjs', 'c.mjs'], criteriaFiles: ['TASK.md'] };
const state = () => ({
  revision: 'r2',
  findings: [
    f('fa', 'a.mjs'),
    f('fb', 'b.mjs', 2, { status: 'resolved' }),
    f('check:x', 'a.mjs'),
    f('vis', 'a.mjs', 1, { origin: 'visual' }),
    f('other', 'z.mjs', 1, { jobId: 'k' }),
  ],
  reviewJobs: [job],
  reviews: [],
});
const parsed = (o = {}) => ({
  findings: [],
  reviewedFiles: ['a.mjs', 'b.mjs', 'c.mjs'],
  reviewedCriteria: ['TASK.md'],
  coverageLimits: [],
  ...o,
});
const pathFor = id => (id === 'fb' ? 'b.mjs:2' : 'a.mjs:1');
const v = (id, status = 'resolved', evidence = pathFor(id) + ' inspected; defect no longer occurs') => ({
  id,
  status,
  evidence,
});

test('every in-scope source finding, including resolved ones, is listed once in both the prompt and the transport', () => {
  const s = state(),
    context = reviewResolutionContext(s, job);
  assert.deepEqual(context.transport.priorFindings, ['fa', 'fb']);
  assert.deepEqual(
    suppliedPriorFindings(reviewResolutionPrompt(s, job, context)).map(r => r.id),
    context.transport.priorFindings,
  );
  assert.deepEqual(context.transport.priorFindingLocations.fb, { path: 'b.mjs', line: 2 });
  s.findings = Array.from({ length: RESOLUTION_LIMITS.findings + 1 }, (_, i) => f('n' + i, 'a.mjs', i + 1));
  assert.throws(() => reviewResolutionContext(s, job), /no review dispatched/);
});

test('resolved history cannot evict a mandatory open or pending verdict at the count bound', () => {
  const s = state();
  const history = Array.from({ length: RESOLUTION_LIMITS.findings + 20 }, (_, i) =>
    f('old' + i, 'a.mjs', i + 5, { status: 'resolved', resolution: { revision: 'r1' } }),
  );
  const active = [f('open', 'a.mjs'), f('pending', 'b.mjs', 1, { status: 'pending_verification' })];
  s.findings = [...history, ...active];
  const saved = structuredClone(s.findings);
  const context = reviewResolutionContext(s, job);
  assert.ok(context.transport.priorFindings.includes('open'));
  assert.ok(context.transport.priorFindings.includes('pending'));
  assert.equal(context.transport.priorFindings.length, RESOLUTION_LIMITS.findings);
  assert.equal(context.transport.historicalResolvedFindings, 22);
  assert.deepEqual(reviewResolutionContext(s, job).transport, context.transport);
  assert.deepEqual(s.findings, saved);
});

test('historical detail cannot overflow the byte bound or turn a mandatory verdict into an omission', () => {
  const s = state();
  const detail = { expected: 'é'.repeat(480), actual: 'ü'.repeat(480) };
  const active = f('must-verify', 'b.mjs', 1, { status: 'pending_verification', ...detail });
  s.findings = [
    ...Array.from({ length: 40 }, (_, i) => f('old' + i, 'a.mjs', i + 5, { status: 'resolved', ...detail })),
    active,
  ];
  const context = reviewResolutionContext(s, job);
  assert.ok(Buffer.byteLength(context.body) <= RESOLUTION_LIMITS.contextBytes);
  assert.ok(context.transport.historicalResolvedFindings > 0);
  assert.equal(JSON.parse(context.body).find(row => row.id === active.id).expected, active.expected);
  assert.throws(() => settleReview(parsed(), context.transport, job), /explicit verdict/);
  const settled = settleReview(
    parsed({ priorFindings: context.transport.priorFindings.map(id => v(id)) }),
    context.transport,
    job,
  );
  assert.match(settled.coverageLimits[0], /historical evidence/);
  assert.equal(settled.verdicts.size, context.transport.priorFindings.length);
  s.findings = Array.from({ length: 40 }, (_, i) => f('active' + i, 'a.mjs', i + 1, detail));
  assert.throws(() => reviewResolutionContext(s, job), /unresolved.*byte bound.*no review dispatched/i);
});

test('an unavailable former source path stays actionable without invalidating the review of current files', () => {
  const s = state(),
    previous = f('removed', 'removed.mjs');
  s.findings.push(previous);
  s.manifest = { files: ['a.mjs', 'b.mjs', 'c.mjs', 'TASK.md'] };
  const context = reviewResolutionContext(s, job);
  assert.deepEqual(context.transport.priorFindings, ['fa', 'fb']);
  const record = {
    jobId: job.id,
    scopeHash: job.scopeHash,
    revision: s.revision,
    findings: [],
    priorVerdicts: { fa: 'resolved', fb: 'resolved' },
  };
  s.reviews.push(record);
  applyReviewVerdicts(
    s,
    settleReview(parsed({ priorFindings: [v('fa'), v('fb')] }), context.transport, job).verdicts,
    record,
  );
  assert.equal(previous.status, 'open');
  assert.equal(previous.resolution, undefined);
  s.manifest.files.push(previous.path);
  assert.deepEqual(reviewResolutionContext(s, job).transport.priorFindings, ['fa', 'fb', 'removed']);
});

test('missing, extra, duplicate, malformed or evidence-free verdicts make the review incomplete and resolve nothing', () => {
  const t = reviewResolutionContext(state(), job).transport;
  for (const priorFindings of [
    undefined,
    [],
    [v('fa')],
    [v('fa'), v('fa')],
    [v('fa'), v('zz')],
    [v('fa'), v('fb', 'maybe')],
    [v('fa'), v('fb', 'resolved', '  ')],
    [v('fa'), v('fb', 'resolved', 'x'.repeat(RESOLUTION_LIMITS.evidenceChars + 1))],
    [v('fa'), null],
  ]) {
    const s = state();
    assert.throws(() => settleReview(parsed({ priorFindings }), t, job), /Incomplete source review/);
    assert.equal(s.findings[0].status, 'open');
  }
  assert.throws(
    () =>
      settleReviewFindings(parsed({ priorFindings: [v('fa')] }), { priorFindings: ['fa'], priorFindingLocations: {} }),
    /location is missing/,
  );
});

test('resolution needs an inspected path; a repeated finding at the prior location stays open whatever its verdict says', () => {
  const t = reviewResolutionContext(state(), job).transport;
  assert.throws(
    () => settleReview(parsed({ reviewedFiles: ['b.mjs'], priorFindings: [v('fa'), v('fb')] }), t, job),
    /not inspected/,
  );
  const repeated = settleReview(
    parsed({
      findings: [{ id: 'new-title', path: 'a.mjs', line: 1 }],
      priorFindings: [v('fa'), v('fb', 'unresolved')],
    }),
    t,
    job,
  ).verdicts;
  assert.equal(repeated.get('fa').status, 'unresolved');
  assert.match(repeated.get('fa').evidence, /current finding remains/);
  const s = state(),
    record = {
      jobId: 'j',
      scopeHash: 'h',
      revision: 'r2',
      log: 'l',
      logHash: 'x',
      findings: [],
      priorVerdicts: { fa: 'resolved', fb: 'unresolved' },
    };
  s.reviews.push(record);
  applyReviewVerdicts(
    s,
    settleReview(parsed({ priorFindings: [v('fa'), v('fb', 'unresolved')] }), t, job).verdicts,
    record,
  );
  assert.equal(s.findings[0].status, 'resolved');
  assert.equal(s.findings[0].resolution.method, 'explicit-review-verdict');
  assert.equal(s.findings[1].status, 'open', 'an unresolved verdict reopens a previously resolved finding');
});

test('an overlapping current reviewer that still reports the finding keeps it open', () => {
  const s = state(),
    t = reviewResolutionContext(s, job).transport,
    other = { ...job, id: 'k2', scopeHash: 'h2' };
  s.reviewJobs.push(other);
  s.reviews.push({ jobId: 'k2', scopeHash: 'h2', revision: 'r2', findings: ['fa'], priorVerdicts: {} });
  const record = {
    jobId: 'j',
    scopeHash: 'h',
    revision: 'r2',
    findings: [],
    priorVerdicts: { fa: 'resolved', fb: 'resolved' },
  };
  s.reviews.push(record);
  applyReviewVerdicts(s, settleReview(parsed({ priorFindings: [v('fa'), v('fb')] }), t, job).verdicts, record);
  assert.equal(s.findings[0].status, 'open');
  assert.equal(s.findings[1].status, 'resolved');
});

test('a delta settles through the same contract; carried files join coverage but can never resolve a finding', () => {
  const t = {
    ...reviewResolutionContext(state(), job).transport,
    mode: 'delta',
    carriedFiles: ['b.mjs', 'c.mjs'],
    baseRevision: 'b'.repeat(40),
  };
  assert.throws(
    () => settleReview(parsed({ reviewedFiles: ['a.mjs'], priorFindings: [v('fa'), v('fb')] }), t, job),
    /not inspected/,
    'b.mjs was carried, not re-inspected',
  );
  const settled = settleReview(
    parsed({
      reviewedFiles: ['a.mjs'],
      priorFindings: [v('fa'), v('fb', 'unresolved', 'b.mjs:2 not re-inspected this round')],
    }),
    t,
    job,
  );
  assert.deepEqual(settled.reviewedFiles, ['a.mjs', 'b.mjs', 'c.mjs', 'TASK.md']);
  assert.match(settled.coverageLimits[0], /2 unchanged file\(s\) keep coverage/);
  assert.equal(settled.verdicts.get('fa').status, 'resolved');
  assert.equal(settled.verdicts.get('fb').status, 'unresolved');
  assert.throws(
    () => settleReview(parsed({ reviewedFiles: ['a.mjs'], priorFindings: [v('fa')] }), t, job),
    /explicit verdict/,
  );
});
test('only a corroborated restatement at the same line is deduplicated', () => {
  const prior = [
    { id: 'p1', path: 'src/domain/catalog.ts', line: 30, title: 'Food named "Sigara Böreği" is rejected as tobacco' },
    {
      id: 'p2',
      path: 'src/state/account-store.tsx',
      line: 47,
      title: 'Logout fails and keeps the stale session when the server call errors',
    },
  ];
  const found = [
    {
      id: 'n1',
      path: 'src/domain/catalog.ts',
      line: 36,
      title: 'Food named "Sigara Böreği" is rejected as tobacco by isFoodRecord',
    },
    {
      id: 'n2',
      path: 'src/state/account-store.tsx',
      line: 47,
      title: 'Logout fails and keeps the local session when the server call errors',
    },
    { id: 'n3', path: 'src/domain/catalog.ts', line: 31, title: 'Category list sorts brands by price instead of name' },
    {
      id: 'n4',
      path: 'src/domain/classification.ts',
      line: 30,
      title: 'Food named "Sigara Böreği" is rejected as tobacco',
    },
    { id: 'n5', path: 'src/domain/catalog.ts', line: 80, title: 'Food named "Sigara Böreği" is rejected as tobacco' },
  ];
  const detail = {
    expected: 'Session cleared on logout',
    actual: 'Session is retained',
    reproduction: ['Trigger logout during an outage'],
  };
  Object.assign(prior[1], detail);
  Object.assign(found[1], detail);
  found.push({ ...found[1], id: 'new-trigger', reproduction: ['Trigger logout with an expired token'] });
  assert.deepEqual(
    [...restatedFindings(found, prior)],
    [['n2', 'p2']],
    'a shifted line or different reproduction is not enough to suppress a finding',
  );
  assert.match(
    reviewResolutionPrompt({ findings: [], reviews: [], reviewJobs: [] }, { id: 'j', files: [] }, { body: '[]' }),
    /Never report a supplied finding again as a new finding/,
  );
});

test('a source review rejected for multi-block JSON or mistyped priorFinding ID is retried once with exact supplied IDs and clears completedLog on rejection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-source-review-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'retry-fixture',
      private: true,
      type: 'module',
      scripts: { test: 'node -e "process.exit(0)"' },
    }),
  );
  await writeFile(join(root, 'TASK.md'), 'Keep app.mjs clean.\n');
  await writeFile(join(root, 'app.mjs'), 'export const value = 1;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
    maxAgentCalls: 4,
    maxTokens: 100000,
  });
  state.findings.push(
    f('5561156cfa65b3fb8bc9', 'app.mjs', 1, {
      jobId: 'source-architecture',
      status: 'resolved',
      resolution: { method: 'explicit-review-verdict', revision: 'r0' },
    }),
    f('1eee6243e6382e1cc16f', 'app.mjs', 1, { jobId: 'source-architecture', status: 'pending_verification' }),
  );
  const prompts = [];
  await runTask(state, {
    executeCheck: async c => ({
      command: c.command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    }),
    invokeAgent: async o => {
      prompts.push(o.prompt);
      const usage = {
        scope: 'session_cumulative',
        inputTokens: 10,
        outputTokens: 20,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        totalBudgetTokens: 30,
      };
      const sessionId = 'session-' + prompts.length;
      if (prompts.length === 1) {
        // Failure shape: multiple fenced JSON blocks after a mistyped priorFindings ID.
        return {
          status: 'completed',
          sessionId,
          usage,
          exitCode: 0,
          text: '```json\n{"findings":[],"reviewedFiles":["app.mjs","package.json"],"reviewedCriteria":["TASK.md"],"reviewedObjectives":["source","architecture","security"],"priorFindings":[{"id":"5561156c67c068aae42b7","status":"resolved","evidence":"placeholder"}]}\n```\nCorrection:\n```json\n{"findings":[]}\n```',
        };
      }
      return {
        status: 'completed',
        sessionId,
        usage,
        exitCode: 0,
        text: JSON.stringify({
          findings: [],
          summary: 'Clean after retry.',
          reviewedFiles: ['app.mjs', 'package.json'],
          reviewedCriteria: ['TASK.md'],
          reviewedObjectives: ['source', 'architecture', 'security'],
          unreviewed: [],
          coverageLimits: [],
          priorFindings: [
            { id: '5561156cfa65b3fb8bc9', status: 'resolved', evidence: 'app.mjs:1 exports the expected value now' },
            { id: '1eee6243e6382e1cc16f', status: 'resolved', evidence: 'app.mjs:1 exports the expected value now' },
          ],
        }),
      };
    },
  });
  assert.equal(prompts.length, 2, 'rejected source review is retried once within budget');
  assert.match(prompts[1], /Your previous review response was rejected: Agent review was not structured JSON/);
  assert.match(prompts[1], /\["5561156cfa65b3fb8bc9","1eee6243e6382e1cc16f"\]/);
  assert.equal(
    state.events.some(e => e.type === 'source-review-retried' && e.detail?.jobId === 'source-architecture'),
    true,
  );
  const report = await statusReport(state);
  assert.equal(report.gate.status, 'Verified', state.stopReason);
  assert.equal(
    state.findings.every(x => x.status === 'resolved'),
    true,
  );

  // A second consecutive malformed response (or exhausted call budget) is not retried again and clears completedLog.
  const root2 = await mkdtemp(join(tmpdir(), 'chalko-source-review-retry-fail-'));
  t.after(() => rm(root2, { recursive: true, force: true }));
  await writeFile(
    join(root2, 'package.json'),
    JSON.stringify({
      name: 'retry-fixture-2',
      private: true,
      type: 'module',
      scripts: { test: 'node -e "process.exit(0)"' },
    }),
  );
  await writeFile(join(root2, 'TASK.md'), 'Keep app.mjs clean.\n');
  await writeFile(join(root2, 'app.mjs'), 'export const value = 1;\n');
  const state2 = await createTask(root2, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
    maxAgentCalls: 4,
    maxTokens: 100000,
  });
  state2.findings.push(
    f('1eee6243e6382e1cc16f', 'app.mjs', 1, { jobId: 'source-architecture', status: 'pending_verification' }),
  );
  let calls2 = 0;
  await runTask(state2, {
    executeCheck: async c => ({
      command: c.command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    }),
    invokeAgent: async () => {
      calls2++;
      return {
        status: 'completed',
        sessionId: 's2-' + calls2,
        usage: {
          scope: 'session_cumulative',
          inputTokens: 10,
          outputTokens: 20,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          totalBudgetTokens: 30,
        },
        exitCode: 0,
        text: '```json\n{"findings":[]}\n```\nCorrection:\n```json\n{"findings":[]}\n```',
      };
    },
  });
  assert.equal(calls2, 2, 'stops after one retry when the second response is still invalid');
  assert.equal(state2.status, 'blocked');
  assert.match(
    state2.stopReason,
    /Incomplete review scopes: source-architecture: Agent review was not structured JSON/,
  );
  assert.equal(state2.reviewJobs[0].completedLog, undefined, 'rejected review must not leave completedLog behind');
});

test('unresolved verdict evidence is preserved for follow-up reviews and repairs without overwriting actual, and clears once resolved', () => {
  const s = state(),
    t = reviewResolutionContext(s, job).transport;
  const reason = 'checks/added/regression.test.mjs exists; still absent: invalid-quantity cases.';
  const record = {
    jobId: 'j',
    scopeHash: 'h',
    revision: 'r2',
    log: 'l',
    logHash: 'x',
    findings: [],
    priorVerdicts: { fa: 'unresolved', fb: 'resolved' },
  };
  s.reviews.push(record);
  applyReviewVerdicts(
    s,
    settleReview(parsed({ priorFindings: [v('fa', 'unresolved', reason), v('fb')] }), t, job).verdicts,
    record,
  );
  assert.equal(s.findings[0].status, 'open');
  assert.equal(s.findings[0].actual, 'a', 'original actual field stays stable for stall signatures');
  assert.equal(s.findings[0].unresolvedEvidence, reason);
  const nextRows = JSON.parse(reviewResolutionContext(s, job).body);
  assert.equal(nextRows.find(x => x.id === 'fa').unresolvedEvidence, reason);
  const [promptRow] = repairPromptBatch([s.findings[0]]);
  assert.equal(promptRow.unresolvedEvidence, reason);
  assert.equal(repairPromptBatch([f('clean', 'a.mjs')])[0].unresolvedEvidence, undefined);

  const r2 = {
    jobId: 'j',
    scopeHash: 'h',
    revision: 'r2',
    log: 'l2',
    logHash: 'y',
    findings: [],
    priorVerdicts: { fa: 'resolved', fb: 'resolved' },
  };
  s.reviews.push(r2);
  applyReviewVerdicts(
    s,
    settleReview(
      parsed({ priorFindings: [v('fa', 'resolved', 'a.mjs:1 now validates the payload before saving'), v('fb')] }),
      reviewResolutionContext(s, job).transport,
      job,
    ).verdicts,
    r2,
  );
  assert.equal(s.findings[0].status, 'resolved');
  assert.equal(s.findings[0].unresolvedEvidence, undefined);
});

test('weak, uncited or invalid source-line resolution verdicts keep prior findings unresolved', async t => {
  const s = state(),
    tr = reviewResolutionContext(s, job).transport;
  for (const weak of ['ok', 'fixed', 'a.mjs:1 ok', 'a.mjs:1 fixed', 'other.mjs:1 now validates input']) {
    const settled = settleReview(parsed({ priorFindings: [v('fa', 'resolved', weak), v('fb')] }), tr, job).verdicts;
    assert.equal(settled.get('fa').status, 'unresolved', weak);
    assert.match(settled.get('fa').evidence, /lacks an inspected current path:line citation/);
  }
  const root = await mkdtemp(join(tmpdir(), 'chalko-resolution-anchor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aContent = 'export const a = 1;\n\n';
  const bContent = 'export const b = 2;\nexport const b2 = 3;\n';
  await writeFile(join(root, 'a.mjs'), aContent);
  await writeFile(join(root, 'b.mjs'), bContent);
  const { hash } = await import('../scripts/chalko/evidence.mjs');
  const live = {
    root,
    manifest: {
      files: ['a.mjs', 'b.mjs', 'c.mjs', 'TASK.md'],
      fileHashes: { 'a.mjs': hash(aContent), 'b.mjs': hash(bContent) },
    },
  };
  const verdicts = settleReview(
    parsed({
      priorFindings: [
        v('fa', 'resolved', 'a.mjs:2 now handles empty strings cleanly'),
        v('fb', 'resolved', 'b.mjs:2 now returns a bounded value'),
      ],
    }),
    tr,
    job,
  ).verdicts;
  const { verifyCurrentSourceAnchors } = await import('../scripts/chalko/review-resolution.mjs');
  await verifyCurrentSourceAnchors(live, verdicts);
  assert.equal(verdicts.get('fa').status, 'unresolved', 'blank line 2 cannot resolve a finding');
  assert.match(verdicts.get('fa').evidence, /unavailable or empty/);
  assert.equal(verdicts.get('fb').status, 'resolved', 'non-empty current line with explanation resolves');
});

test('a resolved verdict cited as path:~line, a line list or "about line N" resolves; one without any line stays open', () => {
  // Native A/B 2026-12-05: fixed findings stayed open and went back to the agent because only a leading `path:line` was read.
  const t = reviewResolutionContext(state(), job).transport;
  const settle = evidence =>
    settleReview(parsed({ priorFindings: [v('fa', 'resolved', evidence), v('fb')] }), t, job).verdicts.get('fa');
  for (const evidence of [
    'a.mjs:~1-4 (slide 8 donut): segments now use the cumulative offsets -573.87 and -649.27',
    'a.mjs:11,17,52: `.err` now uses var(--err), about 6.8:1 on the card background',
    'a.mjs, the warnings render in goster(), now escapes both values with kacis() (about line 1)',
  ]) {
    const verdict = settle(evidence);
    assert.equal(verdict.status, 'resolved', evidence);
    assert.equal(verdict.sourceAnchor.path, 'a.mjs');
  }
  assert.equal(settle('a.mjs, the render now escapes both values with kacis()').status, 'unresolved');
  assert.equal(settle('z.mjs:4 the render now escapes both values with kacis()').status, 'unresolved');
});

test('a limit that one located detail could not be confirmed keeps the review complete; a read gap does not', async () => {
  // Native A/B 2026-12-05: "the regex at ekmek_tahmini.html:462 could not be confirmed to contain U+FEFF" made a full review Blocked.
  const { detailLimit } = await import('../scripts/chalko/harness-review-parse.mjs');
  assert.equal(
    detailLimit(
      'The BOM-stripping regex at ekmek_tahmini.html:462 could not be confirmed to contain U+FEFF from the snapshot text.',
    ),
    true,
  );
  for (const limit of [
    'ekmek_tahmini.html could not be confirmed to contain U+FEFF',
    'ekmek_tahmini.html:462 onward was truncated and could not be verified',
    'Lines after ekmek_tahmini.html:900 were not read, so their behavior could not be confirmed',
    'Could not open ekmek_tahmini.html:1',
  ])
    assert.equal(detailLimit(limit), false, limit);
});
