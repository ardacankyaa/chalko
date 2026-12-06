import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { main, parseArguments } from '../../scripts/chalko.mjs';
import { projectReadiness, unrunTestScripts } from '../../scripts/chalko/hooks.mjs';
import {
  createTask,
  runTask,
  saveTask,
  statusReport,
  reviewBudgetPlan,
  loadTask,
  repairCallReserve,
  repairReviewReserve,
} from '../../scripts/chalko/harness.mjs';
import { parseUiConfig, runUiCheck, UI_CAPTURE_PACKET } from '../../scripts/chalko/ui-check.mjs';
import { normalizeUsage } from '../../scripts/chalko/usage.mjs';
import { withVerdicts } from '../support/prior-verdicts.mjs';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const sha = b => createHash('sha256').update(b).digest('hex');

async function multiScopeProject(t, { withVisual = false, withExtraTests = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-pilot-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'server'));
  await mkdir(join(root, 'src/domain'), { recursive: true });
  await mkdir(join(root, 'docs'));
  for (let i = 0; i < 4; i++) {
    await writeFile(join(root, `src/domain/mod${i}.mjs`), `export const m${i} = ${i};\n`);
    await writeFile(join(root, `server/s${i}.mjs`), `export const s${i} = ${i};\n`);
    await writeFile(join(root, `docs/d${i}.md`), `# Doc ${i}\n` + 'Detail line.\n'.repeat(1400));
  }
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="en"><title>App</title><main><h1>App</h1></main></html>',
  );
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      type: 'module',
      scripts: {
        test: 'node -e 0',
        ...(withExtraTests
          ? { 'test:native': 'jest --runInBand', 'test:all': 'npm test && npm run test:native', 'test:watch': 'vitest' }
          : {}),
      },
    }),
  );
  if (withVisual) {
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({
        checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
        visualReview: {
          packet: '.chalko/captures/review.json',
          views: ['desktop'],
          criteria: 'Clear screen hierarchy.',
        },
      }),
    );
  }
  return root;
}

test('budget-scope feasibility separates minimum mandatory calls from reserves and refuses undersized non-partial launches', async t => {
  const root = await multiScopeProject(t, { withVisual: true, withExtraTests: true });
  const preview = await projectReadiness(root, { options: { trustChecks: true, maxAgentCalls: 20, smokeCalls: 18 } });
  assert.ok(preview.review.scopes >= 3);
  assert.equal(preview.review.visualCalls, 1);
  assert.equal(preview.review.qualificationReserve, 18);
  assert.equal(preview.review.availableWorkflowCalls, 2);
  assert.equal(preview.review.minimumMandatoryCalls, preview.review.scopes + 1);
  assert.ok(preview.review.estimatedFullCompletionCalls > preview.review.minimumMandatoryCalls);
  assert.equal(preview.review.fitsMinimumMandatory, false);
  assert.ok(preview.warnings.some(w => /Budget-scope mismatch/.test(w)));
  assert.deepEqual(preview.unrunTestScripts, ['test:all', 'test:native']);

  const parsedRefused = parseArguments(['audit', root, '--trust-checks', '--max-calls', '2', '--smoke-calls', '2']);
  assert.equal(parsedRefused.options.partialAudit, undefined);
  assert.equal(parsedRefused.options.smokeCalls, 2);
  assert.equal(parsedRefused.options.requireScopeBudgetFit, true);

  const blockedTask = await createTask(root, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 2,
    smokeCalls: 2,
    requireScopeBudgetFit: true,
  });
  let dispatched = 0;
  await runTask(blockedTask, {
    executeCheck: async ({ command }) => ({
      command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    }),
    invokeAgent: async () => {
      dispatched++;
      throw Error('Should not dispatch model calls');
    },
  });
  assert.equal(dispatched, 0);
  assert.equal(blockedTask.calls, 0);
  assert.equal(blockedTask.status, 'blocked');
  assert.equal(blockedTask.stopDetail?.kind, 'budget_insufficient_for_scope');
});

test('explicit --partial-audit allows bounded partial progress and never reports full verification', async t => {
  const root = await multiScopeProject(t, { withExtraTests: true });
  const parsed = parseArguments(['audit', root, '--trust-checks', '--max-calls', '2', '--partial-audit']);
  assert.equal(parsed.options.partialAudit, true);

  const partial = await createTask(root, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 2,
    partialAudit: true,
  });
  const seenJobs = [];
  await runTask(partial, {
    executeCheck: async ({ command }) => ({
      command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    }),
    invokeAgent: async o => {
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      seenJobs.push(files);
      return {
        status: 'completed',
        providerInvoked: true,
        usage: normalizeUsage(
          { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 },
          { adapter: 'claude', scope: 'call' },
        ),
        exitCode: 0,
        text: JSON.stringify({
          findings: [],
          reviewedFiles: files,
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'Partial',
        }),
      };
    },
  });
  assert.equal(seenJobs.length, 2);
  const report = await statusReport(partial);
  assert.equal(report.partialAudit, true);
  assert.equal(report.auditScope, 'partial');
  assert.notEqual(report.gate.status, 'Verified');
  assert.match(report.gate.scope, /partial audit/i);
  assert.ok(report.scopeCoverage.unreviewedScopes.length >= 1);
  assert.deepEqual(report.unrunTestScripts, ['test:all', 'test:native']);
  assert.ok(report.coverageLimits.some(l => l.jobId === 'checks' && /test:native/.test(l.limit)));
  assert.ok(report.coverageLimits.some(l => l.jobId === 'scope-coverage'));
});

test('multi-scope tasks run architecture-security and early visual review first, then re-verify visuals after edits with per-call token breakdown', async t => {
  const root = await multiScopeProject(t, { withVisual: true });
  const fixTask = await createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 20,
    repairStrategy: 'proposal',
  });
  const order = [];
  let edited = false;

  await runTask(fixTask, {
    executeCheck: async ({ command }) => {
      const startedAt = new Date().toISOString();
      if (command.includes('capture.mjs')) {
        await mkdir(join(root, '.chalko/captures'), { recursive: true });
        const img = edited ? Buffer.concat([png, Buffer.from([1])]) : png;
        await writeFile(join(root, '.chalko/captures/desktop.png'), img);
        const capture = JSON.stringify({
          schema: 1,
          revision: (await loadTask(root)).revision,
          capturedAt: new Date().toISOString(),
          views: [{ id: 'desktop', path: '.chalko/captures/desktop.png', sha256: sha(img) }],
        });
        await writeFile(join(root, '.chalko/captures/review.json'), capture);
        return {
          command,
          status: 'passed',
          exitCode: 0,
          startedAt,
          finishedAt: new Date().toISOString(),
          output: 'CHALKO_CAPTURE_SHA256 ' + sha(capture),
        };
      }
      return { command, status: 'passed', exitCode: 0, startedAt, finishedAt: new Date().toISOString(), output: 'ok' };
    },
    invokeAgent: async o => {
      const usage = normalizeUsage(
        { input_tokens: 4, output_tokens: 30, cache_read_input_tokens: 200, cache_creation_input_tokens: 80 },
        { adapter: 'claude', scope: 'call' },
      );
      if (o.purpose === 'visual-review') {
        order.push('visual-review');
        const img = await readFile(join(root, '.chalko/captures/desktop.png'));
        return {
          status: 'completed',
          usage,
          imageCleanup: { complete: true },
          imageReceipts: [{ id: 'desktop', sha256: sha(img), width: 1, height: 1, bytes: img.length }],
          text: JSON.stringify({
            reviewedImages: ['desktop'],
            improvementReviews: [{ imageId: 'desktop', status: 'reviewed', observation: 'Checked' }],
            opportunities: [],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({ imageId: 'desktop', dimension, status: 'pass', observation: 'Clean' }),
            ),
            findings: [],
            summary: 'Visual checked',
            limits: ['Static view'],
          }),
        };
      }
      if (o.purpose === 'edit-proposal') {
        order.push('edit-proposal');
        const cur = await readFile(join(root, 'server/s0.mjs'), 'utf8');
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            edits: [{ path: 'server/s0.mjs', expectedHash: sha(cur), content: 'export const s0 = 2;\n' }],
            summary: 'Fixed',
          }),
        };
      }
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      const arch = o.prompt.includes('architecture/security:');
      order.push(arch ? 'architecture-security' : 'source');
      if (!edited && !arch && files.includes('server/s0.mjs')) {
        edited = true;
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            findings: [
              {
                path: 'server/s0.mjs',
                line: 1,
                title: 'Fix constant',
                severity: 'medium',
                expected: '2',
                actual: '0',
                reproduction: ['Read server/s0.mjs'],
                evidence: ['server/s0.mjs:1'],
              },
            ],
            reviewedFiles: files,
            summary: 'Found defect',
          }),
        };
      }
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          usage,
          text: JSON.stringify({
            findings: [],
            reviewedFiles: files,
            reviewedObjectives: arch ? ['source', 'architecture', 'security'] : undefined,
            summary: 'Clean',
          }),
        },
        () => false,
      );
    },
  });

  assert.equal(order[0], 'source', 'server/core runtime scope runs first');
  assert.equal(
    order[1],
    'architecture-security',
    'architecture-security runs immediately before remaining source/docs slices',
  );
  assert.equal(order[2], 'visual-review', 'early initial visual inspection runs right after architecture-security');
  assert.equal(
    order.filter(x => x === 'visual-review').length,
    2,
    'early pre-edit visual review never skips post-edit final visual verification; order=' +
      JSON.stringify(order) +
      ' status=' +
      fixTask.status +
      ' stop=' +
      fixTask.stopReason,
  );

  const report = await statusReport(fixTask);
  assert.equal(report.gate.status, 'Verified', JSON.stringify({ stop: fixTask.stopReason, gate: report.gate }));
  assert.equal(report.visualReview.verificationStage, 'final_post_edit');
  assert.equal(report.visualReview.replacesFinalVerification, true);
  assert.ok(report.calls.length > 0);
  for (const call of report.calls) {
    assert.ok(call.tokenBreakdown);
    assert.equal(typeof call.tokenBreakdown.inputTokens, 'number');
    assert.equal(typeof call.tokenBreakdown.cachedInputTokens, 'number');
    assert.equal(typeof call.tokenBreakdown.cacheWriteInputTokens, 'number');
    assert.equal(typeof call.tokenBreakdown.outputTokens, 'number');
    assert.equal(typeof call.promptBytes, 'number');
    assert.equal(typeof call.inlineContextBytes, 'number');
  }
  assert.ok(report.usageByStage['source-review'].promptBytes > 0);
  assert.ok(report.usageByStage['source-review'].files > 0);
  assert.ok(Array.isArray(report.usageByStage['source-review'].scopes));
});

test('ui-check enforces narrow allowedLocalOrigins and reports blocked auth requests and unloaded images as coverage limits', async t => {
  assert.throws(
    () => parseUiConfig({ url: 'http://127.0.0.1:4000/', allowedLocalOrigins: ['http://example.com:8093'] }),
    /127\.0\.0\.1\|localhost\|\[::1\]:PORT/,
  );
  assert.throws(
    () => parseUiConfig({ url: 'http://127.0.0.1:4000/', services: [{ url: 'http://127.0.0.1:8093/', start: [] }] }),
    /nonempty argv/,
  );

  const authPort = await new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ ok: true }));
    });
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
  let authHits = 0;
  const authServer = http.createServer((req, res) => {
    authHits++;
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ user: null }));
  });
  await new Promise(r => authServer.listen(authPort, '127.0.0.1', r));
  t.after(() => {
    authServer.closeAllConnections?.();
    authServer.close();
  });

  const root = await mkdtemp(join(tmpdir(), 'chalko-ui-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'index.html'),
    `<!doctype html><html lang="en"><title>Media & Auth</title><main><h1>Shop</h1><img src="https://127.0.0.1:1/unreachable-pic.png" alt="Product" width="80" height="80"><div style="height:6000px"></div><img loading="lazy" src="https://127.0.0.1:1/lazy-pic.png" alt="Lazy product" width="80" height="80"><script>fetch("http://127.0.0.1:${authPort}/auth/me").catch(()=>{});</script></main></html>`,
  );

  const blockedRun = await runUiCheck(root, { config: parseUiConfig({ static: '.', viewports: [[800, 600]] }) });
  assert.equal(
    blockedRun.passed,
    true,
    'static check passes without white-box image heuristics: ' + JSON.stringify(blockedRun.views.map(v => v.problems)),
  );
  assert.equal(authHits, 0, 'unconfigured localhost port remains blocked');
  assert.ok(blockedRun.blockedRequests.some(r => r.includes(`127.0.0.1:${authPort}/auth/me`)));
  assert.equal(blockedRun.brokenImages, 1);
  assert.equal(blockedRun.views[0].metrics['layout.emptyBlocks'], 1);
  assert.equal(blockedRun.incompleteImages, 1);
  assert.equal(blockedRun.unloadedImages, 1);
  assert.ok(blockedRun.coverageLimits.some(l => /auth\/API states remain unverified/i.test(l)));
  assert.ok(blockedRun.coverageLimits.some(l => /Incomplete media load: 1 of 2/i.test(l)));
  assert.match(blockedRun.text, /Coverage limit: blocked non-allowed request/);

  const allowedRun = await runUiCheck(root, {
    config: parseUiConfig({
      static: '.',
      viewports: [[800, 600]],
      allowedLocalOrigins: [`http://127.0.0.1:${authPort}`],
    }),
  });
  assert.equal(allowedRun.passed, true);
  assert.ok(authHits >= 1, 'explicitly allowed loopback origin receives requests');
  assert.equal(allowedRun.blockedRequests.length, 0);
  assert.equal(allowedRun.brokenImages, 1);
  assert.equal(allowedRun.unloadedImages, 1);

  const svcPort = await new Promise((resolve, reject) => {
    const s = http.createServer((q, res) => res.end());
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
  await writeFile(
    join(root, 'svc.mjs'),
    `import http from 'node:http'; http.createServer((req,res)=>{res.setHeader('access-control-allow-origin','*');res.setHeader('content-type','application/json');if(req.url==='/health'){res.end(JSON.stringify({ok:true}));return;}res.end(JSON.stringify({user:'ok'}));}).listen(${svcPort},'127.0.0.1');`,
  );
  await writeFile(
    join(root, 'index.html'),
    `<!doctype html><html lang="en"><title>Svc</title><main><h1>Svc</h1><div id="out">pending</div><script>fetch("http://127.0.0.1:${svcPort}/auth/me").then(r=>r.json()).then(d=>{document.getElementById("out").textContent=d.user;}).catch(()=>{});</script></main></html>`,
  );
  const svcRun = await runUiCheck(root, {
    config: parseUiConfig({
      static: '.',
      viewports: [[800, 600]],
      services: [
        { id: 'auth', url: `http://127.0.0.1:${svcPort}/health`, start: ['node', 'svc.mjs'], readyPath: '/health' },
      ],
    }),
  });
  assert.equal(svcRun.passed, true);
  assert.equal(svcRun.blockedRequests.length, 0);
  assert.equal(svcRun.brokenImages, 0);
  assert.equal(svcRun.unloadedImages, 0);
});

test('resumed full-scope tasks enforce remaining mandatory scopes against remaining call budget while respecting barriers, partial-audit and source invalidation', async t => {
  const passCheck = async ({ command }) => ({
    command,
    status: 'passed',
    exitCode: 0,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    output: 'ok',
  });
  const okUsage = () =>
    normalizeUsage(
      { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { adapter: 'claude', scope: 'call' },
    );
  const reviewReply = o => {
    const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      providerInvoked: true,
      usage: okUsage(),
      exitCode: 0,
      text: JSON.stringify({
        findings: [],
        reviewedFiles: files,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'Clean',
      }),
    };
  };

  // 1 & 2. Insufficient budget on resumed task (calls=1 spent, 4 remaining mandatory scopes, total max=2 -> remaining=1): zero extra calls.
  {
    const root = await multiScopeProject(t);
    const task = await createTask(root, 'audit', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 1,
      partialAudit: false,
      requireScopeBudgetFit: true,
    });
    let initialDispatches = 0;
    await runTask(task, {
      executeCheck: passCheck,
      invokeAgent: async o => {
        initialDispatches++;
        return reviewReply(o);
      },
    });
    assert.equal(initialDispatches, 0, 'new task with insufficient budget makes zero calls');
    assert.equal(task.status, 'blocked');
    assert.equal(task.stopDetail?.kind, 'budget_insufficient_for_scope');

    // Run 1 legitimate call (simulating an interrupted/paused partial progress run on full-scope task, e.g. quota stop after 1 scope of 5)
    const active = await createTask(root, 'audit', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 2,
      requireScopeBudgetFit: false,
    });
    let count = 0;
    await runTask(active, {
      executeCheck: passCheck,
      invokeAgent: async o => {
        count++;
        if (count === 1) return reviewReply(o);
        return {
          status: 'quota',
          providerInvoked: false,
          reason: 'rate_limit',
          retryAt: new Date(Date.now() - 1000).toISOString(),
          text: '',
        };
      },
    });
    let saved = await loadTask(root);
    assert.equal(saved.calls, 1);
    assert.equal(saved.reviews.length, 1);
    assert.equal(saved.usage.unknownCalls, 0);

    // Clear quota wait as expired and resume under strict full-scope budget fit (maxAgentCalls=2 -> remaining=1 vs 4 pending scopes)
    saved.retryAt = new Date(Date.now() - 1000).toISOString();
    saved.options.requireScopeBudgetFit = true;
    saved.options.partialAudit = false;
    await saveTask(saved);

    let resumedCalls = 0;
    const resumed = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async () => {
        resumedCalls++;
        throw Error('Should not dispatch extra calls when remaining budget cannot fit remaining mandatory scopes');
      },
    });
    assert.equal(resumedCalls, 0, 'resumed task with insufficient remaining budget makes zero additional calls');
    assert.equal(resumed.calls, 1, 'prior calls must not be reset');
    assert.equal(resumed.options.maxAgentCalls, 2, 'budget must not auto-expand');
    assert.equal(resumed.options.partialAudit, false, 'must not silently switch to partial-audit');
    assert.equal(resumed.auditScope, undefined);
    assert.equal(resumed.usage.totalBudgetTokens, 20);
    assert.equal(resumed.status, 'blocked');
    assert.equal(resumed.stopDetail?.kind, 'budget_insufficient_for_scope');
    assert.equal(resumed.stopDetail?.pendingScopes, 4);
    assert.equal(resumed.stopDetail?.availableWorkflowCalls, 1);
    assert.match(resumed.stopReason, /pass --max-calls 5\+/);

    // Barriers preserved: user pause stays paused, unknown usage stays blocked under cap, unconfirmed termination stays blocked
    const paused = await loadTask(root);
    paused.status = 'paused';
    paused.stopReason = 'User paused';
    await saveTask(paused);
    const afterPause = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async () => {
        throw Error('unreachable');
      },
    });
    assert.equal(afterPause.status, 'paused');

    const capped = await loadTask(root);
    capped.status = 'needs_review';
    capped.reviewFailures = [];
    capped.options.maxTokens = 1000;
    capped.usage.unknownCalls = 1;
    await saveTask(capped);
    const afterUnknown = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async () => {
        throw Error('unreachable');
      },
    });
    assert.equal(afterUnknown.usage.unknownCalls, 1);
    assert.equal(afterUnknown.status, 'needs_review');
    assert.equal(afterUnknown.stopDetail?.kind, 'usage_unknown_under_cap');

    // If an incomplete scope failure is also recorded alongside unknown usage under cap, blocked incomplete-scope state is preserved
    const cappedWithFailure = await loadTask(root);
    const failedJob = cappedWithFailure.reviewJobs.find(
      j => !cappedWithFailure.reviews.some(r => r.jobId === j.id && r.scopeHash === j.scopeHash),
    );
    cappedWithFailure.reviewFailures = [
      {
        jobId: failedJob.id,
        scopeHash: failedJob.scopeHash,
        revision: cappedWithFailure.revision,
        reason: 'usage_limit_reached',
      },
    ];
    await saveTask(cappedWithFailure);
    const afterUnknownBlocked = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async () => {
        throw Error('unreachable');
      },
    });
    assert.equal(afterUnknownBlocked.usage.unknownCalls, 1);
    assert.equal(afterUnknownBlocked.status, 'blocked');
    assert.match(afterUnknownBlocked.stopReason, /Incomplete review scopes:/);

    const unconfirmed = await loadTask(root);
    unconfirmed.options.maxTokens = null;
    unconfirmed.usage.unknownCalls = 0;
    unconfirmed.reviewFailures = [];
    unconfirmed.interruption = {
      termination: 'unconfirmed',
      stopRequestedAt: new Date().toISOString(),
      processes: [{ pid: 999999, confirmed: false }],
      terminationUnconfirmed: [999999],
    };
    await saveTask(unconfirmed);
    const afterRecoveryBlock = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async () => {
        throw Error('unreachable');
      },
    });
    assert.equal(afterRecoveryBlock.status, 'blocked');
    assert.equal(afterRecoveryBlock.stopDetail?.kind, 'process_termination_unconfirmed');

    // CLI `resume` upgrades legacy non-fitted checkpoint to enforce remaining scope budget without invoking any provider
    const legacy = await loadTask(root);
    delete legacy.interruption;
    legacy.status = 'needs_review';
    legacy.options.requireScopeBudgetFit = false;
    await saveTask(legacy);
    const cliExit = await main(['resume', root, '--max-calls', '2']);
    assert.equal(cliExit, 3);
    const afterCli = await loadTask(root);
    assert.equal(afterCli.calls, 1);
    assert.equal(afterCli.stopDetail?.kind, 'budget_insufficient_for_scope');
  }

  // 3. Valid completed reviews count toward remaining mandatory work so tight remaining budget resumes normally
  {
    const root = await multiScopeProject(t);
    const task = await createTask(root, 'audit', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 3,
      partialAudit: true,
    });
    let run1 = 0;
    await runTask(task, {
      executeCheck: passCheck,
      invokeAgent: async o => {
        run1++;
        return reviewReply(o);
      },
    });
    assert.equal(run1, 3);
    assert.equal(task.reviews.length, 3);

    const next = await loadTask(root);
    next.options.maxAgentCalls = 5; // 2 remaining for 2 remaining scopes
    next.options.partialAudit = false;
    next.options.requireScopeBudgetFit = true;
    delete next.auditScope;
    await saveTask(next);

    let run2 = 0;
    const finished = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async o => {
        run2++;
        return reviewReply(o);
      },
    });
    assert.equal(run2, 2);
    assert.equal(finished.calls, 5);
    assert.equal(finished.status, 'verified');
    assert.equal((await statusReport(finished)).gate.status, 'Verified');
  }

  // 4. Explicit --partial-audit preserves bounded partial execution and never certifies Verified
  {
    const root = await multiScopeProject(t);
    const partial = await createTask(root, 'audit', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 2,
      partialAudit: true,
      requireScopeBudgetFit: true,
    });
    let step1 = 0;
    await runTask(partial, {
      executeCheck: passCheck,
      invokeAgent: async o => {
        step1++;
        return reviewReply(o);
      },
    });
    assert.equal(step1, 2);
    assert.equal(partial.auditScope, 'partial');

    const resumedPartial = await loadTask(root);
    resumedPartial.options.maxAgentCalls = 5;
    resumedPartial.options.partialAudit = true;
    await saveTask(resumedPartial);
    let step2 = 0;
    const donePartial = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async o => {
        step2++;
        return reviewReply(o);
      },
    });
    assert.equal(step2, 3);
    const report = await statusReport(donePartial);
    assert.equal(report.partialAudit, true);
    assert.notEqual(report.gate.status, 'Verified');
  }

  // 5. Source modification invalidates affected completed review so it is counted as pending again
  {
    const root = await multiScopeProject(t);
    const first = await createTask(root, 'audit', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 2,
      partialAudit: true,
    });
    await runTask(first, { executeCheck: passCheck, invokeAgent: async o => reviewReply(o) });
    assert.equal(first.calls, 2);
    assert.equal(first.reviews.length, 2);

    // Edit docs/d0.md (affects docs scope, NOT server/src/domain if source-server & source-src-domain were first, OR edit server/s0.mjs directly)
    await writeFile(join(root, 'server/s0.mjs'), 'export const s0 = 999;\n');

    const resumed = await loadTask(root);
    resumed.options.maxAgentCalls = 5; // 3 remaining calls: would fit 3 scopes if 2 reviews stayed valid, but editing server/s0.mjs leaves 4 pending scopes!
    resumed.options.partialAudit = false;
    resumed.options.requireScopeBudgetFit = true;
    delete resumed.auditScope;
    await saveTask(resumed);

    let extraCalls = 0;
    const blocked = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async () => {
        extraCalls++;
        throw Error('Invalidated review must not count as completed');
      },
    });
    assert.equal(extraCalls, 0);
    assert.equal(blocked.calls, 2);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.stopDetail?.kind, 'budget_insufficient_for_scope');
    assert.equal(blocked.stopDetail?.pendingScopes, 4);
    assert.equal(blocked.stopDetail?.availableWorkflowCalls, 3);

    // Increasing maxAgentCalls to 6 (4 remaining) covers the invalidated scope + remaining 3 without re-running the intact completed scope
    blocked.options.maxAgentCalls = 6;
    await saveTask(blocked);
    let finalCalls = 0;
    const completed = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async o => {
        finalCalls++;
        return reviewReply(o);
      },
    });
    assert.equal(finalCalls, 4);
    assert.equal(completed.calls, 6);
    assert.equal(completed.status, 'verified');
  }

  // 6. Fix-mode post-repair resume with pending_verification findings requires only remaining verification scopes (not an extra repair reserve)
  {
    const root = await multiScopeProject(t);
    const fixTask = await createTask(root, 'fix', {
      adapter: 'claude',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 8,
      repairStrategy: 'proposal',
      requireScopeBudgetFit: true,
    });
    let repaired = false;
    await runTask(fixTask, {
      executeCheck: passCheck,
      invokeAgent: async o => {
        if (o.purpose === 'edit-proposal') {
          const cur = await readFile(join(root, 'server/s0.mjs'), 'utf8');
          return {
            status: 'completed',
            providerInvoked: true,
            usage: okUsage(),
            text: JSON.stringify({
              edits: [{ path: 'server/s0.mjs', expectedHash: sha(cur), content: 'export const s0 = 1;\n' }],
              summary: 'Fixed',
            }),
          };
        }
        const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
        const arch = o.prompt.includes('architecture/security:');
        if (!repaired && !arch && files.includes('server/s0.mjs')) {
          repaired = true;
          return {
            status: 'completed',
            providerInvoked: true,
            usage: okUsage(),
            text: JSON.stringify({
              findings: [
                {
                  path: 'server/s0.mjs',
                  line: 1,
                  title: 'Fix value',
                  severity: 'medium',
                  expected: '1',
                  actual: '0',
                  reproduction: ['Read server/s0.mjs'],
                  evidence: ['server/s0.mjs:1'],
                },
              ],
              reviewedFiles: files,
              summary: 'Defect',
            }),
          };
        }
        return withVerdicts(o.prompt, reviewReply(o), () => false);
      },
    });
    assert.equal(repaired, true);
    assert.equal(fixTask.calls, 5, '5 initial reviews; repairReserve stops before repair at 3 remaining');
    fixTask.options.maxAgentCalls = 11; // authorize repair call, then pause right after edit to test tight post-repair verification resume
    let postRepairPause = false;
    await runTask(fixTask, {
      executeCheck: passCheck,
      invokeAgent: async o => {
        if (o.purpose === 'edit-proposal') {
          postRepairPause = true;
          const cur = await readFile(join(root, 'server/s0.mjs'), 'utf8');
          return {
            status: 'completed',
            providerInvoked: true,
            usage: okUsage(),
            text: JSON.stringify({
              edits: [{ path: 'server/s0.mjs', expectedHash: sha(cur), content: 'export const s0 = 1;\n' }],
              summary: 'Fixed',
            }),
          };
        }
        if (postRepairPause) {
          postRepairPause = false;
          return {
            status: 'quota',
            providerInvoked: false,
            reason: 'rate_limit',
            retryAt: new Date(Date.now() - 1000).toISOString(),
            text: '',
          };
        }
        return withVerdicts(o.prompt, reviewReply(o), () => false);
      },
    });
    const postRepair = await loadTask(root);
    assert.equal(postRepair.calls, 6);
    assert.equal(postRepair.repairs.length, 1);
    assert.equal(postRepair.findings[0].status, 'pending_verification');
    // Exactly 2 calls remain (max 8 - spent 6 = 2) for the 2 invalidated scopes (source-server + architecture-security); pending_verification must not add minimumRepairReserve
    postRepair.retryAt = new Date(Date.now() - 1000).toISOString();
    postRepair.options.maxAgentCalls = 8;
    await saveTask(postRepair);
    const verifiedFix = await runTask(await loadTask(root), {
      executeCheck: passCheck,
      invokeAgent: async o => withVerdicts(o.prompt, reviewReply(o), () => false),
    });
    assert.equal(verifiedFix.calls, 8);
    assert.equal(
      verifiedFix.status,
      'verified',
      'post-repair verification fits exact remaining 2 calls without bogus minimumRepairReserve on pending_verification',
    );
  }
});

test('the fix-mode budget plan reserves exactly what the repair gate requires, so a plan that fits is never stopped at the repair reserve', async t => {
  const passCheck = async ({ command }) => ({
    command,
    status: 'passed',
    exitCode: 0,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    output: 'ok',
  });
  const okUsage = () =>
    normalizeUsage(
      { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { adapter: 'claude', scope: 'call' },
    );
  const root = await multiScopeProject(t);
  const task = await createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 8,
    repairStrategy: 'proposal',
    requireScopeBudgetFit: true,
  });
  const scopes = task.reviewJobs.length;
  assert.equal(scopes, 5);

  // Before any finding: a clean audit fits 8 calls, but one repair round needs 5 reviews + 1 repair + 5 final reviews.
  const fresh = reviewBudgetPlan(task.manifest, {
    mode: 'fix',
    reviewStrategy: task.options.reviewStrategy,
    reviewContext: task.options.reviewContext,
    maxAgentCalls: 8,
    jobs: task.reviewJobs,
  });
  assert.equal(fresh.minimumMandatoryCalls, scopes);
  assert.equal(fresh.fitsMinimumMandatory, true);
  assert.equal(fresh.repairRoundReserve, 1 + scopes);
  assert.equal(fresh.minimumRepairRoundCalls, 2 * scopes + 1);
  assert.equal(fresh.fitsRepairRound, false);
  assert.ok(
    fresh.estimatedFullCompletionCalls >= fresh.minimumRepairRoundCalls,
    'the estimate covers at least the first repair round',
  );
  assert.equal(
    reviewBudgetPlan(task.manifest, { mode: 'fix', maxAgentCalls: 11, jobs: task.reviewJobs }).fitsRepairRound,
    true,
  );

  let seeded = false;
  const reviewer = async o => {
    const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    if (!seeded && !o.prompt.includes('architecture/security:') && files.includes('server/s0.mjs')) {
      seeded = true;
      return {
        status: 'completed',
        providerInvoked: true,
        usage: okUsage(),
        exitCode: 0,
        text: JSON.stringify({
          findings: [
            {
              path: 'server/s0.mjs',
              line: 1,
              title: 'Fix value',
              severity: 'medium',
              expected: '1',
              actual: '0',
              reproduction: ['Read server/s0.mjs'],
              evidence: ['server/s0.mjs:1'],
            },
          ],
          reviewedFiles: files,
          summary: 'Defect',
        }),
      };
    }
    return withVerdicts(
      o.prompt,
      {
        status: 'completed',
        providerInvoked: true,
        usage: okUsage(),
        exitCode: 0,
        text: JSON.stringify({
          findings: [],
          reviewedFiles: files,
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'Clean',
        }),
      },
      () => false,
    );
  };
  await runTask(task, { executeCheck: passCheck, invokeAgent: reviewer });
  assert.equal(task.calls, scopes);
  assert.match(
    task.stopReason,
    /Agent call budget reserved for final source review/,
    'the first run stops at the repair gate with 3 calls left',
  );

  // With a repair pending, the plan and the repair gate agree at every budget.
  const saved = await loadTask(root);
  for (let max = scopes; max <= scopes + 2 * (1 + scopes); max++) {
    saved.options.maxAgentCalls = max;
    const plan = (await statusReport(saved)).budgetPlan;
    assert.equal(plan.pendingScopes, 0);
    assert.equal(plan.minimumRepairReserve, repairCallReserve({ scopes, visualCalls: 0 }));
    assert.equal(
      plan.fitsMinimumMandatory,
      repairReviewReserve(saved) === null,
      'plan and repair gate disagree at --max-calls ' + max,
    );
  }

  // Resuming with the same 8 calls is refused up front with the true reserve, at zero new calls.
  saved.options.maxAgentCalls = 8;
  saved.status = 'needs_review';
  await saveTask(saved);
  let dispatched = 0;
  const refused = await runTask(await loadTask(root), {
    executeCheck: passCheck,
    invokeAgent: async () => {
      dispatched++;
      throw Error('must not dispatch');
    },
  });
  assert.equal(dispatched, 0);
  assert.equal(refused.calls, scopes);
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.stopDetail?.kind, 'budget_insufficient_for_scope');
  assert.equal(refused.stopDetail?.minimumRepairReserve, 1 + scopes);
  assert.match(
    refused.stopReason,
    /repair\/verify reserve of 6 \(1 repair \+ 5 final review scope\(s\)\), the same reserve the repair gate requires/,
  );
  assert.match(refused.stopReason, /pass --max-calls 11\+/);

  // With the suggested 11 calls the plan fits and the repair is dispatched rather than stopped at the reserve.
  refused.options.maxAgentCalls = 11;
  await saveTask(refused);
  let proposals = 0;
  const repaired = await runTask(await loadTask(root), {
    executeCheck: passCheck,
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        proposals++;
        const cur = await readFile(join(root, 'server/s0.mjs'), 'utf8');
        return {
          status: 'completed',
          providerInvoked: true,
          usage: okUsage(),
          text: JSON.stringify({
            edits: [{ path: 'server/s0.mjs', expectedHash: sha(cur), content: 'export const s0 = 1;\n' }],
            summary: 'Fixed',
          }),
        };
      }
      return reviewer(o);
    },
  });
  assert.equal(proposals, 1);
  assert.notEqual(repaired.stopDetail?.kind, 'budget_insufficient_for_scope');
  assert.doesNotMatch(repaired.stopReason ?? '', /Agent call budget reserved/);
});

test('preflight and createTask match review strategy, review context, scope jobs and minimumMandatoryCalls for CLI defaults and explicit options while preserving gate entry mode', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-preflight-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'server'));
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'docs'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node --test server/auth.test.mjs' } }),
  );
  await writeFile(join(root, 'server/auth.mjs'), 'export function auth() { return true; }\n');
  await writeFile(join(root, 'server/start.mjs'), 'import { auth } from "./auth.mjs"; export default auth;\n');
  await writeFile(join(root, 'server/auth.test.mjs'), 'import { auth } from "./auth.mjs";\n');
  await writeFile(join(root, 'scripts/start-account-service.mjs'), 'export async function ensure() {}\n');
  await writeFile(join(root, 'docs/ACCOUNTS.md'), '# Accounts\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      criteriaFiles: ['docs/ACCOUNTS.md'],
      checks: [{ id: 'test-accounts', command: ['npm', '--ignore-scripts', 'run', 'test'] }],
    }),
  );

  // 1. Default CLI options (codex): preflight MUST match createTask (independent/tools -> 2 scopes: source-0 + architecture-security)
  const cliPreDefault = await projectReadiness(root, {
    options: { adapter: 'codex' },
    harness: 'codex',
    clientMode: 'codex-exec',
  });
  const cliTaskDefault = await createTask(root, 'audit', { adapter: 'codex', clientMode: 'codex-exec' });
  assert.equal(cliPreDefault.review.reviewStrategy, cliTaskDefault.options.reviewStrategy);
  assert.equal(cliPreDefault.review.reviewContext, cliTaskDefault.options.reviewContext);
  assert.equal(cliPreDefault.review.scopes, cliTaskDefault.reviewJobs.length);
  assert.equal(cliPreDefault.review.minimumMandatoryCalls, cliTaskDefault.reviewJobs.length);
  assert.deepEqual(
    cliPreDefault.review.scopeJobs.map(j => ({ id: j.id, kind: j.kind, files: j.files })),
    cliTaskDefault.reviewJobs.map(j => ({ id: j.id, kind: j.kind, files: j.files })),
  );
  await rm(join(root, '.chalko'), { recursive: true, force: true });

  // 2. Explicit combined-inline / inline-small CLI options also match identically without calling models
  const cliPreInline = await projectReadiness(root, {
    options: { adapter: 'codex', reviewStrategy: 'combined-inline', reviewContext: 'inline-small', maxAgentCalls: 12 },
    harness: 'codex',
    clientMode: 'codex-exec',
  });
  const cliTaskInline = await createTask(root, 'fix', {
    adapter: 'codex',
    clientMode: 'codex-exec',
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
    maxAgentCalls: 12,
  });
  assert.equal(cliPreInline.review.reviewStrategy, 'combined-inline');
  assert.equal(cliPreInline.review.reviewContext, 'inline-small');
  assert.equal(cliPreInline.review.scopes, cliTaskInline.reviewJobs.length);
  assert.deepEqual(
    cliPreInline.review.scopeJobs.map(j => ({ id: j.id, kind: j.kind, files: j.files })),
    cliTaskInline.reviewJobs.map(j => ({ id: j.id, kind: j.kind, files: j.files })),
  );
  await rm(join(root, '.chalko'), { recursive: true, force: true });

  // 3. CLI parsed flags for preflight (--review-strategy / --review-context) and distinct Gate entry mode (--entry gate / entry:'gate')
  const parsedPre = parseArguments([
    'preflight',
    root,
    '--agent',
    'codex',
    '--review-strategy',
    'combined-inline',
    '--review-context',
    'inline-small',
  ]);
  assert.equal(parsedPre.options.reviewStrategy, 'combined-inline');
  assert.equal(parsedPre.options.reviewContext, 'inline-small');

  const gatePre = await projectReadiness(root, {
    entry: 'gate',
    harness: 'codex',
    clientMode: 'codex-interactive',
    options: { adapter: 'codex' },
  });
  assert.equal(gatePre.review.entry, 'gate');
  assert.equal(gatePre.review.reviewStrategy, 'combined-inline');
  assert.equal(gatePre.review.reviewContext, 'inline-small');
  assert.equal(cliPreDefault.review.entry, 'cli');
});
