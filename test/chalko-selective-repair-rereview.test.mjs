import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  loadTask,
  runTask,
  saveTask,
  statusReport,
  repairReviewReserve,
  markStaleFindings,
} from '../scripts/chalko/harness.mjs';

const executeCheck = async check => ({
  command: check.command,
  status: 'passed',
  exitCode: 0,
  output: 'ok',
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
});

async function makeTenScopeRepo(t, { sharedImport = false, acceptance = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-b3-10scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      type: 'module',
      scripts: { test: 'node -e "process.exit(0)"' },
    }),
  );
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false }));
  if (acceptance) {
    await writeFile(join(dir, 'ACCEPTANCE.md'), '# Acceptance\n- [ ] mod1 returns positive value\n');
  }
  for (let i = 0; i < 8; i++) {
    const folder = `mod${i}`;
    await mkdir(join(dir, folder), { recursive: true });
    // mod0 has an internal import so fileImports is non-empty (graph-based architecture key),
    // and mod1..mod7 are independent unless sharedImport links mod2 -> mod1.
    // Total scopes = source-other (package.json + chalko.config.json) + mod0..mod7 (8) + architecture-security = 10 scopes.
    if (i === 0) {
      await writeFile(join(dir, folder, 'a.mjs'), "import { b0 } from './b.mjs';\nexport const a0 = () => b0 + 1;\n");
      await writeFile(join(dir, folder, 'b.mjs'), 'export const b0 = 1;\n');
      await writeFile(join(dir, folder, 'c.mjs'), 'export const c0 = 2;\n');
    } else if (i === 2 && sharedImport) {
      await writeFile(
        join(dir, folder, 'a.mjs'),
        "import { a1 } from '../mod1/a.mjs';\nexport const a2 = () => a1() + 1;\n",
      );
      await writeFile(join(dir, folder, 'b.mjs'), 'export const b2 = 1;\n');
      await writeFile(join(dir, folder, 'c.mjs'), 'export const c2 = 2;\n');
    } else if (i === 1) {
      // Put 12 small files in mod1 (fits in 1 source-mod1 scope since SCOPE_FILES=12) so 12 high findings across distinct mod1 files
      // saturate selectRepairBatch's MAX_REPAIR_EDITS cap without spilling into mod2..mod7 low findings.
      await writeFile(join(dir, folder, 'a.mjs'), 'export const a1 = () => -1;\n');
      await writeFile(join(dir, folder, 'b.mjs'), 'export const b1 = 1;\n');
      await writeFile(join(dir, folder, 'c.mjs'), 'export const c1 = 2;\n');
      for (let e = 0; e < 9; e++) {
        await writeFile(join(dir, folder, `e${e}.mjs`), `export const e${e} = ${e};\n`);
      }
    } else {
      await writeFile(join(dir, folder, 'a.mjs'), `export const a${i} = () => ${i};\n`);
      await writeFile(join(dir, folder, 'b.mjs'), `export const b${i} = ${i};\n`);
      await writeFile(join(dir, folder, 'c.mjs'), `export const c${i} = ${i + 1};\n`);
    }
  }
  return dir;
}

function makeFixedProvider(dir, { initialFindingsFor, repairEditsFor, onCall } = {}) {
  let phase = 'initial';
  return async opts => {
    const usage = { inputTokens: 1, outputTokens: 1 };
    const promptBytes = Buffer.byteLength(opts.prompt ?? '', 'utf8');
    if (opts.purpose === 'edit-proposal') {
      phase = 'post-repair';
      onCall?.({ phase: 'repair', purpose: 'edit-proposal', promptBytes });
      const edits = await repairEditsFor(dir, opts);
      return {
        status: 'completed',
        providerInvoked: true,
        usage,
        text: JSON.stringify({ summary: 'Targeted repair applied', edits }),
      };
    }
    const paths = JSON.parse(opts.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    const isArch = opts.prompt.includes('architecture/security:');
    onCall?.({ phase, isArch, paths, promptBytes });
    const findings = initialFindingsFor ? await initialFindingsFor(dir, { phase, isArch, paths, opts }) : [];
    const priorMatch = opts.prompt.match(/Prior source findings \([^)]*\): (\[.*?\])\n/);
    const priorList = priorMatch ? JSON.parse(priorMatch[1]) : [];
    const priorFindings = priorList.map(p => ({
      id: p.id,
      status: findings.some(f => f.path === p.path && f.title === p.title) ? 'unresolved' : 'resolved',
      evidence: `${p.path}:${p.line ?? 1} Verified on current source`,
    }));
    const criteriaMatch = opts.prompt.match(/Required criteria paths: (\[.*?\])\n/);
    const reviewedCriteria = criteriaMatch ? JSON.parse(criteriaMatch[1]) : [];
    const contractMatch = opts.prompt.match(/Contract checklist: (\[.*?\])\n/);
    const contractItems = contractMatch ? JSON.parse(contractMatch[1]) : [];
    return {
      status: 'completed',
      providerInvoked: true,
      usage,
      text: JSON.stringify({
        reviewedFiles: paths,
        reviewedCriteria,
        ...(contractItems.length
          ? {
              contractVerdicts: contractItems.map(c => ({
                id: c.id,
                status: 'met',
                evidence: { reason: 'verified', path: c.path ?? reviewedCriteria[0] ?? paths[0], line: c.line ?? 1 },
              })),
            }
          : {}),
        findings,
        priorFindings,
        summary: 'reviewed',
        unreviewed: [],
        coverageLimits: [],
      }),
    };
  };
}

test('selective post-repair re-review keeps untouched open findings and sealed reviews intact', async t => {
  const dir = await makeTenScopeRepo(t);
  const task = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 30,
    repairStrategy: 'proposal',
  });
  assert.equal(
    task.reviewJobs.length,
    10,
    'Expected 8 mod scopes + source-other + architecture-security = 10 scopes: ' + task.reviewJobs.map(j => j.id),
  );

  const calls = [];
  const invokeAgent = makeFixedProvider(dir, {
    onCall: c => calls.push(c),
    initialFindingsFor: async (root, { isArch, paths }) => {
      if (isArch) return [];
      const out = [];
      if (paths.includes('mod1/a.mjs')) {
        const text = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
        if (text.includes('-1')) {
          out.push({
            path: 'mod1/a.mjs',
            line: 1,
            severity: 'high',
            title: 'Negative return in a.mjs',
            expected: 'positive',
            actual: '-1',
            reproduction: ['read mod1/a.mjs'],
            evidence: ['mod1/a.mjs:1'],
          });
          out.push({
            path: 'mod1/b.mjs',
            line: 1,
            severity: 'high',
            title: 'Issue in b.mjs',
            expected: 'ok',
            actual: 'bad',
            reproduction: ['read mod1/b.mjs'],
            evidence: ['mod1/b.mjs:1'],
          });
          out.push({
            path: 'mod1/c.mjs',
            line: 1,
            severity: 'high',
            title: 'Issue in c.mjs',
            expected: 'ok',
            actual: 'bad',
            reproduction: ['read mod1/c.mjs'],
            evidence: ['mod1/c.mjs:1'],
          });
          for (let e = 0; e < 9; e++) {
            out.push({
              path: `mod1/e${e}.mjs`,
              line: 1,
              severity: 'high',
              title: `Issue in e${e}`,
              expected: 'ok',
              actual: 'bad',
              reproduction: [`read mod1/e${e}.mjs`],
              evidence: [`mod1/e${e}.mjs:1`],
            });
          }
        }
      }
      for (const m of ['mod2', 'mod3', 'mod4']) {
        if (paths.includes(`${m}/a.mjs`)) {
          out.push({
            path: `${m}/a.mjs`,
            line: 1,
            severity: 'low',
            title: `Minor note in ${m}`,
            expected: 'doc',
            actual: 'none',
            reproduction: [`read ${m}/a.mjs`],
            evidence: [`${m}/a.mjs:1`],
          });
        }
      }
      return out;
    },
    repairEditsFor: async root => {
      const content = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
      const { createHash } = await import('node:crypto');
      const expectedHash = createHash('sha256').update(content).digest('hex');
      return [{ path: 'mod1/a.mjs', expectedHash, content: 'export const a1 = () => 1;\n' }];
    },
  });

  const out = await runTask(task, { executeCheck, invokeAgent });
  const postRepairReviews = calls.filter(c => c.phase === 'post-repair');
  assert.equal(
    postRepairReviews.length,
    1,
    'Only mod1 scope should be re-reviewed after editing mod1/a.mjs, got: ' + JSON.stringify(postRepairReviews),
  );
  assert.ok(postRepairReviews[0].paths.includes('mod1/a.mjs'));

  // Untouched open findings in mod2/mod3/mod4 remain open (not pending_verification) and their sealed reviews stay current.
  for (const m of ['mod2', 'mod3', 'mod4']) {
    const f = out.findings.find(x => x.path === `${m}/a.mjs`);
    assert.equal(f?.status, 'open', `${m} finding must stay open, got ${f?.status}`);
  }
  const rep = await statusReport(await loadTask(dir));
  assert.equal(rep.reviewedScopes, 10, 'All 10 scopes must remain covered (9 reused + 1 freshly re-reviewed)');
});

test('editing a shared helper invalidates both the helper scope and importing scopes while keeping unrelated scopes', async t => {
  const dir = await makeTenScopeRepo(t, { sharedImport: true });
  const task = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 30,
    repairStrategy: 'proposal',
  });

  const calls = [];
  const invokeAgent = makeFixedProvider(dir, {
    onCall: c => calls.push(c),
    initialFindingsFor: async (root, { isArch, paths }) => {
      if (isArch) return [];
      if (paths.includes('mod1/a.mjs')) {
        const text = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
        if (text.includes('-1')) {
          return [
            {
              path: 'mod1/a.mjs',
              line: 1,
              severity: 'high',
              title: 'Negative helper return',
              expected: '1',
              actual: '-1',
              reproduction: ['read mod1/a.mjs'],
              evidence: ['mod1/a.mjs:1'],
            },
          ];
        }
      }
      return [];
    },
    repairEditsFor: async root => {
      const content = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
      const { createHash } = await import('node:crypto');
      const expectedHash = createHash('sha256').update(content).digest('hex');
      return [{ path: 'mod1/a.mjs', expectedHash, content: 'export const a1 = () => 1;\n' }];
    },
  });

  const out = await runTask(task, { executeCheck, invokeAgent });
  assert.equal(out.status, 'verified', out.stopReason);
  const postRepairReviews = calls.filter(c => c.phase === 'post-repair');
  const reReviewedFiles = postRepairReviews.flatMap(c => c.paths);
  assert.ok(reReviewedFiles.includes('mod1/a.mjs'), 'Helper scope mod1 must be re-reviewed');
  assert.ok(reReviewedFiles.includes('mod2/a.mjs'), 'Importing scope mod2 must be re-reviewed via blast radius');
  // architectureFiles includes imported mod1/a.mjs, so architecture-security legitimately re-reviews too (at most 3, never mod3..mod7/source-other).
  assert.ok(
    postRepairReviews.length <= 3,
    'Only mod1, importing mod2, and (if arch includes mod1) architecture should re-review, got: ' +
      JSON.stringify(postRepairReviews),
  );
  for (const untouched of ['mod0/a.mjs', 'mod3/a.mjs', 'mod4/a.mjs', 'mod5/a.mjs', 'mod6/a.mjs', 'mod7/a.mjs']) {
    assert.equal(
      postRepairReviews.some(c => !c.isArch && c.paths.includes(untouched)),
      false,
      `${untouched} must stay cached`,
    );
  }
});

test('batch finding in an unchanged file is still marked pending_verification and its reporting scope re-reviewed', async t => {
  const dir = await makeTenScopeRepo(t);
  const task = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 30,
    repairStrategy: 'proposal',
  });

  const calls = [];
  const invokeAgent = makeFixedProvider(dir, {
    onCall: c => calls.push(c),
    initialFindingsFor: async (root, { isArch, paths }) => {
      if (isArch) return [];
      const out = [];
      if (paths.includes('mod1/a.mjs')) {
        const text = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
        if (text.includes('-1')) {
          out.push({
            path: 'mod1/a.mjs',
            line: 1,
            severity: 'high',
            title: 'Bug in mod1',
            expected: '1',
            actual: '-1',
            reproduction: ['read mod1/a.mjs'],
            evidence: ['mod1/a.mjs:1'],
          });
        }
      }
      if (paths.includes('mod2/a.mjs')) {
        const text = await readFile(join(root, 'mod2/a.mjs'), 'utf8');
        if (!text.includes('FIXED')) {
          out.push({
            path: 'mod2/a.mjs',
            line: 1,
            severity: 'high',
            title: 'Bug in mod2',
            expected: 'FIXED',
            actual: 'unfixed',
            reproduction: ['read mod2/a.mjs'],
            evidence: ['mod2/a.mjs:1'],
          });
        }
      }
      return out;
    },
    // Repair edits ONLY mod2/a.mjs and leaves mod1/a.mjs untouched, even though both were in batch!
    repairEditsFor: async root => {
      const content = await readFile(join(root, 'mod2/a.mjs'), 'utf8');
      const { createHash } = await import('node:crypto');
      const expectedHash = createHash('sha256').update(content).digest('hex');
      return [{ path: 'mod2/a.mjs', expectedHash, content: 'export const a2 = () => "FIXED";\n' }];
    },
  });

  const out = await runTask(task, { executeCheck, invokeAgent });
  const postRepairReviews = calls.filter(c => c.phase === 'post-repair');
  const reReviewedFiles = postRepairReviews.flatMap(c => c.paths);
  assert.ok(reReviewedFiles.includes('mod2/a.mjs'), 'Edited scope mod2 must re-review');
  assert.ok(
    reReviewedFiles.includes('mod1/a.mjs'),
    'Batch finding scope mod1 must ALSO re-review even though mod1/a.mjs was unchanged',
  );
  assert.equal(
    postRepairReviews.length,
    2,
    'Only batch scopes mod1 and mod2 should re-review, got: ' + JSON.stringify(postRepairReviews),
  );
  assert.equal(out.status, 'needs_review', 'Unfixed mod1 bug must stay open and prevent Verified');
});

test('criteria file edit invalidates all scopes on resume via markStaleFindings', async t => {
  const dir = await makeTenScopeRepo(t, { acceptance: true });
  const task = await createTask(dir, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 40,
  });
  const calls = [];
  const invokeAgent = makeFixedProvider(dir, { onCall: c => calls.push(c) });
  const first = await runTask(task, { executeCheck, invokeAgent });
  assert.equal(first.status, 'verified', first.stopReason);
  assert.equal(calls.length, 10);

  // Edit ACCEPTANCE.md and resume -> every scope's scopeHash changes -> all 10 scopes re-reviewed.
  await writeFile(
    join(dir, 'ACCEPTANCE.md'),
    '# Acceptance\n- [ ] mod1 returns positive value\n- [ ] mod2 returns >= 2\n',
  );
  calls.length = 0;
  const resumed = await runTask(await loadTask(dir), { executeCheck, invokeAgent });
  assert.equal(resumed.status, 'verified', resumed.stopReason);
  assert.equal(calls.length, 10, 'Criteria change must invalidate and re-review all 10 scopes');
});

test('targeted repairReviewReserve shrinks call/token reserve with taskBudgetPlan parity and conservative fallbacks', async t => {
  // Case A: independent 1-scope source finding in 10-scope repo with import graph -> needs 1 repair + 1 scope = 2 calls!
  const dir = await makeTenScopeRepo(t);
  const task = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 12,
    repairStrategy: 'proposal',
  });
  // Run audit+fix on tight 12-call budget (10 initial + 1 repair + 1 targeted re-review = 12 calls).
  // Before B3, repairReviewReserve demanded 1 + 10 = 11 calls remaining (21 total), blocking at 12 calls!
  const calls = [];
  const invokeAgent = makeFixedProvider(dir, {
    onCall: c => calls.push(c),
    initialFindingsFor: async (root, { isArch, paths }) => {
      if (isArch || !paths.includes('mod1/a.mjs')) return [];
      const text = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
      return text.includes('-1')
        ? [
            {
              path: 'mod1/a.mjs',
              line: 1,
              severity: 'high',
              title: 'Negative return',
              expected: '1',
              actual: '-1',
              reproduction: ['read mod1/a.mjs'],
              evidence: ['mod1/a.mjs:1'],
            },
          ]
        : [];
    },
    repairEditsFor: async root => {
      const content = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
      const { createHash } = await import('node:crypto');
      const expectedHash = createHash('sha256').update(content).digest('hex');
      return [{ path: 'mod1/a.mjs', expectedHash, content: 'export const a1 = () => 1;\n' }];
    },
  });
  const out = await runTask(task, { executeCheck, invokeAgent });
  assert.equal(
    out.status,
    'verified',
    '12 calls (10 audit + 1 repair + 1 targeted review) must reach Verified: ' + out.stopReason,
  );
  assert.equal(calls.length, 12);

  // Check exact parity between repairReviewReserve and statusReport().budgetPlan on shared-import vs check-only fallbacks.
  const dirImp = await makeTenScopeRepo(t, { sharedImport: true });
  const tImp = await createTask(dirImp, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 13,
    maxTokens: 20000,
    repairStrategy: 'proposal',
  });
  tImp.calls = 10;
  tImp.usage.totalBudgetTokens = 12000;
  tImp.callCostMax = { source: 2000, architecture: 2000, 'repair-plan': 2000 };
  tImp.findings = [
    {
      id: 'f-mod1',
      path: 'mod1/a.mjs',
      line: 1,
      severity: 'high',
      title: 'Bug',
      expected: '1',
      actual: '-1',
      status: 'open',
      jobId: tImp.reviewJobs.find(j => j.files.includes('mod1/a.mjs') && j.kind !== 'architecture').id,
    },
  ];
  await saveTask(tImp);
  // mod1 + importer mod2 + architecture-security (since mod1/a.mjs is imported) = 3 targeted scopes -> call reserve = 1 + 3 = 4 (available 3 -> blocked!)
  const callBlock = repairReviewReserve(tImp);
  assert.match(
    callBlock ?? '',
    /needs 4 remaining; available 3/,
    'Shared import must reserve 1 repair + 3 targeted scopes = 4: ' + callBlock,
  );
  const repImp = await statusReport(await loadTask(dirImp));
  assert.equal(
    repImp.budgetPlan.minimumRepairReserve,
    4,
    'taskBudgetPlan minimumRepairReserve must match repairReviewReserve (4)',
  );
  assert.equal(repImp.budgetPlan.fitsMinimumMandatory, false);

  // Raise maxAgentCalls to 14 (4 available) -> call reserve passes, token reserve needs 2000 + 3*2000 = 8000 <= 8000 remaining -> fits!
  tImp.options.maxAgentCalls = 14;
  assert.equal(
    repairReviewReserve(tImp),
    null,
    'Targeted token reserve (8000) must fit 8000 remaining (all-10 would have needed 22000)',
  );
  // Tighten tokens to 19000 (7000 left < 8000 needed) -> targeted token message names 3 of 10 scopes.
  tImp.options.maxTokens = 19000;
  const tokBlock = repairReviewReserve(tImp);
  assert.match(tokBlock ?? '', /targeted review of 3 of 10 scope\(s\)/, 'Targeted token reserve wording: ' + tokBlock);

  // Conservative fallback: check-only finding -> reserves all 10 scopes with original "of all 10 scope(s)" wording!
  tImp.findings = [
    {
      id: 'check:unit',
      path: 'package.json',
      line: 1,
      severity: 'high',
      title: 'Unit failed',
      expected: 'pass',
      actual: 'fail',
      status: 'open',
    },
  ];
  tImp.options.maxAgentCalls = 30;
  const fallbackBlock = repairReviewReserve(tImp);
  assert.match(
    fallbackBlock ?? '',
    /of all 10 scope\(s\)/,
    'Check finding must fall back conservatively to all 10 scopes: ' + fallbackBlock,
  );
});

test('offline 10-scope benchmark measures post-repair calls and tokens with selective re-review', async t => {
  const dir = await makeTenScopeRepo(t);
  const task = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 30,
    repairStrategy: 'proposal',
  });
  const calls = [];
  const invokeAgent = makeFixedProvider(dir, {
    onCall: c => calls.push(c),
    initialFindingsFor: async (root, { isArch, paths }) => {
      if (isArch) return [];
      const out = [];
      if (paths.includes('mod1/a.mjs')) {
        const text = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
        if (text.includes('-1')) {
          out.push({
            path: 'mod1/a.mjs',
            line: 1,
            severity: 'high',
            title: 'Defect a',
            expected: '1',
            actual: '-1',
            reproduction: ['read'],
            evidence: ['mod1/a.mjs:1'],
          });
          out.push({
            path: 'mod1/b.mjs',
            line: 1,
            severity: 'high',
            title: 'Defect b',
            expected: '1',
            actual: '-1',
            reproduction: ['read'],
            evidence: ['mod1/b.mjs:1'],
          });
          out.push({
            path: 'mod1/c.mjs',
            line: 1,
            severity: 'high',
            title: 'Defect c',
            expected: '1',
            actual: '-1',
            reproduction: ['read'],
            evidence: ['mod1/c.mjs:1'],
          });
          for (let e = 0; e < 9; e++) {
            out.push({
              path: `mod1/e${e}.mjs`,
              line: 1,
              severity: 'high',
              title: `Defect e${e}`,
              expected: '1',
              actual: '-1',
              reproduction: ['read'],
              evidence: [`mod1/e${e}.mjs:1`],
            });
          }
        }
      }
      // Untouched open findings in 7 other scopes (mod0, mod2..mod7) that are NOT in batch 1:
      for (const idx of [0, 2, 3, 4, 5, 6, 7]) {
        if (paths.includes(`mod${idx}/a.mjs`)) {
          out.push({
            path: `mod${idx}/a.mjs`,
            line: 1,
            severity: 'low',
            title: `Style note mod${idx}`,
            expected: 'clean',
            actual: 'note',
            reproduction: ['read'],
            evidence: [`mod${idx}/a.mjs:1`],
          });
        }
      }
      return out;
    },
    repairEditsFor: async root => {
      const content = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
      const { createHash } = await import('node:crypto');
      const expectedHash = createHash('sha256').update(content).digest('hex');
      return [{ path: 'mod1/a.mjs', expectedHash, content: 'export const a1 = () => 1;\n' }];
    },
  });
  const out = await runTask(task, { executeCheck, invokeAgent });
  assert.equal(out.status, 'needs_review');
  const sumBytes = arr => arr.reduce((n, c) => n + c.promptBytes, 0);
  const initialCalls = calls.filter(c => c.phase === 'initial').length;
  const repairCalls = calls.filter(c => c.phase === 'repair').length;
  const postRepairCalls = calls.filter(c => c.phase === 'post-repair').length;
  const totalCalls = calls.length;
  const postRepairPromptBytes = sumBytes(calls.filter(c => c.phase === 'post-repair'));
  const totalPromptBytes = sumBytes(calls);
  // Fixed B1 parent commit (60944d5) measured on this exact fixture: initialCalls=10, repairCalls=1, postRepairCalls=8, totalCalls=19, postRepairPromptBytes=77891, totalPromptBytes=180924.
  t.diagnostic(
    `BENCHMARK_10SCOPE=${JSON.stringify({ parentBaseline: { commit: '60944d5', initialCalls: 10, repairCalls: 1, postRepairCalls: 8, totalCalls: 19, postRepairPromptBytes: 77891, totalPromptBytes: 180924 }, selective: { initialCalls, repairCalls, postRepairCalls, totalCalls, postRepairPromptBytes, totalPromptBytes } })}`,
  );
  assert.equal(initialCalls, 10);
  assert.equal(repairCalls, 1);
  assert.equal(
    postRepairCalls,
    1,
    'Selective re-review must run 1 post-repair review call instead of 8 on parent 60944d5',
  );
  assert.equal(totalCalls, 12);
  assert.ok(
    postRepairPromptBytes < 77891 / 4,
    'Serialized post-repair prompt bytes must drop sharply vs 77,891 on 60944d5: ' + postRepairPromptBytes,
  );
  assert.ok(
    totalPromptBytes < 180924,
    'Total serialized prompt bytes must improve vs 180,924 on 60944d5: ' + totalPromptBytes,
  );
});

test('selective re-review preserves contract jobs, handles overlapping arch findings, and falls back conservatively for native/uiux/config batches', async t => {
  const dirWithAcceptance = await makeTenScopeRepo(t, { acceptance: true });
  const { discover } = await import('../scripts/chalko/discovery.mjs');
  const { buildReviewJobs, targetedRepairJobs } = await import('../scripts/chalko/review-planner.mjs');
  const manifest = await discover(dirWithAcceptance);
  const jobs = buildReviewJobs(manifest, 'full');
  const batchMod1 = [
    { id: 'src-mod1', path: 'mod1/a.mjs', line: 1, severity: 'high', origin: 'source', jobId: 'source-mod1' },
  ];
  const withContract = targetedRepairJobs(manifest, jobs, batchMod1);
  assert.ok(
    withContract.some(j => j.id === 'source-mod1'),
    'Touched mod1 scope included',
  );
  const contractJobs = jobs.filter(j => (j.contractItems?.length ?? 0) > 0);
  assert.ok(contractJobs.length > 0, 'Expected at least one contract-bearing job when ACCEPTANCE.md exists');
  assert.ok(
    contractJobs.every(j => withContract.some(s => s.id === j.id)),
    'All contract-bearing jobs retained',
  );
  assert.equal(
    targetedRepairJobs(manifest, jobs, batchMod1, { native: true }).length,
    jobs.length,
    'native repair strategy falls back conservatively',
  );
  assert.equal(
    targetedRepairJobs(manifest, jobs, [{ ...batchMod1[0], origin: 'uiux' }]).length,
    jobs.length,
    'uiux finding falls back conservatively',
  );
  assert.equal(
    targetedRepairJobs(manifest, jobs, [{ ...batchMod1[0], path: 'chalko.config.json', jobId: 'source-other' }]).length,
    jobs.length,
    'CONFIG_FILE falls back conservatively',
  );

  // Overlapping finding across source-mod0 and architecture-security must re-review architecture-security cleanly and verify without deadlock.
  const dir = await makeTenScopeRepo(t);
  const archTask = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 2,
    maxAgentCalls: 30,
    repairStrategy: 'proposal',
  });
  const archFiles = archTask.reviewJobs.find(j => j.id === 'architecture-security')?.files ?? [];
  const sharedFile = archFiles.find(f => f.startsWith('mod') && f.endsWith('.mjs'));
  assert.ok(sharedFile, 'Expected a mod*.mjs file sampled in architecture-security: ' + JSON.stringify(archFiles));
  const targetModScope = `source-${sharedFile.split('/')[0]}`;
  await writeFile(join(dir, sharedFile), 'export const aShared = () => -1;\nexport const aSharedCheck = () => -1;\n');
  const task = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 2,
    maxAgentCalls: 30,
    repairStrategy: 'proposal',
  });
  const postRepairIds = [];
  const invokeAgent = makeFixedProvider(dir, {
    onCall: c => {
      if (c.phase === 'post-repair')
        postRepairIds.push(
          c.isArch ? 'architecture-security' : c.paths.includes(sharedFile) ? targetModScope : c.paths[0],
        );
    },
    initialFindingsFor: async (root, { isArch, paths }) => {
      const text = await readFile(join(root, sharedFile), 'utf8');
      if (!text.includes('-1')) return [];
      if (isArch) {
        return [
          {
            path: sharedFile,
            line: 2,
            severity: 'low',
            title: 'Arch duplicate negative',
            expected: '1',
            actual: '-1',
            reproduction: ['read'],
            evidence: [`${sharedFile}:2`],
          },
        ];
      }
      if (paths.includes(sharedFile)) {
        return [
          {
            path: sharedFile,
            line: 1,
            severity: 'high',
            title: 'Mod negative',
            expected: '1',
            actual: '-1',
            reproduction: ['read'],
            evidence: [`${sharedFile}:1`],
          },
        ];
      }
      return [];
    },
    repairEditsFor: async root => {
      const content = await readFile(join(root, sharedFile), 'utf8');
      const { createHash } = await import('node:crypto');
      const expectedHash = createHash('sha256').update(content).digest('hex');
      return [
        {
          path: sharedFile,
          expectedHash,
          content: 'export const aShared = () => 1;\nexport const aSharedCheck = () => 1;\n',
        },
      ];
    },
  });
  const out = await runTask(task, { executeCheck, invokeAgent });
  assert.equal(
    out.status,
    'verified',
    'Overlapping architecture finding resolves cleanly without gate deadlock: ' + out.stopReason,
  );
  assert.ok(
    postRepairIds.includes('architecture-security'),
    'architecture-security re-reviewed alongside ' + targetModScope,
  );
  assert.ok(postRepairIds.includes(targetModScope), targetModScope + ' re-reviewed');
});

test('taskBudgetPlan and repairReviewReserve stay aligned under strategySwitches focus', async t => {
  const dir = await makeTenScopeRepo(t, { sharedImport: true });
  const task = await createTask(dir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    maxIterations: 2,
    maxAgentCalls: 30,
  });
  const { discover } = await import('../scripts/chalko/discovery.mjs');
  const { buildReviewJobs } = await import('../scripts/chalko/review-planner.mjs');
  const { failureKey } = await import('../scripts/chalko/repair-loop.mjs');
  const { estimatedRepairReviewJobs } = await import('../scripts/chalko/harness.mjs');
  task.manifest = await discover(dir);
  const jobs = buildReviewJobs(task.manifest, 'full');
  task.reviews = jobs.map(j => ({
    jobId: j.id,
    status: 'completed',
    scopeHash: j.scopeHash,
    findings: [],
    files: j.files,
  }));
  const f1 = {
    id: 'f-mod1',
    path: 'mod1/a.mjs',
    line: 1,
    severity: 'high',
    title: 'Mod1 bug',
    expected: '1',
    actual: '0',
    status: 'open',
    jobId: 'source-mod1',
  };
  const f5 = {
    id: 'f-mod5',
    path: 'mod5/a.mjs',
    line: 1,
    severity: 'high',
    title: 'Mod5 bug',
    expected: '5',
    actual: '0',
    status: 'open',
    jobId: 'source-mod5',
  };
  task.findings = [f1, f5];
  // Focused batch narrows to mod1 (+ dependent mod2 / any arch containing mod1/a.mjs), excluding mod5.
  task.strategySwitches = { [failureKey(f1)]: { status: 'pending', findings: ['f-mod1'] } };
  const expectedJobs = estimatedRepairReviewJobs(task);
  assert.ok(
    expectedJobs.some(j => j.id === 'source-mod1'),
    'Includes source-mod1',
  );
  assert.ok(
    expectedJobs.some(j => j.id === 'source-mod2'),
    'Includes importing source-mod2',
  );
  assert.ok(!expectedJobs.some(j => j.id === 'source-mod5'), 'Excludes unrelated focused-out source-mod5');
  // Tight call budget: minimum needed is 1 + expectedJobs.length; set remaining = expectedJobs.length -> blocks with exact count.
  task.calls = 10;
  task.options.maxAgentCalls = 10 + expectedJobs.length;
  const focusedBlock = repairReviewReserve(task);
  assert.match(
    focusedBlock ?? '',
    new RegExp(`repair plus ${expectedJobs.length} targeted review call\\(s\\) \\(of ${jobs.length} scopes\\)`),
    'Strategy-switched reserve matches estimatedRepairReviewJobs: ' + focusedBlock,
  );
});

test('markStaleFindings invalidates overlapping, review-linked, and paired twin scopes even without scopeHash changes', () => {
  const reviewJobs = [
    { id: 'source-mod1', kind: 'source', scopeHash: 'h-mod1', files: ['mod1/a.mjs'] },
    { id: 'source-mod1~second', kind: 'source', secondOpinion: true, scopeHash: 'h-mod1-2', files: ['mod1/a.mjs'] },
    { id: 'architecture-security', kind: 'architecture', scopeHash: 'h-arch', files: ['mod0/a.mjs', 'mod1/a.mjs'] },
    { id: 'source-linked', kind: 'source', scopeHash: 'h-linked', files: ['mod3/a.mjs'] },
    { id: 'source-unrelated', kind: 'source', scopeHash: 'h-unrelated', files: ['mod5/a.mjs'] },
  ];
  const priorJobs = reviewJobs.map(j => ({ ...j }));
  const fBatch = { id: 'f-batch', path: 'mod1/a.mjs', line: 1, severity: 'high', status: 'open', jobId: 'source-mod1' };
  const fArchSibling = {
    id: 'f-arch-sibling',
    path: 'mod0/a.mjs',
    line: 1,
    severity: 'medium',
    status: 'open',
    jobId: 'architecture-security',
  };
  const fUnrelated = {
    id: 'f-unrelated',
    path: 'mod5/a.mjs',
    line: 1,
    severity: 'low',
    status: 'open',
    jobId: 'source-unrelated',
  };
  const state = {
    reviewJobs,
    reviews: [{ jobId: 'source-linked', scopeHash: 'h-linked', findings: ['f-batch'], files: ['mod3/a.mjs'] }],
    findings: [fBatch, fArchSibling, fUnrelated],
  };
  const { affectedJobIds } = markStaleFindings(state, priorJobs, { repairedBatch: [fBatch] });
  assert.ok(affectedJobIds.has('source-mod1'), 'Includes batch finding reporting job');
  assert.ok(affectedJobIds.has('source-mod1~second'), 'Includes paired twin scope');
  assert.ok(affectedJobIds.has('architecture-security'), 'Includes overlapping file job');
  assert.ok(affectedJobIds.has('source-linked'), 'Includes review-linked job');
  assert.ok(!affectedJobIds.has('source-unrelated'), 'Keeps unrelated scope unaffected');
  assert.equal(fBatch.status, 'pending_verification');
  assert.equal(fArchSibling.status, 'pending_verification');
  assert.equal(fUnrelated.status, 'open');
});

test('transitive importers (mod3->mod2->mod1) expand reserve and unbatched helper edit stops before partial post-repair reviews', async t => {
  const dir = await makeTenScopeRepo(t, { sharedImport: true });
  // Make mod3 import mod2 -> mod1 (2-edge / 3-module transitive chain: mod3 -> mod2 -> mod1).
  await writeFile(
    join(dir, 'mod3', 'a.mjs'),
    "import { a2 } from '../mod2/a.mjs';\nexport const a3 = () => a2() + 1;\n",
  );
  const { discover } = await import('../scripts/chalko/discovery.mjs');
  const { buildReviewJobs, targetedRepairJobs } = await import('../scripts/chalko/review-planner.mjs');
  const manifest = await discover(dir);
  const jobs = buildReviewJobs(manifest, 'full');
  const batchMod1 = [
    { id: 'src-mod1', path: 'mod1/a.mjs', line: 1, severity: 'high', origin: 'source', jobId: 'source-mod1' },
  ];
  const targeted = targetedRepairJobs(manifest, jobs, batchMod1);
  assert.ok(targeted.some(j => j.id === 'source-mod1'));
  assert.ok(
    targeted.some(j => j.id === 'source-mod2'),
    'Direct importer mod2 included',
  );
  assert.ok(
    targeted.some(j => j.id === 'source-mod3'),
    'Transitive 3-module importer mod3 included',
  );

  // Now test reserve undercount (calls AND tokens): batch is {mod1/a.mjs} only; maxAgentCalls=12 leaves 2 calls after 10 initial calls
  // (enough for 1 repair + 1 targeted review), but applyEdits ALSO modifies an unbatched shared helper imported by mod0, mod2..mod7!
  const helperDir = await makeTenScopeRepo(t);
  await mkdir(join(helperDir, 'shared'), { recursive: true });
  await writeFile(join(helperDir, 'shared', 'helper.mjs'), 'export const h = () => 1;\n');
  for (const idx of [0, 2, 3, 4, 5, 6, 7]) {
    await writeFile(
      join(helperDir, `mod${idx}`, 'a.mjs'),
      `import { h } from '../shared/helper.mjs';\nexport const a${idx} = () => h() + ${idx};\n`,
    );
  }
  const task = await createTask(helperDir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 12,
    repairStrategy: 'proposal',
  });
  const calls = [];
  const invokeAgent = makeFixedProvider(helperDir, {
    onCall: c => calls.push(c),
    initialFindingsFor: async (root, { isArch, paths }) => {
      if (isArch || !paths.includes('mod1/a.mjs')) return [];
      const text = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
      if (!text.includes('-1')) return [];
      return [
        {
          path: 'mod1/a.mjs',
          line: 1,
          severity: 'high',
          title: 'Defect a',
          expected: '1',
          actual: '-1',
          reproduction: ['read'],
          evidence: ['mod1/a.mjs:1'],
        },
      ];
    },
    repairEditsFor: async root => {
      const content = await readFile(join(root, 'mod1/a.mjs'), 'utf8');
      const { createHash } = await import('node:crypto');
      const expectedHash = createHash('sha256').update(content).digest('hex');
      return [{ path: 'mod1/a.mjs', expectedHash, content: 'export const a1 = () => 1;\n' }];
    },
  });
  const customApplyEdits = async () => {
    await writeFile(join(helperDir, 'mod1/a.mjs'), 'export const a1 = () => 1;\n');
    await writeFile(join(helperDir, 'shared/helper.mjs'), 'export const h = () => 2;\n');
    return { applied: ['mod1/a.mjs', 'shared/helper.mjs'] };
  };
  const out = await runTask(task, { executeCheck, invokeAgent, applyEdits: customApplyEdits });
  assert.equal(
    out.status,
    'blocked',
    'Must block immediately when unbatched edits exceed post-repair call budget: ' + out.stopReason,
  );
  assert.equal(out.stopDetail?.kind, 'budget_insufficient_for_scope');
  assert.equal(out.gate?.status, 'Blocked');
  assert.match(
    out.stopReason ?? '',
    /Post-repair verification requires \d+ call\(s\).*exceeding remaining task budget of 1 call\(s\)/i,
  );
  assert.match(
    out.stopReason ?? '',
    /repair edits are applied in the worktree but unverified/,
    'the person learns the tree holds unverified edits',
  );
  assert.equal(calls.filter(c => c.phase === 'post-repair').length, 0, 'Must dispatch 0 partial post-repair calls');

  // Token-budget overflow after unbatched edit (generous calls, tight maxTokens): also blocks before partial post-repair reviews!
  const tokTask = await createTask(helperDir, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 30,
    maxTokens: 25,
    repairStrategy: 'proposal',
  });
  await writeFile(join(helperDir, 'mod1/a.mjs'), 'export const a1 = () => -1;\n');
  await writeFile(join(helperDir, 'shared/helper.mjs'), 'export const h = () => 1;\n');
  const tokCalls = [];
  const tokOut = await runTask(tokTask, {
    executeCheck,
    invokeAgent: makeFixedProvider(helperDir, {
      onCall: c => tokCalls.push(c),
      initialFindingsFor: async (root, { isArch, paths }) =>
        !isArch && paths.includes('mod1/a.mjs') && (await readFile(join(root, 'mod1/a.mjs'), 'utf8')).includes('-1')
          ? [
              {
                path: 'mod1/a.mjs',
                line: 1,
                severity: 'high',
                title: 'Defect a',
                expected: '1',
                actual: '-1',
                reproduction: ['read'],
                evidence: ['mod1/a.mjs:1'],
              },
            ]
          : [],
      repairEditsFor: async root => {
        const { createHash } = await import('node:crypto');
        return [
          {
            path: 'mod1/a.mjs',
            expectedHash: createHash('sha256')
              .update(await readFile(join(root, 'mod1/a.mjs'), 'utf8'))
              .digest('hex'),
            content: 'export const a1 = () => 1;\n',
          },
        ];
      },
    }),
    applyEdits: customApplyEdits,
  });
  assert.equal(tokOut.status, 'blocked', tokOut.stopReason);
  assert.equal(tokOut.stopDetail?.kind, 'budget_insufficient_for_scope');
  assert.match(tokOut.stopReason ?? '', /exceeding remaining token budget.*applied in the worktree but unverified/i);
  assert.equal(
    tokCalls.filter(c => c.phase === 'post-repair').length,
    0,
    'Token overflow must also dispatch 0 partial post-repair calls',
  );
});

test('markStaleFindings and prunePostRepairReviews pin batchIds, fileReviewHashes diff, and sameScope', async () => {
  const { prunePostRepairReviews } = await import('../scripts/chalko/harness.mjs');
  // 1. batchIds.has(f.id) without jobId, sourceTransition, or matching job files
  const fOrphanBatch = { id: 'f-orphan-batch', path: 'unlisted/file.mjs', line: 1, severity: 'high', status: 'open' };
  const fFileDiff = {
    id: 'f-file-diff',
    path: 'orphan/a.mjs',
    line: 1,
    severity: 'medium',
    status: 'open',
    jobId: 'source-gone',
  };
  const fUntouched = {
    id: 'f-untouched',
    path: 'mod5/a.mjs',
    line: 1,
    severity: 'low',
    status: 'open',
    jobId: 'source-mod5',
  };
  const reviewJobs = [
    { id: 'source-mod5', kind: 'source', scopeHash: 'h-mod5-new', files: ['mod5/a.mjs'] },
    { id: 'source-mod2', kind: 'source', scopeHash: 'h-mod2', files: ['mod2/a.mjs'] },
  ];
  const priorJobs = [
    { id: 'source-mod5', kind: 'source', scopeHash: 'h-mod5-new', files: ['mod5/a.mjs'] },
    { id: 'source-mod2', kind: 'source', scopeHash: 'h-mod2', files: ['mod2/a.mjs'] },
  ];
  const state = {
    manifest: { fileReviewHashes: { 'orphan/a.mjs': 'hash-after', 'mod5/a.mjs': 'same' } },
    reviewJobs,
    reviews: [
      { jobId: 'source-mod5', scopeHash: 'h-mod5-old', findings: [], files: ['mod5/a.mjs'] },
      { jobId: 'source-mod2', scopeHash: 'h-mod2', findings: [], files: ['mod2/a.mjs'] },
    ],
    findings: [fOrphanBatch, fFileDiff, fUntouched],
  };
  const { affectedJobIds, changedFiles } = markStaleFindings(state, priorJobs, {
    priorManifest: { fileReviewHashes: { 'orphan/a.mjs': 'hash-before', 'mod5/a.mjs': 'same' } },
    repairedBatch: [fOrphanBatch],
  });
  assert.equal(
    fOrphanBatch.status,
    'pending_verification',
    'batchIds.has(f.id) must mark jobless batch finding pending_verification',
  );
  assert.ok(changedFiles.has('orphan/a.mjs'), 'fileReviewHashes diff must record changed file');
  assert.equal(
    fFileDiff.status,
    'pending_verification',
    'fileReviewHashes diff must invalidate finding in changed orphan file',
  );
  assert.equal(fUntouched.status, 'open');

  // 2. prunePostRepairReviews enforces sameScope even when jobId is NOT in affectedJobIds
  const kept = prunePostRepairReviews(state, affectedJobIds);
  assert.equal(kept.length, 1);
  assert.equal(
    kept[0].jobId,
    'source-mod2',
    'Current scopeHash review kept; stale scopeHash source-mod5 dropped by sameScope',
  );
});
