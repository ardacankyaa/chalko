import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentCommand,
  agentEnv,
  parseGateLog,
  gateMessages,
  reportUsage,
  sessionUsage,
  reviewerCalls,
  antigravityTranscript,
  criteria,
} from '../qa/gate-trial.mjs';
test('agents run headless with the recorded trial modes and never bypass permissions or hook trust', () => {
  const claude = agentCommand('claude', { exe: 'claude.exe', prompt: 'p', model: 'm', effort: 'medium', root: 'C:/x' }),
    codex = agentCommand('codex', { exe: 'codex.exe', prompt: 'p', model: 'm', effort: 'medium', root: 'C:/X' }),
    agy = agentCommand('antigravity', { exe: 'agy.exe', prompt: 'p', model: 'm', effort: null, root: 'C:/x' });
  assert.deepEqual(claude.slice(claude.indexOf('--permission-mode'), claude.indexOf('--permission-mode') + 2), [
    '--permission-mode',
    'acceptEdits',
  ]);
  assert.ok(codex.includes('workspace-write') && codex.includes('projects.\'c:/x\'.trust_level="trusted"'));
  assert.ok(agy.includes('accept-edits') && agy.includes('--sandbox') && !agy.includes('--effort'));
  for (const argv of [claude, codex, agy])
    assert.ok(!argv.some(a => /dangerously|bypass|skip-permissions/.test(a)), argv.join(' '));
  const trial = agentCommand('codex', {
    exe: 'codex.exe',
    prompt: 'p',
    model: 'm',
    effort: 'medium',
    root: 'C:/X',
    bypassHookTrust: true,
  });
  assert.deepEqual(
    trial.filter(a => /dangerously|bypass/.test(a)),
    ['--dangerously-bypass-hook-trust'],
    'the trial-only opt-in adds hook trust only, never approvals or sandbox bypass',
  );
  assert.equal(trial.at(-1), 'p');
  assert.throws(
    () => agentCommand('claude', { exe: 'claude.exe', prompt: 'p', model: 'm', root: 'C:/x', bypassHookTrust: true }),
    /only to Codex/,
  );
  assert.deepEqual(
    agentEnv({
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 's',
      ANTHROPIC_BASE_URL: 'u',
      CHALKO_GATE_ACTIVE: '1',
      CLAUDE_CODE_EXECPATH: 'c',
      PATH: 'p',
    }),
    { CLAUDE_CODE_EXECPATH: 'c', PATH: 'p' },
  );
});
test('gate decisions, permits, continuation items and the usage table are read from the recorded files', () => {
  const log =
    [
      { kind: 'permit', decision: 'approve' },
      { harness: 'claude', decision: 'continue', kind: 'findings', status: 'review', round: 1, items: 3 },
      { harness: 'claude', decision: 'allow', kind: 'session_verified', status: 'verified', round: 1 },
    ]
      .map(e => JSON.stringify(e))
      .join('\n') + '\n';
  const { decisions, permits } = parseGateLog(log);
  assert.deepEqual(permits, { approve: 1 });
  assert.deepEqual(
    decisions.map(d => d.kind),
    ['findings', 'session_verified'],
  );
  const continuation =
    'CHALKO completion gate (round 1/3): the work is not verified yet. Fix these items in the product, then finish again.\n1. [high] a\n2. [medium] b\nRules: x';
  const stream = [
    { type: 'user', message: { content: [{ type: 'text', text: 'Stop hook feedback:\n' + continuation }] } },
    { type: 'system', text: continuation },
    {
      type: 'result',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
      total_cost_usd: 0.5,
      num_turns: 7,
    },
    { type: 'system', systemMessage: 'CHALKO gate: Verified - 2/2' },
  ]
    .map(e => JSON.stringify(e))
    .join('\n');
  const m = gateMessages(stream);
  assert.equal(m.continuations.length, 1);
  assert.deepEqual(m.continuations[0].items, ['1. [high] a', '2. [medium] b']);
  assert.equal(m.continuations[0].round, 1);
  assert.equal(m.allows.length, 1);
  assert.deepEqual(sessionUsage('claude', stream), {
    source: 'result events',
    results: 1,
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 100,
    totalTokens: 115,
    costUsd: 0.5,
    turns: 7,
    durationMs: null,
    isError: false,
  });
  assert.equal(sessionUsage('codex', stream), null, 'missing usage stays unknown');
  const rows = reportUsage(
    'x\n## Usage per gate cycle\n| Cycle | Started | Continuations | Agent calls | Active minutes | Usage |\n|---|---|---|---|---|---|\n| abcd1234 (current) | t | 1 | 2 | 1.2 | 27946 measured tokens (input 10) |\n| ef | t | 0 | 1 | 0.1 | unknown measured tokens |\n\nUsage counts',
  );
  assert.deepEqual(
    rows.map(r => [r.calls, r.tokens]),
    [
      [2, 27946],
      [1, null],
    ],
  );
  const ok = criteria({
    decisions,
    grading: { passed: true, checks: Array(8).fill({ passed: true }) },
    timedOut: false,
    usageRows: rows,
    continuations: m.continuations,
  });
  assert.equal(ok.A1.passed, true);
  assert.equal(ok.A2.score, '8/8');
  assert.deepEqual(ok.A3.itemsPerRound, [2]);
  assert.equal(
    criteria({
      decisions: [decisions[0], { decision: 'continue', kind: 'low' }, decisions[1]],
      grading: null,
      timedOut: false,
      usageRows: [],
      continuations: [],
    }).A1.passed,
    true,
    'a once-per-cycle low-item continuation is a real round, not a failure',
  );
  const at = Date.parse('2026-11-08T20:47:30.000Z'),
    calls = reviewerCalls(
      [
        { name: at + '-9bfe693e-tests.json', data: { status: 'passed' } },
        {
          name: at + '-637fc41d-source-architecture.json',
          data: { status: 'completed', usage: { accountingStatus: 'complete', totalBudgetTokens: 12397 } },
        },
        { name: at + 60000 + '-aa-source-architecture.json', data: { status: 'failed', usage: null } },
      ],
      [{ at: '2026-11-08T20:47:42.046Z' }, { at: '2026-11-08T20:49:00.000Z' }],
    );
  assert.deepEqual(
    calls.map(c => [c.job, c.gateRun, c.tokens]),
    [
      ['source-architecture', 1, 12397],
      ['source-architecture', 2, null],
    ],
  );
  const agy = [
    {
      event: 'step_update',
      step_update: {
        conversation_id: '71904a97-c673-456c-96ad-fc5fee49b926',
        state: 'DONE',
        usage: { input_tokens: 2, output_tokens: 3 },
      },
    },
    {
      event: 'result',
      result: { status: 'SUCCESS', usage: { input_tokens: 48943, output_tokens: 7385, cache_read_tokens: 261368 } },
    },
  ]
    .map(e => JSON.stringify(e))
    .join('\n');
  assert.deepEqual(sessionUsage('antigravity', agy), {
    source: 'result event',
    status: 'SUCCESS',
    input_tokens: 48943,
    output_tokens: 7385,
    cache_read_tokens: 261368,
    steps: 1,
  });
  assert.equal(
    antigravityTranscript(agy, 'H').replaceAll('\\', '/'),
    'H/.gemini/antigravity-cli/brain/71904a97-c673-456c-96ad-fc5fee49b926/.system_generated/logs/transcript.jsonl',
  );
  const failOpen = criteria({
    decisions: [
      ...decisions.slice(0, 1),
      { decision: 'allow', kind: 'not_actionable', status: 'blocked', failed: true },
    ],
    grading: null,
    timedOut: false,
    usageRows: [],
    continuations: [],
  });
  assert.equal(failOpen.A1.passed, false);
  assert.equal(failOpen.A1.failOpenOrBlocked, 1);
  assert.equal(failOpen.A2.passed, false);
});

test('full-product trials add explicit UX acceptance and preserve the original profile', async () => {
  const { fullProductFiles } = await import('../qa/gate-trial.mjs'),
    { fixtureFor } = await import('../qa/bench/fixture.mjs'),
    { PRODUCT_ID } = await import('../qa/bench/product-fixture.mjs'),
    { PRODUCT_UX_CRITERIA } = await import('../qa/bench/product-ux-checks.mjs');
  const full = fullProductFiles(),
    original = fixtureFor(PRODUCT_ID);
  const config = JSON.parse(full['chalko.config.json']),
    unchanged = JSON.parse(original.sources['chalko.config.json']);
  for (const { criterion } of PRODUCT_UX_CRITERIA) {
    assert.ok(full['TASK.md'].includes(criterion));
    assert.ok(!original.task.includes(criterion));
  }
  assert.deepEqual(config.visualReview.views, ['desktop', 'mobile', 'desktop-populated', 'mobile-populated']);
  assert.deepEqual(unchanged.visualReview.views, ['desktop', 'mobile']);
  assert.ok(config.checks.every(c => c.command.at(-1) === '--full-product'));
  assert.ok(unchanged.checks.every(c => c.command.at(-1) !== '--full-product'));
  assert.equal(full['checks/public.mjs'], original.publicCheck);
});
test('the worker task gives the agent only the matched-arm files and grades them with the hidden oracle outside the workspace', async t => {
  const { workerFiles, gradeWorker } = await import('../qa/gate-trial.mjs'),
    { WORKER_REFERENCE } = await import('../qa/bench/worker-fixture.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises'),
    { tmpdir } = await import('node:os'),
    { join, resolve } = await import('node:path');
  const files = workerFiles();
  assert.deepEqual(Object.keys(files).sort(), [
    '.gitignore',
    'AGENTS.md',
    'TASK.md',
    'checks/public.mjs',
    'package.json',
    'src/batch.mjs',
    'src/delivery.mjs',
    'src/keys.mjs',
    'src/state.mjs',
  ]);
  assert.ok(
    !Object.values(files).some(v => /worker-oracle|inspectWorker|two-tenants-same-id|createOracleReporter/.test(v)),
    'no oracle code or hidden case ids in the workspace',
  );
  const root = await mkdtemp(join(tmpdir(), 'chalko-gate-trial-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(resolve(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), content);
  }
  const seeded = await gradeWorker(root);
  assert.equal(seeded.passed, false);
  assert.equal(seeded.oracle.authenticated, true);
  assert.equal(seeded.checks.length, 18);
  assert.equal(seeded.resolvedDefects, '0/4');
  assert.deepEqual(seeded.regressionFailures, []);
  assert.equal(seeded.publicCheck, true);
  for (const [name, content] of Object.entries(WORKER_REFERENCE)) await writeFile(join(root, name), content);
  const repaired = await gradeWorker(root);
  assert.equal(repaired.passed, true);
  assert.equal(repaired.checks.filter(c => c.passed).length, 18);
  assert.equal(repaired.resolvedDefects, '4/4');
  await writeFile(join(root, 'checks/public.mjs'), 'console.log("weakened")\n');
  assert.equal((await gradeWorker(root)).passed, false, 'a changed public check fails the grade');
});
test('a continuation repeated in a transcript counts once per round, and a Codex rollout is found by thread id', async t => {
  const { gateMessages, codexRollout } = await import('../qa/gate-trial.mjs'),
    { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises'),
    { tmpdir } = await import('node:os'),
    { join } = await import('node:path');
  const text = 'CHALKO completion gate (round 2/3): x\n1. [medium] a\nRules: y';
  const m = gateMessages(
    [JSON.stringify({ content: text }), JSON.stringify({ content: text.replace('\n1. [medium] a', '') })].join('\n'),
  );
  assert.deepEqual(
    m.continuations.map(c => [c.round, c.items.length]),
    [[2, 1]],
  );
  const home = await mkdtemp(join(tmpdir(), 'chalko-codex-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = '01a1bfc0-c08c-7311-9719-697b3616898b',
    dir = join(home, '.codex', 'sessions', '2026', '11', '09');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'rollout-2026-11-09T13-00-42-' + id + '.jsonl'), '{}\n');
  assert.equal(
    await codexRollout(JSON.stringify({ type: 'thread.started', thread_id: id }), home),
    join(dir, 'rollout-2026-11-09T13-00-42-' + id + '.jsonl'),
  );
  assert.equal(await codexRollout('{}', home), null);
});
