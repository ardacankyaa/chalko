import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, access, realpath, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normalizeStopEvent,
  formatDecision,
  runGate,
  gateCommand,
  continuationReason,
  gatePolicy,
  parseGateArguments,
  decideGate,
  toolFingerprint,
  validatorPaths,
  blocksStop,
  preexisting,
  sessionChanges,
  dirtyHashes,
  regressionCoverage,
  sessionHead,
  adaptiveCallBudget,
  ADAPTIVE_CALL_CAP,
} from '../scripts/chalko/gate.mjs';
import { createTask, saveTask, readTaskSnapshot } from '../scripts/chalko/harness.mjs';
import { inspectRepository } from '../src/project/repository.mjs';
import { ownCheckpoint } from '../scripts/lib/checkpoint-lock.mjs';
import { planReviewJobs } from '../scripts/chalko/harness-policy.mjs';
import { buildReviewPrompt } from '../scripts/chalko/prompts.mjs';
const cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
// Synthetic fixtures only: fake runTask/statusReport, never provider or participant evidence.
async function repo(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko gate '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.js'), 'export const value=1;\n');
  return root;
}
const report = (o = {}) => ({
  gate: {
    status: o.status ?? 'Needs review',
    revision: o.revision ?? 'r1',
    reasons: o.reasons ?? [],
    scope: 'synthetic scope',
  },
  checks: o.checks ?? [],
  findings: o.findings ?? [],
  visualReview: {
    configured: !!o.opportunities,
    status: o.visualStatus ?? 'not_configured',
    findings: [],
    opportunities: o.opportunities ?? [],
    views: [],
  },
  reviewedScopes: 1,
  totalScopes: 1,
  coverageLimits: [],
  pendingMutation: o.pendingMutation ?? false,
  stopReason: null,
});
const finding = {
  id: 'f1',
  status: 'open',
  severity: 'high',
  path: 'main.js',
  line: 3,
  title: 'Save button does nothing',
  expected: 'Click saves the form',
  actual: 'No click handler is attached',
};
function fakes(reports, extra = {}) {
  const d = {
    env: {},
    runs: [],
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    runTask: async s => {
      d.runs.push({ calls: s.calls, activeMs: s.activeMs, marker: d.env.CHALKO_GATE_ACTIVE, status: s.status });
      s.status = 'needs_review';
      return s;
    },
    statusReport: async () => reports.shift(),
    ...extra,
  };
  return d;
}
const claudeStop = (root, o = {}) => ({
  session_id: o.session ?? 's1',
  transcript_path: '/tmp/t.jsonl',
  cwd: root,
  hook_event_name: 'Stop',
  stop_hook_active: o.active ?? false,
});
const gateState = async root => JSON.parse(await readFile(join(root, '.chalko/gate.json'), 'utf8'));

test('stop events normalize for all three harnesses and reject malformed payloads', () => {
  const root = process.platform === 'win32' ? 'C:\\repo' : '/repo';
  assert.deepEqual(
    normalizeStopEvent('claude', { session_id: 'a', cwd: root, hook_event_name: 'Stop', stop_hook_active: true }),
    {
      harness: 'claude',
      root,
      sessionId: 'a',
      transcriptPath: null,
      continuation: true,
      idle: null,
      terminationReason: null,
      lastMessage: null,
    },
  );
  // The host session log path feeds the --max-agent-tokens check.
  assert.equal(
    normalizeStopEvent('claude', { session_id: 'a', transcript_path: '/t/s.jsonl', hook_event_name: 'Stop' })
      .transcriptPath,
    '/t/s.jsonl',
  );
  const codex = normalizeStopEvent('codex', {
    session_id: 'b',
    cwd: root,
    hook_event_name: 'Stop',
    model: 'gpt',
    turn_id: 't1',
    stop_hook_active: false,
    last_assistant_message: 'done '.repeat(1000),
  });
  assert.equal(codex.continuation, false);
  assert.ok(codex.lastMessage.length <= 2000);
  const ag = normalizeStopEvent('antigravity', {
    executionNum: 2,
    terminationReason: 'model_stop',
    fullyIdle: true,
    conversationId: 'c',
    workspacePaths: [root],
    transcriptPath: 'x',
    modelName: 'm',
  });
  assert.deepEqual(
    [ag.root, ag.sessionId, ag.idle, ag.terminationReason, ag.continuation],
    [root, 'c', true, 'model_stop', null],
  );
  for (const [h, bad] of [
    ['claude', []],
    ['claude', null],
    ['claude', { hook_event_name: 'SubagentStop' }],
    ['claude', { stop_hook_active: 'yes' }],
    ['codex', { session_id: 7 }],
    ['antigravity', { workspacePaths: 'x' }],
    ['antigravity', { fullyIdle: 1 }],
    ['antigravity', { executionNum: -1 }],
    ['claude', { cwd: 'x'.repeat(5000) }],
    ['other', {}],
  ])
    assert.throws(() => normalizeStopEvent(h, bad));
  assert.throws(() => normalizeStopEvent('claude', { pad: 'x'.repeat(1048577) }), /Oversized/);
});
test('decision output matches each harness contract and never force-stops', () => {
  assert.deepEqual(formatDecision('claude', { decision: 'continue', reason: 'fix' }), {
    decision: 'block',
    reason: 'fix',
  });
  assert.deepEqual(formatDecision('codex', { decision: 'continue', reason: 'fix' }), {
    decision: 'block',
    reason: 'fix',
  });
  assert.deepEqual(formatDecision('antigravity', { decision: 'continue', reason: 'fix' }), {
    decision: 'continue',
    reason: 'fix',
  });
  assert.deepEqual(formatDecision('claude', { decision: 'allow', message: 'ok' }), { systemMessage: 'ok' });
  assert.deepEqual(formatDecision('codex', { decision: 'allow' }), {});
  assert.deepEqual(formatDecision('antigravity', { decision: 'allow', message: 'ok' }), { decision: 'stop' });
  assert.deepEqual(formatDecision(null, { decision: 'allow' }), {});
  for (const h of ['claude', 'codex', 'antigravity'])
    assert.equal(formatDecision(h, { decision: 'allow', message: 'm' }).continue, undefined);
  assert.equal(formatDecision('claude', { decision: 'continue', reason: 'x'.repeat(9000) }).reason.length, 6000);
  assert.throws(() => formatDecision('claude', { decision: 'continue', reason: ' ' }));
});
test('gate arguments and token-efficient defaults stay gate-only and validated', () => {
  const p = parseGateArguments([
    '--harness',
    'codex',
    '--max-rounds',
    '2',
    '--trust-checks',
    '--model',
    'gpt-5.5',
    '--effort',
    'low',
  ]);
  assert.equal(p.harness, 'codex');
  assert.equal(p.options.maxRounds, 2);
  for (const bad of [
    [],
    ['--harness', 'x'],
    ['--harness', 'claude', '--max-calls', '0'],
    ['--harness', 'claude', '--effort', 'huge'],
    ['--harness', 'claude', '--bogus'],
    ['--harness', 'claude', '--trust-checks', '--trust-checks'],
    ['--harness', 'claude', '--model', 'a b'],
  ])
    assert.throws(() => parseGateArguments(bad));
  const claude = gatePolicy('claude', {}).task,
    codex = gatePolicy('codex', { model: 'm', effort: 'low' }).task,
    ag = gatePolicy('antigravity', {});
  assert.deepEqual(
    [
      claude.adapter,
      claude.reviewStrategy,
      claude.reviewContext,
      claude.maxAgentCalls,
      claude.maxMinutes,
      claude.trustChecks,
    ],
    ['claude', 'combined-inline', 'inline-small', 8, 10, false],
  );
  assert.equal(codex.reviewContext, 'inline-small');
  assert.equal(codex.reviewStrategy, 'combined-inline');
  assert.equal(gatePolicy('antigravity', { adapter: 'antigravity-sdk' }).task.reviewContext, 'tools');
  assert.deepEqual(codex.models.deep, { model: 'm', effort: 'low' });
  assert.equal(ag.task.checksOnly, true);
  assert.match(ag.note, /Antigravity/);
  assert.equal(gatePolicy('antigravity', { adapter: 'claude' }).task.checksOnly, false);
});
test('only explicit qualified Antigravity selection enables native gate source review', () => {
  const model = 'gemini-3.8-flash-low';
  for (const options of [{}, { model }, { checksOnly: true }, { adapter: 'antigravity', model, checksOnly: true }]) {
    const policy = gatePolicy('antigravity', options);
    assert.equal(policy.task.checksOnly, true);
    assert.equal(policy.adaptiveCalls, false);
  }
  const policy = gatePolicy('antigravity', { adapter: 'antigravity', model });
  assert.equal(policy.task.checksOnly, false);
  assert.equal(policy.task.reviewContext, 'inline-small');
  assert.equal(policy.task.reviewStrategy, 'combined-inline');
  assert.equal(policy.adaptiveCalls, true);
  assert.match(policy.note, /bounded|inline/i);
  assert.equal(policy.task.models.standard.model, model);
  assert.equal(gatePolicy('antigravity', { adapter: 'antigravity', model, maxAgentCalls: 3 }).adaptiveCalls, false);
});

test('focused gate review keeps required criteria, rekeys review evidence and uses one continuation', async t => {
  const root = await repo(t);
  const manifest = await inspectRepository(root);
  const focused = gatePolicy('codex', { focusedReview: true });
  const standard = gatePolicy('codex');
  assert.equal(focused.maxRounds, 1);
  assert.equal(focused.task.checksOnly, false);
  const job = planReviewJobs(focused.task, manifest)[0];
  assert.notEqual(job.scopeHash, planReviewJobs(standard.task, manifest)[0].scopeHash);
  const state = { root, manifest, options: focused.task };
  assert.match(
    buildReviewPrompt(state, job, '', { files: [], omitted: [] }, { body: '[]' }),
    /incorrect data or calculations.*Keep explicit acceptance criteria/,
  );
  const d = fakes([report({ findings: [finding] }), report({ findings: [finding], revision: 'r2' })]);
  const args = { harness: 'claude', root, options: { focusedReview: true }, deps: d };
  const first = await runGate({ ...args, input: claudeStop(root) });
  assert.match(first.output.reason, /round 1\/1.*one pass/);
  const second = await runGate({ ...args, input: claudeStop(root, { active: true }) });
  assert.equal(second.output.decision, undefined);
  assert.equal(second.kind, 'rounds_exhausted');
});

test('actionable findings continue with a bounded numbered reason and a done report', async t => {
  const root = await repo(t),
    d = fakes([report({ findings: [finding] })]);
  const result = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(result.output.decision, 'block');
  assert.match(result.output.reason, /round 1\/3/);
  assert.match(result.output.reason, /1\. \[high\] main\.js:3 Save button does nothing/);
  assert.match(result.output.reason, /do not weaken, skip or delete tests/);
  assert.equal(d.runs.length, 1);
  assert.equal(d.runs[0].marker, '1');
  assert.equal(d.env.CHALKO_GATE_ACTIVE, undefined);
  const gate = await gateState(root);
  assert.equal(gate.rounds, 1);
  assert.equal(gate.lastDecision, 'continue');
  assert.equal(gate.lastRevision, 'r1');
  const task = await readTaskSnapshot(root);
  assert.equal(task.origin, 'gate');
  assert.equal(task.mode, 'audit');
  assert.equal(task.options.reviewStrategy, 'combined-inline');
  const md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, /Continuation sent to the agent/);
  assert.match(md, /Unknown usage stays unknown/);
});
test('verified work is allowed with a short summary', async t => {
  const root = await repo(t),
    d = fakes([report({ status: 'Verified' })]);
  const result = await runGate({ harness: 'codex', input: { ...claudeStop(root), model: 'gpt' }, root, deps: d });
  assert.equal(result.output.decision, undefined);
  assert.match(result.output.systemMessage, /Verified/);
  assert.match(result.output.systemMessage, /gate-report\.md/);
  assert.equal((await gateState(root)).lastDecision, 'allow');
});
test('rounds are bounded and a continuation without source change stops', async t => {
  const root = await repo(t),
    d = fakes([
      report({ findings: [finding], revision: 'r1' }),
      report({ findings: [finding], revision: 'r2' }),
      report({ findings: [finding], revision: 'r3' }),
    ]);
  const options = { maxRounds: 2 };
  assert.equal(
    (await runGate({ harness: 'claude', input: claudeStop(root), root, options, deps: d })).output.decision,
    'block',
  );
  assert.equal(
    (await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, options, deps: d })).output
      .decision,
    'block',
  );
  const third = await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, options, deps: d });
  assert.equal(third.kind, 'rounds_exhausted');
  assert.match(third.output.systemMessage, /2 continuation rounds used/);
  const other = await repo(t),
    e = fakes([report({ findings: [finding] }), report({ findings: [finding] })]);
  await runGate({ harness: 'claude', input: claudeStop(other), root: other, deps: e });
  const stalled = await runGate({
    harness: 'claude',
    input: claudeStop(other, { active: true }),
    root: other,
    deps: e,
  });
  assert.equal(stalled.kind, 'no_progress');
  assert.match(stalled.output.systemMessage, /source unchanged/);
});
test("a continuation on an unchanged revision is still progress when CHALKO's own check code changed", async t => {
  const root = await repo(t);
  let tool = 'tool-a';
  const d = fakes([report({ findings: [finding] }), report({ findings: [finding] }), report({ findings: [finding] })], {
    toolFingerprint: async () => tool,
  });
  assert.equal((await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d })).output.decision, 'block');
  assert.equal((await gateState(root)).lastTool, 'tool-a');
  tool = 'tool-b';
  const fixed = await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, deps: d });
  assert.equal(
    fixed.output.decision,
    'block',
    'the checker changed: the agent gets another round instead of a source-unchanged stop',
  );
  const stalled = await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, deps: d });
  assert.equal(stalled.kind, 'no_progress', 'same revision and same checker: no progress');
  const gate = { rounds: 1, sentImprovements: [], lastRevision: 'rev', lastTool: null },
    policy = { maxRounds: 3 },
    r = report({ findings: [finding], revision: 'rev' });
  assert.equal(
    decideGate({ report: r, state: { status: 'needs_review' }, gate, policy, tool: 'x' }).kind,
    'no_progress',
    'gate state from before the fingerprint keeps the old rule',
  );
});
test("the tool fingerprint follows the content of CHALKO's check code", async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'ui-check.mjs'), 'export const a=1;\n');
  await writeFile(join(dir, 'notes.md'), 'x');
  const first = await toolFingerprint([dir]);
  assert.match(first, /^[0-9a-f]{64}$/);
  await writeFile(join(dir, 'notes.md'), 'changed');
  assert.equal(await toolFingerprint([dir]), first, 'non-code files do not count');
  await writeFile(join(dir, 'ui-check.mjs'), 'export const a=2;\n');
  assert.notEqual(await toolFingerprint([dir]), first);
  assert.match(await toolFingerprint(), /^[0-9a-f]{64}$/, 'the installed checkout has a fingerprint');
});
test('a new cycle resets per-cycle budgets after recording the ledger and keeps reusable evidence', async t => {
  const root = await repo(t),
    d = fakes([report({ findings: [finding] }), report({ status: 'Verified' })]);
  d.runTask = async s => {
    d.runs.push({ calls: s.calls, activeMs: s.activeMs, reviews: s.reviews.length });
    s.calls += 3;
    s.activeMs += 60000;
    s.usage.inputTokens += 100;
    s.usage.outputTokens += 20;
    s.usage.totalBudgetTokens = (s.usage.totalBudgetTokens ?? 0) + 120;
    s.reviews.push({ jobId: 'kept' });
    s.status = 'needs_review';
    return s;
  };
  await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  const first = await gateState(root);
  const second = await runGate({ harness: 'claude', input: claudeStop(root, { active: false }), root, deps: d });
  assert.equal(second.kind, 'verified');
  assert.deepEqual(
    d.runs.map(r => r.calls),
    [0, 0],
  );
  assert.equal(d.runs[1].activeMs, 0);
  assert.equal(d.runs[1].reviews, 1);
  const task = await readTaskSnapshot(root);
  assert.equal(task.gateLedger.length, 1);
  assert.equal(task.gateLedger[0].calls, 3);
  assert.equal(task.gateLedger[0].cycleId, first.cycleId);
  assert.equal(task.gateLedger[0].usage.totalBudgetTokens, 120);
  assert.equal(task.gateLedger[0].rounds, 1);
  assert.notEqual((await gateState(root)).cycleId, first.cycleId);
  assert.equal(task.usage.totalBudgetTokens, 240);
  const md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, /120 measured tokens \(output 20, cache write 0, cache read 0\)/);
});
test('a session change also starts a new cycle', async t => {
  const root = await repo(t),
    d = fakes([report({ findings: [finding] }), report({ findings: [finding] })]);
  await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  const next = await runGate({
    harness: 'claude',
    input: claudeStop(root, { session: 's2', active: true }),
    root,
    deps: d,
  });
  assert.equal(next.output.decision, 'block');
  assert.match(next.output.reason, /round 1\/3/);
});
test('a verified non-gate task is archived before the gate creates its own; old checkpoints stay readable', async t => {
  const root = await repo(t),
    old = await createTask(root, 'audit', { checksOnly: true });
  const legacy = await readTaskSnapshot(root);
  assert.equal(legacy.origin, undefined);
  const d = fakes([report({ status: 'Verified' }), report({ status: 'Verified' })]);
  await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  const history = await readdir(join(root, '.chalko/history'));
  assert.equal(history.length, 1);
  assert.equal(JSON.parse(await readFile(join(root, '.chalko/history', history[0]), 'utf8')).id, old.id);
  const task = await readTaskSnapshot(root);
  assert.notEqual(task.id, old.id);
  assert.equal(task.origin, 'gate');
  assert.ok(task.gateCycle.id);
  assert.match(await readFile(join(root, '.chalko/gate-report.md'), 'utf8'), /Archived the existing non-gate task/);
});
test('an incomplete idle non-gate task retains its checkpoint and budgets without gate work', async t => {
  const root = await repo(t),
    old = await createTask(root, 'audit', { checksOnly: true, maxAgentCalls: 7, maxMinutes: 3 });
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8'),
    d = fakes([report({ status: 'Needs review' })]);
  const result = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(result.kind, 'human');
  assert.match(result.output.systemMessage, /non-gate.*incomplete/);
  assert.match(result.output.systemMessage, /this Stop was not checked/);
  assert.match(result.output.systemMessage, / archive .*resume /);
  assert.equal(d.runs.length, 0);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
  assert.equal((await readTaskSnapshot(root)).id, old.id);
  await assert.rejects(access(join(root, '.chalko/history')), { code: 'ENOENT' });
});

test('supervisor, checkpoint lock, interrupted repair and user pause skip the gate without work', async t => {
  const root = await repo(t);
  const sup = fakes([]);
  sup.supervisorStatus = async () => ({ running: true });
  const a = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: sup });
  assert.equal(a.kind, 'skip');
  assert.match(a.output.systemMessage, /supervisor/);
  assert.equal(sup.runs.length, 0);
  const release = await ownCheckpoint(join(root, '.chalko/task.json'));
  const locked = fakes([]);
  const b = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: locked });
  await release();
  assert.equal(b.kind, 'skip');
  assert.match(b.output.systemMessage, /checkpoint is in use/);
  assert.equal(locked.runs.length, 0);
  const s = await createTask(root, 'audit', { checksOnly: true });
  s.origin = 'gate';
  s.pendingMutation = true;
  await saveTask(s);
  const pending = fakes([]);
  const c = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: pending });
  assert.equal(c.kind, 'human');
  assert.match(c.output.systemMessage, /reconcile/);
  assert.equal(pending.runs.length, 0);
  s.pendingMutation = false;
  s.status = 'paused';
  await saveTask(s);
  const paused = fakes([]);
  const e = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: paused });
  assert.match(e.output.systemMessage, /paused by the user/);
  assert.equal(paused.runs.length, 0);
  assert.equal((await readTaskSnapshot(root)).status, 'paused');
});
test('Antigravity skips non-idle or non-model stops and uses its own decision shape', async t => {
  const root = await repo(t),
    d = fakes([report({ findings: [finding] })]);
  const base = {
    executionNum: 1,
    conversationId: 'c1',
    workspacePaths: [root],
    terminationReason: 'model_stop',
    fullyIdle: true,
  };
  assert.deepEqual(
    (await runGate({ harness: 'antigravity', input: { ...base, fullyIdle: false }, root, deps: d })).output,
    { decision: 'stop' },
  );
  assert.equal(
    (
      await runGate({
        harness: 'antigravity',
        input: { ...base, terminationReason: 'max_steps_exceeded' },
        root,
        deps: d,
      })
    ).kind,
    'skip',
  );
  assert.equal(
    (await runGate({ harness: 'antigravity', input: { ...base, terminationReason: 'error' }, root, deps: d })).kind,
    'skip',
  );
  assert.equal(d.runs.length, 0);
  const result = await runGate({ harness: 'antigravity', input: base, deps: d });
  assert.equal(result.output.decision, 'continue');
  assert.match(await readFile(join(root, '.chalko/gate-report.md'), 'utf8'), /Source review not run/);
  assert.equal((await readTaskSnapshot(root)).options.checksOnly, true);
});
test('a nested CHALKO process is allowed immediately without touching state', async t => {
  const root = await repo(t),
    d = fakes([report({ findings: [finding] })]);
  d.env.CHALKO_GATE_ACTIVE = '1';
  const result = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(result.kind, 'nested');
  assert.deepEqual(result.output, {});
  assert.equal(d.runs.length, 0);
  await assert.rejects(access(join(root, '.chalko')));
});
test('the recursion marker reaches nested processes spawned during the gate and is removed afterwards', async t => {
  const { runCommand } = await import('../scripts/chalko/process.mjs');
  const saved = process.env.CHALKO_GATE_ACTIVE;
  delete process.env.CHALKO_GATE_ACTIVE;
  t.after(() => {
    if (saved !== undefined) process.env.CHALKO_GATE_ACTIVE = saved;
  });
  const root = await repo(t);
  let seen = null;
  const d = {
    runTask: async s => {
      const r = await runCommand({
        command: [process.execPath, '-e', 'process.stdout.write(process.env.CHALKO_GATE_ACTIVE||"missing")'],
        cwd: root,
        timeoutMs: 20000,
      });
      seen = r.output;
      s.status = 'needs_review';
      return s;
    },
    statusReport: async () => report({ status: 'Verified' }),
  };
  await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(seen.trim(), '1');
  assert.equal(process.env.CHALKO_GATE_ACTIVE, undefined);
});
test('internal errors, malformed stdin and bad arguments fail open with one allow object', async t => {
  const root = await repo(t),
    d = fakes([]);
  d.runTask = async () => {
    throw Error('synthetic crash');
  };
  const out = await gateCommand(['--harness', 'claude', '--root', root], {
    stdin: Readable.from([JSON.stringify(claudeStop(root))]),
    deps: d,
  });
  assert.match(out.systemMessage, /failed open.*synthetic crash/);
  assert.equal(out.decision, undefined);
  assert.match(await readFile(join(root, '.chalko/gate.log'), 'utf8'), /synthetic crash/);
  assert.deepEqual(
    await gateCommand(['--harness', 'antigravity', '--root', root], { stdin: Readable.from(['{not json']), deps: d }),
    { decision: 'stop' },
  );
  assert.deepEqual(await gateCommand(['--harness', 'nope'], { stdin: Readable.from(['{}']) }), {});
  assert.deepEqual(
    await gateCommand(['--harness', 'codex', '--root', root], {
      stdin: Readable.from(['x'.repeat(1048577)]),
      deps: d,
    }).then(o => Object.keys(o)),
    ['systemMessage'],
  );
  const silent = new Readable({ read() {} });
  assert.match(
    (await gateCommand(['--harness', 'claude', '--root', root], { stdin: silent, deps: d, readTimeoutMs: 50 }))
      .systemMessage,
    /Timed out/,
  );
});
test('high and medium UI/UX opportunities are sent once after verification', async t => {
  const opportunity = (id, priority) => ({
    id,
    priority,
    area: 'feedback',
    title: 'No saved confirmation ' + id,
    proposal: 'Show a status message after save',
    verification: { method: 'render-check', criterion: 'A visible confirmation appears after save' },
  });
  const ops = [opportunity('uiux:a', 'high'), opportunity('uiux:b', 'low'), opportunity('uiux:c', 'medium')];
  const root = await repo(t),
    d = fakes([
      report({ status: 'Verified', opportunities: ops, revision: 'r1' }),
      report({ status: 'Verified', opportunities: ops, revision: 'r2' }),
    ]);
  const first = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(first.kind, 'improvement');
  assert.match(first.output.reason, /skip it if already satisfied/);
  assert.match(first.output.reason, /uiux|No saved confirmation uiux:a/);
  assert.doesNotMatch(first.output.reason, /uiux:b/);
  assert.ok(first.output.reason.indexOf('uiux:a') < first.output.reason.indexOf('uiux:c'));
  const second = await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, deps: d });
  assert.equal(second.kind, 'verified');
  assert.deepEqual((await gateState(root)).sentImprovements, ['uiux:a', 'uiux:c']);
});
test('not actionable or blocked states explain the stop; fresh failing checks still continue', () => {
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 };
  const unauth = decideGate({
    report: report({
      reasons: ['Check incomplete: unit'],
      checks: [
        {
          id: 'unit',
          required: true,
          current: true,
          evidence: { status: 'blocked', reason: 'Project commands require --trust-checks' },
        },
      ],
    }),
    state: { status: 'needs_review' },
    gate,
    policy,
  });
  assert.equal(unauth.kind, 'not_actionable');
  const failing = {
    id: 'unit',
    required: true,
    current: true,
    evidence: { status: 'failed', exitCode: 1, command: ['node', 't.js'], log: '.chalko/logs/x.json' },
  };
  assert.equal(
    decideGate({ report: report({ checks: [failing] }), state: { status: 'blocked' }, gate, policy }).decision,
    'continue',
  );
  assert.equal(
    decideGate({
      report: report({
        checks: [{ ...failing, current: false }],
        findings: [{ ...finding, status: 'pending_verification' }],
      }),
      state: { status: 'needs_review' },
      gate,
      policy,
    }).kind,
    'not_actionable',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [finding], pendingMutation: true }),
      state: { status: 'blocked' },
      gate,
      policy,
    }).kind,
    'human',
  );
});
test('continuation reason stays under 6000 characters with many long items', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({
    type: 'finding',
    ...finding,
    line: i + 1,
    title: 'T'.repeat(500),
    expected: 'E'.repeat(900),
    actual: 'A'.repeat(900),
  }));
  const reason = continuationReason({
    kind: 'findings',
    items,
    round: 1,
    max: 3,
    protectedPaths: Array.from({ length: 20 }, (_, i) => 'test/' + i + '.test.mjs'),
  });
  assert.ok(reason.length <= 6000);
  assert.match(reason, /more item\(s\) in \.chalko\/gate-report\.md/);
  assert.match(reason, /then finish again/);
  assert.match(reason, /test\/0\.test\.mjs/);
});
test('actual gate CLI blocks on a failing configured check and allows after the product is fixed', async t => {
  const root = await repo(t);
  await writeFile(join(root, 'value.txt'), 'bad\n');
  await writeFile(
    join(root, 'check.mjs'),
    "import {readFileSync} from 'node:fs';\nconst v=readFileSync('value.txt','utf8').trim();\nif(v!=='ok'){console.error('value is '+v);process.exit(1);}\n",
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'unit', command: [process.execPath, 'check.mjs'] }] }),
  );
  const env = { ...process.env };
  delete env.CHALKO_GATE_ACTIVE;
  const run = input =>
    new Promise((done, fail) => {
      const child = execFile(
        process.execPath,
        [cli, 'gate', '--harness', 'claude', '--checks-only', '--trust-checks'],
        { cwd: tmpdir(), env, timeout: 60000, maxBuffer: 1048576 },
        (error, stdout, stderr) => (error ? fail(Object.assign(error, { stderr })) : done(stdout)),
      );
      child.stdin.end(JSON.stringify(input));
    });
  await snapshotBeforePrompt(root, 'claude', claudeStop(root));
  const first = await run(claudeStop(root));
  assert.equal(first.trim().split('\n').length, 1);
  const blocked = JSON.parse(first);
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /Failing required check `unit`/);
  assert.match(blocked.reason, /value is bad/);
  const rerun = /Re-run it from the project root before finishing: (.+?) \. Log:/.exec(blocked.reason)?.[1];
  assert.equal(
    rerun,
    [process.execPath, 'check.mjs'].map(a => (/^[A-Za-z0-9_.\/@+=:,-]+$/.test(a) ? a : JSON.stringify(a))).join(' '),
    'the whole command is given, unclipped',
  );
  await writeFile(join(root, 'value.txt'), 'ok\n');
  const allowed = JSON.parse(await run(claudeStop(root, { active: true })));
  assert.equal(allowed.decision, undefined);
  assert.match(allowed.systemMessage, /1\/1 required checks pass; source review not run \(checks-only\)/);
  const task = await readTaskSnapshot(root);
  assert.equal(task.findings.find(f => f.id === 'check:unit').status, 'resolved');
  assert.equal(task.calls, 0);
  assert.match(await readFile(join(root, '.chalko/gate-report.md'), 'utf8'), /Check `unit` \(required\): passed/);
});
test('continuation names validators but never the product files the agent must fix', () => {
  const manifest = { checks: [{ id: 'unit', command: ['node', 'check.mjs'] }] },
    paths = ['check.mjs', 'sum.mjs', 'chalko.config.json', 'test/a.test.mjs', 'src/app.mjs', 'AGENTS.md'];
  assert.deepEqual(validatorPaths(paths, manifest), [
    'check.mjs',
    'chalko.config.json',
    'test/a.test.mjs',
    'AGENTS.md',
  ]);
  assert.deepEqual(validatorPaths(paths, manifest, [{ type: 'finding', path: 'test/a.test.mjs' }]), [
    'check.mjs',
    'chalko.config.json',
    'AGENTS.md',
  ]);
});
test('only critical, high, medium or unknown-severity items send the agent back; low items stay for the human', async t => {
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    low = { ...finding, id: 'f2', severity: 'low', title: 'NaN total for an unpriced SKU' };
  assert.equal(blocksStop({ type: 'check' }), true);
  assert.equal(blocksStop({ type: 'finding', severity: 'medium' }), true);
  assert.equal(blocksStop({ type: 'finding', severity: 'low' }), false);
  assert.equal(blocksStop({ type: 'finding' }), true);
  const mixed = decideGate({
    report: report({ findings: [finding, low] }),
    state: { status: 'needs_review' },
    gate,
    policy,
  });
  assert.equal(mixed.decision, 'continue');
  assert.deepEqual(
    mixed.items.map(i => i.id),
    ['f1'],
  );
  assert.equal(mixed.deferred, 1);
  const only = decideGate({ report: report({ findings: [low] }), state: { status: 'needs_review' }, gate, policy });
  assert.equal(only.decision, 'allow');
  assert.equal(only.kind, 'low_only');
  const root = await repo(t),
    d = fakes([report({ findings: [finding, low], revision: 'r1' }), report({ findings: [low], revision: 'r2' })]);
  const first = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(first.output.decision, 'block');
  assert.match(first.output.reason, /Save button does nothing/);
  assert.doesNotMatch(first.output.reason, /NaN total/);
  assert.match(
    first.output.reason,
    /1 low-severity or pre-existing item\(s\) \(in files this session did not change\) are recorded in the report/,
  );
  const second = await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, deps: d });
  assert.equal(second.kind, 'low_only');
  assert.match(second.output.systemMessage, /1 low-severity item\(s\) left in the report/);
  const md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, /NaN total/);
  assert.match(md, /Only low-severity items, or items in files this session did not change, remain/);
});
test('a finding in a file the session did not change is reported, not sent back; without a baseline every finding counts', async t => {
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    old = { ...finding, id: 'f3', severity: 'medium', path: 'server/auth.mjs', title: 'Unthrottled password endpoint' };
  const changed = new Set(['main.js']);
  assert.equal(preexisting({ type: 'finding', ...old }, changed), true);
  assert.equal(preexisting({ type: 'finding', ...finding }, changed), false);
  assert.equal(preexisting({ type: 'check' }, changed), false);
  assert.equal(preexisting({ type: 'finding', ...old }, null), false);
  const mixed = decideGate({
    report: report({ findings: [finding, old] }),
    state: { status: 'needs_review' },
    gate,
    policy,
    changed,
  });
  assert.equal(mixed.decision, 'continue');
  assert.deepEqual(
    mixed.items.map(i => i.id),
    ['f1'],
  );
  assert.equal(mixed.deferred, 1);
  const only = decideGate({
    report: report({ findings: [old] }),
    state: { status: 'needs_review' },
    gate,
    policy,
    changed,
  });
  assert.equal(only.decision, 'allow');
  assert.equal(only.kind, 'session_verified');
  assert.equal(
    decideGate({ report: report({ findings: [old] }), state: { status: 'needs_review' }, gate, policy, changed: null })
      .decision,
    'continue',
  );
  const root = await repo(t),
    d = fakes([report({ findings: [old], revision: 'r1' })], { sessionChanges: async () => changed });
  const run = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(run.decision, 'allow');
  assert.match(run.output.systemMessage, /Verified for the changes in this session.*1 older item\(s\)/);
  assert.match(
    await readFile(join(root, '.chalko/gate-report.md'), 'utf8'),
    /1 remaining item\(s\) are in files this session did not change/,
  );
});
test('a stop the agent cannot act on names the task stop reason before unreviewed areas', async t => {
  const root = await repo(t),
    r = {
      ...report({ reasons: ['Area unreviewed: source-0', 'Area unreviewed: source-1'] }),
      stopReason: 'Agent call budget reached',
    };
  const run = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: fakes([r]) });
  assert.equal(run.kind, 'not_actionable');
  assert.match(
    run.output.systemMessage,
    /could not verify this work: its own run did not complete \(Needs review\) - Agent call budget reached; Area unreviewed: source-0/,
  );
  const unauthorized = await runGate({
    harness: 'claude',
    input: claudeStop(root, { session: 's2' }),
    root,
    deps: fakes([report({ reasons: ['Check incomplete: unit'] })]),
  });
  assert.equal(unauthorized.kind, 'not_actionable');
  assert.match(
    unauthorized.output.systemMessage,
    /Not actionable by the agent: Check incomplete: unit/,
    'a configuration gap without a stopped run keeps the not-actionable wording',
  );
});
test('a run the gate itself could not complete says so in the message, the report and the log, unlike nothing to fix', async t => {
  const root = await repo(t),
    blocked = {
      ...report({
        status: 'Blocked',
        reasons: [
          'Area unreviewed: architecture-security',
          'Agent process failure: claude reviewer could not start (spawn ENOENT)',
        ],
      }),
      stopReason: 'Agent process failure: claude reviewer could not start (spawn ENOENT)',
    };
  const out = await gateCommand(['--harness', 'claude', '--root', root], {
    stdin: Readable.from([JSON.stringify(claudeStop(root))]),
    deps: fakes([blocked]),
  });
  assert.match(
    out.systemMessage,
    /^CHALKO gate could not verify this work: its own run did not complete \(Blocked\) - Agent process failure: claude reviewer could not start \(spawn ENOENT\); Area unreviewed: architecture-security\. The stop is allowed only because the gate fails open/,
  );
  assert.doesNotMatch(out.systemMessage, /Not actionable by the agent/);
  const md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, /\*\*The gate could not verify this work\.\*\* Its own run did not complete: Agent process failure/);
  assert.match(md, /The gate failed to verify, it did not find the work clean/);
  const log = JSON.parse((await readFile(join(root, '.chalko/gate.log'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(log.kind, 'not_actionable');
  assert.equal(log.failed, true);
  assert.equal(log.status, 'Blocked');
  assert.ok(
    log.reasons.some(r => /reviewer could not start/.test(r)),
    JSON.stringify(log.reasons),
  );
  assert.ok(log.reasons.length <= 6 && log.reasons.every(r => r.length <= 300));
  const many = {
    ...report({
      status: 'Blocked',
      reasons: Array.from({ length: 20 }, (_, i) => 'Area unreviewed: source-' + i + ' ' + 'x'.repeat(400)),
    }),
    stopReason: 'Incomplete review scopes',
  };
  await gateCommand(['--harness', 'claude', '--root', root], {
    stdin: Readable.from([JSON.stringify(claudeStop(root, { session: 's2' }))]),
    deps: fakes([many]),
  });
  const bounded = JSON.parse((await readFile(join(root, '.chalko/gate.log'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(bounded.reasons.length, 6);
  assert.ok(bounded.reasons.every(r => r.length <= 300));
});
test('every logged gate decision records its decisive reasons, continuations and human stops included', async t => {
  const root = await repo(t),
    log = async () => JSON.parse((await readFile(join(root, '.chalko/gate.log'), 'utf8')).trim().split('\n').at(-1));
  await gateCommand(['--harness', 'claude', '--root', root], {
    stdin: Readable.from([JSON.stringify(claudeStop(root))]),
    deps: fakes([
      report({ findings: [finding], reasons: ['Review reported findings: source-0', 'Unresolved findings'] }),
    ]),
  });
  let entry = await log();
  assert.equal(entry.decision, 'continue');
  assert.equal(entry.items, 1);
  assert.deepEqual(entry.reasons, ['Review reported findings: source-0', 'Unresolved findings']);
  assert.equal(entry.failed, undefined);
  const s = await createTask(root, 'audit', { checksOnly: true });
  s.origin = 'gate';
  s.status = 'paused';
  await saveTask(s);
  await gateCommand(['--harness', 'claude', '--root', root], {
    stdin: Readable.from([JSON.stringify(claudeStop(root, { session: 's3' }))]),
    deps: fakes([]),
  });
  entry = await log();
  assert.equal(entry.kind, 'human');
  assert.match(entry.reasons[0], /paused by the user/);
});
test('session changes come from Git against the baseline; no baseline or no change means no pre-existing filter', async t => {
  const root = await repo(t),
    git = (...a) =>
      new Promise((ok, no) =>
        execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
      );
  assert.equal(await sessionChanges(root, null), null);
  await git('init', '-q');
  await writeFile(join(root, 'a.js'), '1\n');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  const base = await sessionHead(root);
  assert.equal(await sessionChanges(root, base), null, 'nothing changed yet');
  await writeFile(join(root, 'a.js'), '2\n');
  await writeFile(join(root, 'b.js'), 'new\n');
  assert.deepEqual([...(await sessionChanges(root, base))].sort(), ['a.js', 'b.js']);
});
test('Antigravity CLI NO_TOOL_CALL is an ordinary finish; unknown reasons skip and the reason is logged', async t => {
  const root = await repo(t),
    d = fakes([report({ findings: [finding] })]);
  const base = { executionNum: 0, conversationId: 'c9', workspacePaths: [root], fullyIdle: true };
  const live = await runGate({
    harness: 'antigravity',
    input: { ...base, terminationReason: 'NO_TOOL_CALL' },
    root,
    deps: d,
  });
  assert.equal(live.output.decision, 'continue');
  const out = await gateCommand(['--harness', 'antigravity', '--root', root], {
    stdin: Readable.from([JSON.stringify({ ...base, terminationReason: 'PERMISSION_DENIED' })]),
  });
  assert.deepEqual(out, { decision: 'stop' });
  const log = (await readFile(join(root, '.chalko/gate.log'), 'utf8'))
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))
    .at(-1);
  assert.equal(log.kind, 'skip');
  assert.match(log.message, /PERMISSION_DENIED/);
});
test('behavior changes without a new or updated test are not Verified; a test, a non-behavior change or opt-out passes', async t => {
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3, requireTests: true },
    verified = report({ status: 'Verified', revision: 'r1' });
  const missing = { status: 'missing', behavior: ['src/checkout.mjs'], tests: [] };
  const first = decideGate({ report: verified, state: { status: 'verified' }, gate, policy, coverage: missing });
  assert.equal(first.decision, 'continue');
  assert.equal(first.items[0].type, 'criterion');
  assert.match(
    continuationReason({ kind: first.kind, items: first.items, round: 1, max: 3 }),
    /Regression test missing for 1 of 1 changed behavior file\(s\): .*src\/checkout\.mjs/,
  );
  assert.equal(
    decideGate({
      report: verified,
      state: { status: 'verified' },
      gate: { ...gate, rounds: 1, lastRevision: 'r1' },
      policy,
      coverage: missing,
    }).kind,
    'untested',
  );
  assert.equal(
    decideGate({
      report: verified,
      state: { status: 'verified' },
      gate: { ...gate, rounds: 3 },
      policy,
      coverage: missing,
    }).kind,
    'untested',
  );
  for (const coverage of [
    { status: 'covered', behavior: ['src/a.mjs'], tests: ['test/a.test.mjs'] },
    { status: 'not_needed', behavior: [], tests: [] },
  ])
    assert.equal(
      decideGate({ report: verified, state: { status: 'verified' }, gate, policy, coverage }).kind,
      'verified',
    );
  for (const coverage of [
    null,
    { status: 'unknown', reason: 'no Git commit baseline', behavior: [], tests: [] },
    { status: 'unexpected' },
  ])
    assert.equal(
      decideGate({ report: verified, state: { status: 'verified' }, gate, policy, coverage }).kind,
      'coverage_unknown',
    );
  assert.equal(
    decideGate({
      report: verified,
      state: { status: 'verified' },
      gate,
      policy: { ...policy, requireTests: false },
      coverage: missing,
    }).kind,
    'verified',
  );
  const mixed = decideGate({
    report: report({ findings: [finding] }),
    state: { status: 'needs_review' },
    gate,
    policy,
    coverage: missing,
  });
  assert.deepEqual(
    mixed.items.map(i => i.type),
    ['finding', 'criterion'],
  );
  assert.equal(parseGateArguments(['--harness', 'codex', '--allow-untested']).options.requireTests, false);
  assert.equal(gatePolicy('claude', {}).requireTests, true);
  const root = await repo(t),
    d = fakes([verified], {
      sessionHead: async () => 'base1',
      regressionCoverage: async (r, o) => {
        assert.equal(o.base, 'base1');
        return missing;
      },
    });
  const run = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(run.output.decision, 'block');
  const md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, /Regression-test criterion: not met/);
});
test('regression coverage classifies changes against the session baseline with real Git', async t => {
  const root = await repo(t),
    git = (...a) =>
      new Promise((ok, no) =>
        execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
      );
  assert.equal((await regressionCoverage(root, { base: await sessionHead(root) })).status, 'unknown');
  await git('init', '-q');
  await writeFile(join(root, 'check.mjs'), 'import "./main.js";\n');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  const base = await sessionHead(root);
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.equal((await regressionCoverage(root, { base })).status, 'not_needed');
  await writeFile(join(root, 'README.md'), 'docs\n');
  await writeFile(join(root, 'check.mjs'), 'import "./main.js";\nexport const ready = true;\n');
  assert.equal(
    (await regressionCoverage(root, { base, checks: [{ command: ['node', 'check.mjs'] }] })).status,
    'not_needed',
  );
  await writeFile(join(root, 'main.js'), 'export const value=2;\n');
  const missing = await regressionCoverage(root, { base });
  assert.equal(missing.status, 'missing');
  assert.ok(missing.behavior.includes('main.js'));
  await git('add', '-A');
  await git('commit', '-qm', 'agent commit');
  assert.equal((await regressionCoverage(root, { base })).status, 'missing');
  await writeFile(join(root, 'main.test.mjs'), 'import "./main.js";\n');
  assert.deepEqual(
    (await regressionCoverage(root, { base })).uncovered,
    ['check.mjs'],
    'the edited check.mjs is behavior unless a check runs it, and no test names it',
  );
  // check.mjs imports main.js, not main.test.mjs: no required check runs the test, so it does not meet the criterion.
  const unrun = await regressionCoverage(root, { base, checks: [{ id: 'smoke', command: ['node', 'check.mjs'] }] });
  assert.equal(unrun.status, 'missing');
  assert.deepEqual(unrun.notRun, ['main.js']);
  assert.deepEqual(unrun.unrunTests, ['main.test.mjs']);
  const covered = await regressionCoverage(root, {
    base,
    checks: [{ command: ['node', 'check.mjs'] }, { id: 'unit', command: ['node', '--test'] }],
  });
  assert.equal(covered.status, 'covered');
  assert.deepEqual(covered.tests, ['main.test.mjs']);
  assert.deepEqual(covered.covered, ['main.js']);
});
test('type declaration files are not behavior files for the regression-test criterion', async t => {
  const root = await repo(t),
    git = (...a) =>
      new Promise((ok, no) =>
        execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
      );
  await git('init', '-q');
  await writeFile(join(root, 'README.md'), 'x\n');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  const base = await sessionHead(root);
  for (const f of ['raw.d.ts', 'env.d.mts', 'legacy.d.cts'])
    await writeFile(join(root, f), 'declare module "*?raw" { const s: string; export default s; }\n');
  assert.equal(
    (await regressionCoverage(root, { base })).status,
    'not_needed',
    'declarations have no runtime behavior to test',
  );
  await writeFile(join(root, 'main.ts'), 'export const v=1;\n');
  const missing = await regressionCoverage(root, { base });
  assert.equal(missing.status, 'missing');
  assert.deepEqual(missing.behavior, ['main.ts']);
});
test('the gate sizes its call budget to the review scopes unless --max-calls is given', () => {
  const manifest = n => {
    const files = Array.from({ length: n }, (_, i) => 'src/f' + i + '.js');
    return {
      root: '/r',
      files,
      fileHashes: Object.fromEntries(files.map(f => [f, 'h'])),
      fileSizes: Object.fromEntries(files.map(f => [f, 30000])),
      fileContextBytes: Object.fromEntries(files.map(f => [f, 30100])),
      stack: ['JavaScript'],
      checks: [],
      criteriaFiles: [],
      policyHash: 'p',
    };
  };
  const p = gatePolicy('claude', { adapter: 'claude' });
  assert.equal(p.adaptiveCalls, true);
  assert.equal(adaptiveCallBudget(manifest(2), p.task), 8, 'an inline (one-scope) project keeps the default');
  assert.equal(adaptiveCallBudget(manifest(3), p.task), 9, '3 scopes plus a 2-call reserve for each of 3 rounds');
  const mid = adaptiveCallBudget(manifest(60), p.task);
  assert.ok(mid > 8 && mid <= ADAPTIVE_CALL_CAP, String(mid));
  assert.equal(adaptiveCallBudget(manifest(2000), p.task), ADAPTIVE_CALL_CAP);
  // 15 source scopes + architecture: one full review (16) and a 4-call re-review reserve for each of 3 rounds.
  assert.equal(adaptiveCallBudget(manifest(30), p.task), 28);
  assert.equal(adaptiveCallBudget(manifest(30), p.task, 1), 20);
  assert.equal(gatePolicy('claude', { maxAgentCalls: 5 }).adaptiveCalls, false);
  assert.equal(gatePolicy('claude', { checksOnly: true }).adaptiveCalls, false);
});
test("uncommitted work an earlier session left unchanged is not counted as this session's change", async t => {
  const root = await repo(t),
    git = (...a) =>
      new Promise((ok, no) =>
        execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
      );
  const { createHash } = await import('node:crypto'),
    sha = text => createHash('sha256').update(text).digest('hex');
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  const base = await sessionHead(root);
  await writeFile(join(root, 'main.js'), 'export const value=2;\n');
  await writeFile(join(root, 'main.test.mjs'), 'import "./main.js";\n');
  const first = { 'main.js': sha('export const value=2;\n'), 'main.test.mjs': sha('import "./main.js";\n') };
  const carried = await dirtyHashes(root, base, first);
  assert.deepEqual(carried, first, 'the first session ends with its two files uncommitted');
  await writeFile(join(root, 'other.js'), 'export const other=1;\n');
  const hashes = { ...first, 'other.js': sha('export const other=1;\n') };
  const coverage = await regressionCoverage(root, { base, carried, hashes });
  assert.equal(coverage.status, 'missing');
  assert.deepEqual(coverage.behavior, ['other.js']);
  assert.deepEqual(coverage.tests, [], "the earlier session's test file does not cover this session");
  assert.deepEqual([...(await sessionChanges(root, base, undefined, { carried, hashes }))], ['other.js']);
  await writeFile(join(root, 'main.js'), 'export const value=3;\n');
  assert.deepEqual(
    [
      ...(await sessionChanges(root, base, undefined, {
        carried,
        hashes: { ...hashes, 'main.js': sha('export const value=3;\n') },
      })),
    ].sort(),
    ['main.js', 'other.js'],
    "editing a carried file makes it this session's change again",
  );
  const uncarried = await regressionCoverage(root, { base });
  assert.equal(
    uncarried.status,
    'missing',
    'without carried hashes main.test.mjs counts, but it covers only the file it imports',
  );
  assert.deepEqual(uncarried.covered, ['main.js']);
  assert.deepEqual(uncarried.uncovered, ['other.js']);
});
test("every changed behavior file needs an added or changed test that imports or names it, or a person's exemption", async t => {
  const root = await repo(t),
    git = (...a) =>
      new Promise((ok, no) =>
        execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
      );
  const { mkdir } = await import('node:fs/promises'),
    write = async (p, text) => {
      await mkdir(join(root, p, '..'), { recursive: true });
      await writeFile(join(root, p), text);
    };
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  const base = await sessionHead(root);
  // One test file must not "meet" the criterion for three behavior files while one changed screen has no test.
  await write('src/domain/lists.ts', 'export const total=1;\n');
  await write('src/domain/labels.ts', 'export const label="x";\n');
  await write('app/(tabs)/categories.tsx', 'export default function C(){}\n');
  await write('test/lists.test.ts', 'import {total} from "@/domain/lists";\n');
  let c = await regressionCoverage(root, { base });
  assert.equal(c.status, 'missing');
  assert.deepEqual(c.covered, ['src/domain/lists.ts']);
  assert.deepEqual(c.uncovered, ['app/(tabs)/categories.tsx', 'src/domain/labels.ts']);
  const v = decideGate({
    report: report({ status: 'Verified' }),
    state: { status: 'verified' },
    gate: { rounds: 0, sentImprovements: [], lastRevision: null },
    policy: { maxRounds: 3, requireTests: true },
    coverage: c,
  });
  assert.equal(v.decision, 'continue');
  assert.deepEqual(v.items[0].files, ['app/(tabs)/categories.tsx', 'src/domain/labels.ts']);
  assert.match(
    continuationReason({ kind: v.kind, items: v.items, round: 1, max: 3 }),
    /Regression test missing for 2 of 3 changed behavior file\(s\): no added or changed test file imports or names app\/\(tabs\)\/categories\.tsx, src\/domain\/labels\.ts\..*React Native screen/,
  );
  await write('test/labels.test.ts', 'const target = new URL("../src/domain/labels.ts", import.meta.url);\n');
  c = await regressionCoverage(root, { base });
  assert.deepEqual(c.uncovered, ['app/(tabs)/categories.tsx'], 'naming the module path counts');
  await write('chalko.config.json', JSON.stringify({ regressionTests: { exempt: ['app/**/*.tsx'] } }));
  c = await regressionCoverage(root, { base });
  assert.equal(c.status, 'covered');
  assert.deepEqual(c.exempt, ['app/(tabs)/categories.tsx']);
  await write('chalko.config.json', JSON.stringify({ regressionTests: { exempt: ['**/*.ts', '**/*.tsx'] } }));
  assert.equal((await regressionCoverage(root, { base })).status, 'not_needed', 'every behavior file exempt');
  await write('chalko.config.json', JSON.stringify({ regressionTests: { exempt: 'app' } }));
  c = await regressionCoverage(root, { base });
  assert.equal(c.status, 'unknown');
  assert.match(c.reason, /regressionTests\.exempt/);
  await write('chalko.config.json', '{}');
  // Python module paths and Go package directories.
  await write('pkg/billing.py', 'def total(): pass\n');
  await write('pkg/tax/__init__.py', 'RATE=1\n');
  await write('svc/run.go', 'package svc\n');
  await write('lib/Parser.java', 'class Parser {}\n');
  await write('tests/test_billing.py', 'from pkg import billing\nfrom pkg.tax import RATE\n');
  await write('svc/run_test.go', 'package svc\n');
  await write('test/ParserTest.java', 'class ParserTest { Parser p; }\n');
  c = await regressionCoverage(root, { base });
  for (const f of ['pkg/billing.py', 'pkg/tax/__init__.py', 'svc/run.go', 'lib/Parser.java'])
    assert.ok(c.covered.includes(f), f + ' ' + JSON.stringify(c));
  await write('lib/Lexer.java', 'class Lexer {}\n');
  await write('other/helper.py', 'x=1\n');
  c = await regressionCoverage(root, { base });
  assert.deepEqual(
    c.uncovered,
    ['app/(tabs)/categories.tsx', 'lib/Lexer.java', 'other/helper.py'],
    'an unrelated test does not cover a file it never names',
  );
  const { exemptPattern } = await import('../scripts/chalko/gate.mjs');
  assert.equal(exemptPattern('app/**/*.tsx').test('app/x.tsx'), true);
  assert.equal(exemptPattern('app/*.tsx').test('app/a/x.tsx'), false);
  assert.equal(exemptPattern('src/a?.ts').test('src/ab.ts'), true);
  assert.equal(exemptPattern('a.b').test('axb'), false);
});
test('the gate stores the uncommitted file hashes at the end of a session and hands them to the next one', async t => {
  const root = await repo(t),
    seen = [],
    end = { 'old.test.mjs': 'a'.repeat(64) };
  const d = extra =>
    fakes([report({ status: 'Verified', revision: 'r1' })], {
      sessionHead: async () => 'base1',
      dirtyHashes: async () => end,
      regressionCoverage: async (r, o) => {
        seen.push(o.carried);
        return { status: 'not_needed', behavior: [], tests: [] };
      },
      ...extra,
    });
  await runGate({ harness: 'claude', input: claudeStop(root, { session: 's1' }), root, deps: d() });
  assert.deepEqual((await gateState(root)).endHashes, end);
  assert.equal(seen[0], null);
  await runGate({ harness: 'claude', input: claudeStop(root, { session: 's2' }), root, deps: d() });
  assert.deepEqual(seen[1], end);
  assert.deepEqual((await gateState(root)).carried, end);
});
test('a stop held by something other than findings names that reason instead of claiming only low items remain', async t => {
  const low = { ...finding, id: 'f9', severity: 'low', title: 'Minor spacing' },
    gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 };
  const held = report({
    findings: [low],
    reasons: [
      'Review reported findings: source-0',
      'Visual review incomplete: Contradictory or invalid visual finding',
      'Unresolved findings',
    ],
  });
  const v = decideGate({ report: held, state: { status: 'blocked' }, gate, policy });
  assert.equal(v.kind, 'not_actionable');
  assert.equal(v.deferred, 1);
  assert.equal(
    decideGate({
      report: report({ findings: [low], reasons: ['Review reported findings: source-0', 'Unresolved findings'] }),
      state: { status: 'needs_review' },
      gate,
      policy,
    }).kind,
    'low_only',
  );
  const root = await repo(t),
    run = await runGate({
      harness: 'claude',
      input: claudeStop(root),
      root,
      deps: fakes([{ ...held, gate: { ...held.gate, status: 'Blocked' } }]),
    });
  assert.equal(run.kind, 'not_actionable');
  assert.match(
    run.output.systemMessage,
    /could not verify this work: its own run did not complete \(Blocked\) - Visual review incomplete: Contradictory or invalid visual finding\..*1 low-severity or pre-existing item\(s\) are also in the report/,
  );
});
test('only pre-existing visual findings, with the reason the harness really adds, end as session_verified', () => {
  const visual = (status, reasons) => {
    const r = report({ status: 'Needs review', reasons });
    r.visualReview = {
      configured: true,
      status,
      findings: [
        {
          imageId: 'desk',
          dimension: 'layout',
          severity: 'medium',
          title: 'Tab bar stretched',
          expected: 'a',
          actual: 'b',
        },
      ],
      opportunities: [],
      views: ['desk'],
      imageReceipts: [{ id: 'desk', sha256: 'a' }],
    };
    return r;
  };
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    unchangedViews = new Set(['desk']);
  assert.equal(
    decideGate({
      report: visual('findings', ['Visual review findings: declared static views require a clean current review']),
      state: { status: 'needs_review' },
      gate,
      policy,
      unchangedViews,
    }).kind,
    'session_verified',
    'the findings reason alone must not hide a session-verified result',
  );
  assert.equal(
    decideGate({
      report: visual('incomplete', ['Visual review incomplete: declared static views require a clean current review']),
      state: { status: 'needs_review' },
      gate,
      policy,
      unchangedViews,
    }).kind,
    'not_actionable',
    'an incomplete visual review still prevents Verified',
  );
});
test('a visual finding on a screen whose pixels the session did not change is reported, not sent back', async t => {
  const visual = sha => {
    const r = report({ status: 'Needs review' });
    r.visualReview = {
      configured: true,
      status: 'findings',
      findings: [
        {
          imageId: 'desk',
          dimension: 'layout',
          severity: 'medium',
          title: 'Tab bar stretched',
          expected: 'a',
          actual: 'b',
        },
      ],
      opportunities: [],
      views: ['desk'],
      imageReceipts: [{ id: 'desk', sha256: sha }],
    };
    return r;
  };
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 };
  assert.equal(
    decideGate({ report: visual('a'), state: { status: 'needs_review' }, gate, policy }).decision,
    'continue',
    'without a previous session every visual finding counts',
  );
  assert.equal(
    decideGate({
      report: visual('a'),
      state: { status: 'needs_review' },
      gate,
      policy,
      unchangedViews: new Set(['desk']),
    }).kind,
    'session_verified',
  );
  const root = await repo(t),
    stop = s => claudeStop(root, { session: s });
  const first = await runGate({ harness: 'claude', input: stop('s1'), root, deps: fakes([visual('a')]) });
  assert.equal(first.decision, 'continue');
  assert.deepEqual((await gateState(root)).endViews, { desk: 'a' });
  const same = await runGate({ harness: 'claude', input: stop('s2'), root, deps: fakes([visual('a')]) });
  assert.equal(same.kind, 'session_verified', 'same pixels: the earlier session left this screen as it is');
  const other = await runGate({ harness: 'claude', input: stop('s3'), root, deps: fakes([visual('b')]) });
  assert.equal(other.decision, 'continue', "changed pixels: the finding is this session's");
});
test('when only older items in untouched files remain, the session is verified for its own changes', async t => {
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    changed = new Set(['main.js']);
  const old = { ...finding, id: 'f7', severity: 'low', path: 'src/other.js', title: 'Old low issue' },
    mine = { ...finding, id: 'f8', severity: 'low', path: 'main.js', title: 'Low issue in my file' };
  const onlyFindings = ['Review reported findings: source-0', 'Unresolved findings'];
  assert.equal(
    decideGate({
      report: report({ findings: [old], reasons: onlyFindings }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
    }).kind,
    'session_verified',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [old, mine], reasons: onlyFindings }),
      state: { status: 'needs_review' },
      gate: { ...gate, lowRound: true },
      policy,
      changed,
    }).kind,
    'low_only',
    "a low item in a changed file is still the session's (after its one low round)",
  );
  assert.equal(
    decideGate({
      report: report({ findings: [old], reasons: [...onlyFindings, 'Area unreviewed: source-1'] }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
    }).kind,
    'not_actionable',
    'an unreviewed area is never verified',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [old], reasons: onlyFindings }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed: null,
    }).kind,
    'low_only',
    'without a session baseline nothing counts as older',
  );
  const root = await repo(t),
    run = await runGate({
      harness: 'claude',
      input: claudeStop(root),
      root,
      deps: fakes([report({ findings: [old], reasons: onlyFindings })], { sessionChanges: async () => changed }),
    });
  assert.equal(run.kind, 'session_verified');
  assert.match(run.output.systemMessage, /Verified for the changes in this session .* 1 older item\(s\)/);
});
test('a session-verified report header states the session result and the project-wide status without contradicting itself', async t => {
  const old = { ...finding, id: 'f7', severity: 'medium', path: 'src/other.js', title: 'Old issue' },
    changed = new Set(['main.js']);
  const root = await repo(t);
  await runGate({
    harness: 'claude',
    input: claudeStop(root),
    root,
    deps: fakes([report({ findings: [old], reasons: ['Review reported findings: source-0', 'Unresolved findings'] })], {
      sessionChanges: async () => changed,
    }),
  });
  const head = (await readFile(join(root, '.chalko/gate-report.md'), 'utf8')).split('## What was checked')[0];
  assert.match(
    head,
    /Decision: \*\*allow\*\* \(session_verified\) - CHALKO gate: Verified for the changes in this session/,
  );
  assert.match(
    head,
    /Session status: \*\*Verified\*\* for the changes in this session at revision `r1`\. Project-wide status: \*\*Needs review\*\*, because of 1 older item\(s\) in files or screens this session did not change/,
  );
  assert.doesNotMatch(head, /Gate status: \*\*Needs review\*\*/, 'no bare Needs review line under a Verified decision');
  const other = await repo(t);
  await runGate({
    harness: 'claude',
    input: claudeStop(other),
    root: other,
    deps: fakes([report({ findings: [finding] })]),
  });
  assert.match(
    await readFile(join(other, '.chalko/gate-report.md'), 'utf8'),
    /Gate status: \*\*Needs review\*\* at revision `r1`/,
    'other decisions keep the gate status line',
  );
});
test("a new finding in a file the edit reaches is the session's own; findings open before its first stop stay pre-existing", async t => {
  const { reachedFiles } = await import('../scripts/chalko/session-changes.mjs'),
    { knownFindings, reachedBySession } = await import('../scripts/chalko/gate.mjs');
  const imports = {
      'src/screen.js': ['src/lists.js'],
      'src/lists.js': ['src/types.js'],
      'src/far.js': ['src/screen.js'],
    },
    changed = new Set(['src/lists.js']);
  assert.deepEqual(
    [...reachedFiles(imports, changed)].sort(),
    ['src/screen.js', 'src/types.js'],
    'importers and imports of a changed file, one hop, not the changed file itself',
  );
  assert.equal(reachedFiles(null, changed).size, 0);
  assert.equal(
    knownFindings({ reviews: [], findings: [{ id: 'a', status: 'open' }] }),
    null,
    'no completed review: nothing is known to predate the session',
  );
  assert.deepEqual(
    knownFindings({
      reviews: [{ status: 'completed' }],
      findings: [
        { id: 'a', status: 'open' },
        { id: 'b', status: 'resolved' },
      ],
    }),
    ['a'],
    'a resolved finding that reappears is new',
  );
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    reasons = ['Review reported findings: source-0', 'Unresolved findings'];
  const regression = {
      ...finding,
      id: 'new1',
      severity: 'medium',
      path: 'src/screen.js',
      title: 'List total no longer renders',
    },
    older = { ...finding, id: 'old1', severity: 'medium', path: 'src/screen.js', title: 'Old screen issue' },
    far = { ...finding, id: 'far1', severity: 'medium', path: 'src/far.js', title: 'Two hops away' };
  const connected = { ...imports, 'src/types.js': ['src/shared.js'], 'src/unrelated.js': ['src/shared.js'] };
  assert.deepEqual([...reachedFiles(connected, changed, { transitive: true })].sort(), [
    'src/far.js',
    'src/screen.js',
    'src/shared.js',
    'src/types.js',
  ]);
  const reach = { files: reachedFiles(connected, changed, { transitive: true }), known: new Set(['old1']) };
  const v = decideGate({
    report: report({ findings: [regression, older, far], reasons }),
    state: { status: 'needs_review' },
    gate,
    policy,
    changed,
    reach,
  });
  assert.equal(v.decision, 'continue');
  assert.deepEqual(
    v.items.map(i => i.id),
    ['new1', 'far1'],
  );
  assert.equal(v.items[0].reached, true);
  assert.equal(v.deferred, 1);
  assert.match(
    continuationReason({ kind: v.kind, items: v.items, round: 1, max: 3 }),
    /src\/screen\.js:3 List total no longer renders.*New since this session started, in a file connected to the change by an import chain/,
  );
  assert.equal(
    decideGate({
      report: report({ findings: [older], reasons }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
      reach,
    }).kind,
    'session_verified',
    'findings known to predate the session stay pre-existing',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [regression], reasons }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
      reach: null,
    }).kind,
    'session_verified',
    'without a known-findings baseline the old rule applies',
  );
  assert.equal(reachedBySession({ type: 'finding', ...regression }, changed, reach), true);
  assert.equal(preexisting({ type: 'finding', ...regression }, changed, null, reach), false);
  assert.equal(preexisting({ type: 'finding', ...older }, changed, null, reach), true);
  // Through the gate: the first session leaves one open finding; the next session's edit to src/lists.js brings a new one in src/screen.js.
  const root = await repo(t),
    manifest = { files: [], fileImports: imports };
  const d = (findings, reports) =>
    fakes(reports, {
      sessionChanges: async () => changed,
      runTask: async s => {
        s.manifest = { ...(s.manifest ?? {}), ...manifest };
        if (!s.reviews.some(r => r.jobId === 'source-0')) s.reviews.push({ jobId: 'source-0', status: 'completed' });
        for (const f of findings) if (!s.findings.some(x => x.id === f.id)) s.findings.push(f);
        s.status = 'needs_review';
        return s;
      },
    });
  const first = await runGate({
    harness: 'claude',
    input: claudeStop(root, { session: 's1' }),
    root,
    deps: d([older], [report({ findings: [older], reasons })]),
  });
  assert.equal(
    first.decision,
    'continue',
    'first gate run: no earlier review shows the medium finding one hop away predates the session',
  );
  assert.match(first.output.reason, /Old screen issue.*no earlier review shows it predates this session/);
  assert.equal((await gateState(root)).knownFindings, null, 'the first session started without any review');
  const second = await runGate({
    harness: 'claude',
    input: claudeStop(root, { session: 's2' }),
    root,
    deps: d([older, regression], [report({ findings: [older, regression], reasons })]),
  });
  assert.deepEqual((await gateState(root)).knownFindings, ['old1']);
  assert.equal(second.decision, 'continue');
  assert.match(second.output.reason, /List total no longer renders/);
  assert.doesNotMatch(second.output.reason, /Old screen issue/);
  assert.match(
    await readFile(join(root, '.chalko/gate-report.md'), 'utf8'),
    /1 remaining item\(s\) are new findings in files that import or are imported by a file this session changed/,
  );
  const again = await runGate({
    harness: 'claude',
    input: claudeStop(root, { session: 's2', active: true }),
    root,
    deps: d([], [report({ findings: [older, regression], reasons, revision: 'r2' })]),
  });
  assert.equal(again.decision, 'continue', "a later stop of the same session keeps the first stop's baseline");
  assert.deepEqual((await gateState(root)).knownFindings, ['old1']);
});
// A cross-tenant read in an untouched file and a medium defect one import hop from the edited file must not be held back as
// pre-existing, or a run could end "Verified for the changes in this session" with a critical access-control hole open.
const orderDesk = {
  changed: new Set(['src/checkout.mjs']),
  imports: { 'src/checkout.mjs': ['src/inventory.mjs', 'src/catalog.mjs'] },
  reasons: ['Review reported findings: source-architecture', 'Unresolved findings'],
};
const tenant = {
    ...finding,
    id: 'inv1',
    severity: 'critical',
    path: 'src/invoices.mjs',
    line: 2,
    title: 'Invoice read ignores tenant check',
  },
  expiry = {
    ...finding,
    id: 'res1',
    severity: 'medium',
    path: 'src/inventory.mjs',
    line: 1,
    title: 'Reservation expiring exactly now still reduces stock',
  };
const unrelated = {
    ...finding,
    id: 'old9',
    severity: 'medium',
    path: 'src/reports.mjs',
    line: 4,
    title: 'Report header misaligned',
  },
  nan = {
    ...finding,
    id: 'nan1',
    severity: 'low',
    path: 'src/checkout.mjs',
    line: 5,
    title: 'Unknown SKU gives a NaN total',
  };
test('a critical or high pre-existing finding is sent back and never ends as session_verified; unrelated medium ones stay deferred', async t => {
  const { serious } = await import('../scripts/chalko/gate.mjs'),
    gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    { changed, reasons } = orderDesk;
  assert.equal(serious({ type: 'finding', ...tenant }), true);
  assert.equal(serious({ type: 'finding', ...tenant, severity: 'high' }), true);
  assert.equal(serious({ type: 'finding', ...unrelated }), false);
  assert.equal(serious({ type: 'finding', ...tenant, origin: 'visual' }), false);
  const v = decideGate({
    report: report({ findings: [tenant, unrelated], reasons }),
    state: { status: 'needs_review' },
    gate,
    policy,
    changed,
  });
  assert.equal(v.decision, 'continue');
  assert.deepEqual(
    v.items.map(i => i.id),
    ['inv1'],
  );
  assert.equal(v.items[0].preexisting, true);
  assert.equal(v.deferred, 1, 'the unrelated medium finding is still not sent (the pilot app rule)');
  assert.match(
    continuationReason({ kind: v.kind, items: v.items, round: 1, max: 3 }),
    /\[critical\] src\/invoices\.mjs:2 Invoice read ignores tenant check.*\(Pre-existing critical defect found while reviewing this change; fix it or, if it is clearly outside this task, say so in your answer\.\)/,
  );
  assert.equal(
    decideGate({
      report: report({ findings: [unrelated], reasons }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
    }).kind,
    'session_verified',
    'only an unrelated medium item: verified for the session as before',
  );
  for (const g of [
    { ...gate, rounds: 3 },
    { ...gate, rounds: 1, lastRevision: 'r1' },
  ]) {
    const k = decideGate({
      report: report({ findings: [tenant], reasons }),
      state: { status: 'needs_review' },
      gate: g,
      policy,
      changed,
    });
    assert.equal(k.decision, 'allow');
    assert.ok(['rounds_exhausted', 'no_progress'].includes(k.kind), k.kind);
    assert.deepEqual(
      k.items.map(i => i.id),
      ['inv1'],
    );
  }
  assert.notEqual(
    decideGate({
      report: report({ status: 'Verified', findings: [tenant] }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
    }).kind,
    'verified',
    'an open critical finding never reads as Verified',
  );
  assert.equal(
    decideGate({
      report: { ...report({ findings: [tenant, unrelated], reasons }), accepted: ['inv1'] },
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
    }).kind,
    'session_verified',
    'a finding a person accepted no longer blocks or is sent',
  );
  // Through the gate: the agent declines the out-of-task item and stops again without a change; the stop is allowed, not Verified, named for the person.
  const root = await repo(t),
    d = fakes([report({ findings: [tenant], reasons }), report({ findings: [tenant], reasons })], {
      sessionChanges: async () => changed,
    });
  const first = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(first.decision, 'continue');
  assert.match(first.output.reason, /Pre-existing critical defect/);
  const second = await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, deps: d });
  assert.equal(second.kind, 'no_progress');
  assert.doesNotMatch(second.output.systemMessage, /Verified for the changes/);
  assert.match(
    second.output.systemMessage,
    /1 of them predate this session \(critical or high, in files it did not change\): decide whether to fix them or accept them/,
  );
  assert.match(
    await readFile(join(root, '.chalko/gate-report.md'), 'utf8'),
    /1 pre-existing critical or high item\(s\) in files this session did not change are sent to the agent/,
  );
});
test("on a first gate run a medium finding one import hop from a changed file is the session's own; an unreached one stays deferred", async t => {
  const { reachedFiles } = await import('../scripts/chalko/session-changes.mjs'),
    gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    { changed, imports, reasons } = orderDesk;
  const reach = { files: reachedFiles(imports, changed), known: null },
    lowNear = { ...expiry, id: 'res2', severity: 'low', title: 'Minor naming' };
  const v = decideGate({
    report: report({ findings: [expiry, unrelated, lowNear], reasons }),
    state: { status: 'needs_review' },
    gate,
    policy,
    changed,
    reach,
  });
  assert.equal(v.decision, 'continue');
  assert.deepEqual(
    v.items.map(i => i.id),
    ['res1'],
  );
  assert.equal(v.items[0].reached, 'adjacent');
  assert.equal(v.deferred, 2, 'the unreached medium and the reached low stay deferred');
  assert.match(
    continuationReason({ kind: v.kind, items: v.items, round: 1, max: 3 }),
    /src\/inventory\.mjs:1 Reservation expiring.*no earlier review shows it predates this session/,
  );
  assert.equal(
    decideGate({
      report: report({ findings: [unrelated], reasons }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
      reach,
    }).kind,
    'session_verified',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [expiry], reasons }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
      reach: { ...reach, known: new Set(['res1']) },
    }).kind,
    'session_verified',
    'with a baseline, a finding open before the session stays pre-existing',
  );
  // Through the gate on a first run: no completed review before the first stop, so the reached medium goes back.
  const root = await repo(t),
    d = fakes([report({ findings: [expiry, unrelated], reasons })], {
      sessionChanges: async () => changed,
      runTask: async s => {
        s.manifest = { ...(s.manifest ?? {}), files: [], fileImports: imports };
        s.status = 'needs_review';
        return s;
      },
    });
  const run = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(run.decision, 'continue');
  assert.match(run.output.reason, /Reservation expiring exactly now/);
  assert.doesNotMatch(run.output.reason, /Report header misaligned/);
  assert.equal((await gateState(root)).knownFindings, null);
});
test("low items in the session's own files go back once per cycle, then the stop is allowed as low_only", async t => {
  const gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    policy = { maxRounds: 3 },
    { changed, reasons } = orderDesk;
  const v = decideGate({
    report: report({ findings: [nan, unrelated], reasons }),
    state: { status: 'needs_review' },
    gate,
    policy,
    changed,
  });
  assert.equal(v.decision, 'continue');
  assert.equal(v.kind, 'low');
  assert.deepEqual(
    v.items.map(i => i.id),
    ['nan1'],
  );
  assert.equal(v.deferred, 1);
  const reason = continuationReason({ kind: v.kind, items: v.items, round: 1, max: 3 });
  assert.match(
    reason,
    /Low-severity items in your own changes: fix them if the fix is small and safe; otherwise leave them and say why/,
  );
  assert.match(reason, /src\/checkout\.mjs:5 Unknown SKU gives a NaN total/);
  assert.doesNotMatch(reason, /Report header/);
  assert.equal(
    decideGate({
      report: report({ findings: [nan], reasons }),
      state: { status: 'needs_review' },
      gate: { ...gate, lowRound: true },
      policy,
      changed,
    }).kind,
    'low_only',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [nan], reasons }),
      state: { status: 'needs_review' },
      gate: { ...gate, rounds: 3 },
      policy,
      changed,
    }).kind,
    'low_only',
    'no round left',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [nan], reasons: [...reasons, 'Area unreviewed: source-1'] }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
    }).kind,
    'not_actionable',
    'an incomplete review is named, not sent as a low round',
  );
  assert.equal(
    decideGate({
      report: report({ findings: [{ ...nan, path: 'src/reports.mjs' }], reasons }),
      state: { status: 'needs_review' },
      gate,
      policy,
      changed,
    }).kind,
    'session_verified',
    'a low item in an untouched file is never sent',
  );
  const root = await repo(t),
    d = fakes(
      [
        report({ findings: [nan], reasons, revision: 'r1' }),
        report({ findings: [nan], reasons, revision: 'r2' }),
        report({ findings: [nan], reasons, revision: 'r3' }),
      ],
      { sessionChanges: async () => changed },
    );
  const first = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
  assert.equal(first.kind, 'low');
  assert.equal((await gateState(root)).lowRound, true);
  const second = await runGate({ harness: 'claude', input: claudeStop(root, { active: true }), root, deps: d });
  assert.equal(second.kind, 'low_only', 'sent once per cycle');
  const next = await runGate({ harness: 'claude', input: claudeStop(root, { session: 's2' }), root, deps: d });
  assert.equal(next.kind, 'low', 'a new cycle gets its own low round');
});
test('the logged reasons match the final report: no stale task summary, and a failed check is named as failed', async t => {
  const { hash, verificationGate, REGRESSION_EVIDENCE_REASON } = await import('../scripts/chalko/evidence.mjs');
  const base = {
    origin: 'cli',
    revision: 'r1',
    manifest: {
      root: process.cwd(),
      files: ['a.mjs'],
      checks: [{ id: 'chalko:ui', command: ['node', 'ui.mjs'] }],
      stack: [],
    },
    reviewJobs: [],
    reviews: [],
    findings: [],
  };
  const failedRun = {
    checkId: 'chalko:ui',
    status: 'failed',
    exitCode: 1,
    revision: 'r1',
    endRevision: 'r1',
    command: ['node', 'ui.mjs'],
    cwdHash: hash(process.cwd()),
  };
  assert.ok(
    verificationGate({ ...base, evidence: [failedRun] }, 'r1').reasons.includes('Check failed: chalko:ui (exit 1)'),
  );
  assert.ok(
    verificationGate(
      { ...base, evidence: [{ ...failedRun, status: 'blocked', exitCode: null }] },
      'r1',
    ).reasons.includes('Check incomplete: chalko:ui'),
    'not run or blocked stays incomplete',
  );
  // runTask ends with its own gate reasons as the stop reason, computed before the gate persists regression evidence.
  const stale = [REGRESSION_EVIDENCE_REASON, 'Review reported findings: source-0', 'Unresolved findings'],
    finalReasons = ['Review reported findings: source-0', 'Unresolved findings'];
  const run = async stopReason => {
    const root = await repo(t);
    const d = fakes([], {
      runTask: async s => {
        s.gate = { status: 'Needs review', reasons: stale };
        s.stopReason = stopReason ?? stale.join('; ');
        s.status = 'needs_review';
        return s;
      },
      statusReport: async s => ({ ...report({ findings: [nan], reasons: finalReasons }), stopReason: s.stopReason }),
    });
    const r = await runGate({ harness: 'claude', input: claudeStop(root), root, deps: d });
    return { r, task: await readTaskSnapshot(root) };
  };
  const { r, task } = await run();
  assert.ok(!r.reasons.some(x => x.includes(REGRESSION_EVIDENCE_REASON)), r.reasons.join(' | '));
  assert.equal(task.stopReason, null);
  assert.deepEqual(r.reasons, finalReasons);
  const kept = await run('Agent call budget reached');
  assert.equal(kept.task.stopReason, 'Agent call budget reached', 'a real stop reason is kept');
  assert.ok(kept.r.reasons.includes('Agent call budget reached'));
});

const snapshotBeforePrompt = (root, harness, input) =>
  gateCommand(['--harness', harness, '--root', root, '--capture-baseline'], {
    stdin: Readable.from([
      JSON.stringify({ ...input, hook_event_name: 'UserPromptSubmit', prompt: 'Update the app behavior' }),
    ]),
    deps: { env: {} },
  });
function baselineGateDeps(root) {
  return fakes([], {
    regressionCoverage: undefined,
    // A required node --test check runs the fixture's *.test.mjs files; a test no required check runs does not meet the criterion.
    async runTask(state) {
      state.manifest = await inspectRepository(root);
      state.manifest.checks = [{ id: 'unit', command: ['node', '--test'], required: true }];
      return state;
    },
    async statusReport(state) {
      return report({ status: 'Verified', revision: state.manifest.revision });
    },
  });
}
test('pre-prompt snapshots ignore old dirty tests, catch commits before the first stop and carry the baseline through a continuation', async t => {
  const root = await repo(t);
  const git = (...args) =>
    new Promise((ok, no) =>
      execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...args], error =>
        error ? no(error) : ok(),
      ),
    );
  await git('init', '-q');
  await writeFile(join(root, 'old.test.mjs'), '// committed test\n');
  await git('add', '-A');
  await git('commit', '-qm', 'before either task');
  await writeFile(join(root, 'old.test.mjs'), 'import "./main.js";\n// previous task edited this tracked test\n');
  await writeFile(join(root, 'pending.test.mjs'), '// previous task left this test untracked\n');
  const event = claudeStop(root),
    deps = baselineGateDeps(root);
  assert.deepEqual(await snapshotBeforePrompt(root, 'claude', event), {});
  await writeFile(join(root, 'main.js'), 'export const value=2;\n');
  await git('add', 'main.js');
  await git('commit', '-qm', 'current task behavior before first stop');
  const first = await runGate({ harness: 'claude', input: event, root, deps });
  assert.equal(first.output.decision, 'block', 'a Git baseline taken at this stop would miss the committed change');
  assert.match(first.reason, /Regression test missing .*main\.js/);
  assert.equal((await readTaskSnapshot(root)).gateRegression.source, 'prompt');
  await writeFile(join(root, 'pending.test.mjs'), 'import "./main.js";\n// current task amended the existing test\n');
  const after = await runGate({ harness: 'claude', input: { ...event, stop_hook_active: true }, root, deps });
  assert.equal(after.kind, 'verified');
  const saved = await readTaskSnapshot(root);
  assert.equal(saved.gateRequirements.regressionTests, true);
  assert.equal(saved.gateRegression.status, 'covered');
  assert.deepEqual(
    saved.gateRegression.tests,
    ['pending.test.mjs'],
    'the test edited before the prompt does not count',
  );
  assert.equal(saved.gateRegression.revision, saved.manifest.revision);
  assert.equal(saved.gate.status, 'Verified');
  await assert.rejects(access(join(root, '.chalko/gate-baseline.json')), 'a terminal decision closes the snapshot');
  await runGate({ harness: 'claude', input: event, root, deps });
  const next = await readTaskSnapshot(root);
  assert.equal(next.gateRegression.source, 'git', 'a later stop must not borrow the closed prompt');
  assert.equal(next.gateRegression.baselineId, null);
});
test('a Codex stop cannot borrow the regression baseline of another turn', async t => {
  const root = await repo(t),
    event = { ...claudeStop(root), turn_id: 'turn-a' },
    deps = baselineGateDeps(root);
  assert.deepEqual(await snapshotBeforePrompt(root, 'codex', event), {});
  await writeFile(join(root, 'main.js'), 'export const value=2;\n');
  assert.deepEqual(await snapshotBeforePrompt(root, 'codex', event), {}, 'steering keeps the original turn snapshot');
  const result = await runGate({ harness: 'codex', input: { ...event, turn_id: 'turn-b' }, root, deps });
  assert.equal(result.kind, 'coverage_unknown', 'no Git baseline either, so the criterion is not evaluated');
  const matching = await runGate({ harness: 'codex', input: event, root, deps });
  assert.equal(matching.output.decision, 'block');
  assert.match(matching.reason, /Regression test missing/);
  await writeFile(join(root, 'main.test.mjs'), 'import "./main.js";\n');
  const continuation = await runGate({ harness: 'codex', input: { ...event, stop_hook_active: true }, root, deps });
  assert.equal(continuation.kind, 'verified');
});
test('a prompt in another worktree of the installed repository is snapshotted where its stop will be gated', async t => {
  const root = await repo(t),
    tree = join(root, '.claude', 'worktrees', 'w1');
  await mkdir(tree, { recursive: true });
  await writeFile(join(tree, 'main.js'), 'export const value=1;\n');
  const target = await realpath(tree),
    seen = [];
  const out = await gateCommand(['--harness', 'claude', '--root', root, '--capture-baseline'], {
    stdin: Readable.from([JSON.stringify({ ...claudeStop(tree), hook_event_name: 'UserPromptSubmit' })]),
    deps: {
      env: {},
      gateTarget: async (installed, eventRoot) => {
        seen.push(eventRoot);
        return { target, origin: installed };
      },
    },
  });
  assert.deepEqual(out, {});
  assert.equal(seen.length, 1);
  assert.ok(JSON.parse(await readFile(join(tree, '.chalko/gate-baseline.json'), 'utf8')).files['main.js']);
  await assert.rejects(
    access(join(root, '.chalko/gate-baseline.json')),
    'the installed root keeps no snapshot for a worktree session',
  );
});
test('a nested gate and malformed prompt events never replace the snapshot', async t => {
  const root = await repo(t),
    event = claudeStop(root);
  const nested = await gateCommand(['--harness', 'claude', '--root', root, '--capture-baseline'], {
    stdin: Readable.from([JSON.stringify({ ...event, hook_event_name: 'UserPromptSubmit' })]),
    deps: { env: { CHALKO_GATE_ACTIVE: '1' } },
  });
  assert.deepEqual(nested, {});
  await assert.rejects(access(join(root, '.chalko/gate-baseline.json')));
  const wrong = await snapshotBeforePrompt(root, 'claude', { ...event, session_id: undefined });
  assert.match(wrong.systemMessage, /CHALKO prompt baseline unavailable/);
  assert.throws(() => parseGateArguments(['--harness', 'antigravity', '--capture-baseline']), /only Claude\/Codex/);
  assert.throws(
    () => parseGateArguments(['--harness', 'claude', '--capture-baseline', '--trust-checks']),
    /only Claude\/Codex/,
  );
});

test('gate continuation guards override an otherwise verified report', () => {
  const policy = gatePolicy('claude'),
    gate = { rounds: 0, sentImprovements: [] },
    current = report({ status: 'Verified' });
  for (const state of [{ status: 'paused' }, { status: 'verified', pendingMutation: true }]) {
    const decision = decideGate({ report: current, state, gate, policy, coverage: { status: 'not_needed' } });
    assert.equal(decision.kind, 'human');
  }
  const waiting = decideGate({
    report: current,
    state: { status: 'waiting_limit', retryAt: '2030-01-01T00:00:00Z' },
    gate,
    policy,
    coverage: { status: 'covered' },
  });
  assert.equal(waiting.kind, 'waiting_limit');
});
test('a report held only by the persisted regression evidence is decided by the criterion itself', () => {
  const policy = gatePolicy('claude'),
    gate = { rounds: 0, sentImprovements: [], lastRevision: null },
    held = report({ status: 'Needs review', reasons: ['Regression-test criterion lacks current gate evidence'] });
  const missing = { status: 'missing', behavior: ['main.js'], tests: [], uncovered: ['main.js'] };
  const sent = decideGate({ report: held, state: { status: 'needs_review' }, gate, policy, coverage: missing });
  assert.equal(sent.decision, 'continue');
  assert.equal(sent.items[0].type, 'criterion');
  assert.equal(
    decideGate({
      report: held,
      state: { status: 'needs_review' },
      gate: { ...gate, rounds: 3 },
      policy,
      coverage: missing,
    }).kind,
    'untested',
  );
  assert.equal(
    decideGate({
      report: held,
      state: { status: 'needs_review' },
      gate,
      policy,
      coverage: { status: 'unknown', reason: 'no baseline' },
    }).kind,
    'coverage_unknown',
  );
  assert.equal(
    decideGate({ report: held, state: { status: 'needs_review' }, gate, policy, coverage: { status: 'covered' } }).kind,
    'coverage_unknown',
    'evidence that does not match is never read as verified',
  );
});

test('Antigravity without a Git baseline records the regression criterion as not evaluated', async t => {
  const root = await repo(t),
    deps = fakes([report({ status: 'Verified' })], { regressionCoverage: undefined });
  const result = await runGate({
    harness: 'antigravity',
    root,
    options: { adapter: 'codex' },
    input: {
      conversationId: 'ag-session',
      workspacePaths: [root],
      fullyIdle: true,
      terminationReason: 'model_stop',
      executionNum: 1,
    },
    deps,
  });
  assert.equal(result.kind, 'coverage_unknown');
  assert.equal(result.status, 'Needs review');
  const saved = await readTaskSnapshot(root);
  assert.equal(saved.gateRequirements.regressionTests, true);
  assert.equal(saved.gateRegression.status, 'unknown');
  assert.equal(saved.gateRegression.source, 'git');
  assert.equal(saved.gate.status, 'Needs review');
});

test('a paused gate keeps its snapshot and cycle budget when the same task resumes', async t => {
  const root = await repo(t),
    event = claudeStop(root);
  await snapshotBeforePrompt(root, 'claude', event);
  const deps = fakes([report({ findings: [finding], revision: 'r1' }), report({ status: 'Verified', revision: 'r2' })]);
  await runGate({ harness: 'claude', input: event, root, deps });
  const before = await gateState(root),
    paused = await readTaskSnapshot(root);
  paused.status = 'paused';
  paused.calls = 2;
  await saveTask(paused);
  const stopped = await runGate({ harness: 'claude', input: { ...event, stop_hook_active: true }, root, deps });
  assert.equal(stopped.kind, 'human');
  const suspended = await gateState(root);
  assert.equal(suspended.suspended, true);
  assert.equal(suspended.baselineId, before.baselineId, "the suspended stop keeps the cycle's snapshot id");
  await access(join(root, '.chalko/gate-baseline.json'));
  const resumed = await readTaskSnapshot(root);
  resumed.status = 'pending';
  await saveTask(resumed);
  const complete = await runGate({ harness: 'claude', input: event, root, deps });
  assert.equal(complete.kind, 'verified');
  assert.equal((await gateState(root)).cycleId, before.cycleId);
  assert.equal((await readTaskSnapshot(root)).calls, 2);
});

test('a pre-prompt snapshot blocks edited or removed validators even without a Git diff', async t => {
  const git = (root, ...args) =>
    new Promise((ok, no) =>
      execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...args], error =>
        error ? no(error) : ok(),
      ),
    );
  for (const variant of ['committed', 'removed']) {
    const root = await repo(t),
      event = claudeStop(root),
      file = join(root, 'check.mjs');
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'fixture', scripts: { test: 'node check.mjs' } }),
    );
    await writeFile(file, 'throw Error("expected failure");\n');
    if (variant === 'committed') {
      await git(root, 'init', '-q');
      await git(root, 'add', '-A');
      await git(root, 'commit', '-qm', 'baseline');
    }
    assert.deepEqual(await snapshotBeforePrompt(root, 'claude', event), {});
    if (variant === 'committed') {
      await writeFile(file, '// disabled\n');
      await git(root, 'add', 'check.mjs');
      await git(root, 'commit', '-qm', 'disabled');
    } else await unlink(file);
    const deps = fakes([report({ status: 'Verified' })], {
      runTask: async () => {
        throw Error('an edited validator must not execute');
      },
    });
    const result = await runGate({ harness: 'claude', input: event, root, deps });
    assert.equal(result.decision, 'continue', variant);
    assert.match(result.reason, /changed the protected validation file check\.mjs/);
    assert.equal(result.status, 'Needs review');
    const state = await readTaskSnapshot(root);
    assert.deepEqual(state.gateValidators.edited, ['check.mjs']);
    assert.notEqual(state.status, 'verified');
  }
});
test('unreadable validation selection stops before executing checks and persists a named blocker', async t => {
  const root = await repo(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node "$SEED"' } }));
  const deps = fakes([], {
    runTask: async () => {
      throw Error('unknown validators must not execute');
    },
  });
  const result = await runGate({ harness: 'claude', input: claudeStop(root), root, deps });
  assert.equal(result.decision, 'allow');
  assert.equal(result.kind, 'human');
  assert.equal(result.status, 'Blocked');
  assert.match(result.message, /Protected validation files could not be determined/);
  assert.match((await readTaskSnapshot(root)).stopReason, /Dynamic validation script/);
});
test('a paused early stop in another session cannot inherit or replace the active gate cycle', async t => {
  const root = await repo(t),
    a = claudeStop(root, { session: 'A' }),
    b = claudeStop(root, { session: 'B' });
  const started = await runGate({
    harness: 'claude',
    input: a,
    root,
    deps: fakes([report({ findings: [finding], revision: 'r1' })]),
  });
  assert.equal(started.decision, 'continue');
  const original = await gateState(root),
    paused = await readTaskSnapshot(root);
  paused.status = 'paused';
  await saveTask(paused);
  const early = await runGate({ harness: 'claude', input: b, root, deps: fakes([]) });
  assert.equal(early.round, 0);
  assert.deepEqual(await gateState(root), original);
  const resumed = await readTaskSnapshot(root);
  resumed.status = 'pending';
  await saveTask(resumed);
  const next = await runGate({
    harness: 'claude',
    input: b,
    root,
    deps: fakes([report({ findings: [finding], revision: 'r2' })]),
  });
  assert.equal(next.round, 1);
  assert.notEqual((await gateState(root)).cycleId, original.cycleId);
  assert.equal((await gateState(root)).sessionId, 'B');
});
test('a no-edit turn with a matching prompt snapshot retains the prior result without rerunning checks', async t => {
  const root = await repo(t),
    a = claudeStop(root, { session: 'A' }),
    b = claudeStop(root, { session: 'B' }),
    revision = (await inspectRepository(root)).revision;
  const first = await runGate({
    harness: 'claude',
    input: a,
    root,
    deps: fakes([report({ status: 'Verified', revision })]),
  });
  assert.equal(first.kind, 'verified');
  const original = await gateState(root);
  assert.deepEqual(await snapshotBeforePrompt(root, 'claude', b), {});
  const result = await runGate({
    harness: 'claude',
    input: b,
    root,
    deps: fakes([report({ status: 'Verified', revision })], {
      runTask: async () => {
        throw Error('no-edit turn must not rerun work');
      },
    }),
  });
  assert.equal(result.kind, 'no_changes');
  assert.equal(result.status, 'Verified');
  assert.match(result.message, /previous gate status: Verified/i);
  assert.equal((await gateState(root)).cycleId, original.cycleId);
  await assert.rejects(access(join(root, '.chalko/gate-baseline.json')));

  const focusedInput = claudeStop(root, { session: 'C' });
  assert.deepEqual(await snapshotBeforePrompt(root, 'claude', focusedInput), {});
  const focused = fakes([report({ status: 'Verified', revision })]);
  const switched = await runGate({
    harness: 'claude',
    root,
    input: focusedInput,
    options: { focusedReview: true },
    deps: focused,
  });
  assert.equal(switched.kind, 'verified');
  assert.equal(focused.runs.length, 1, 'an opt-in policy change invalidates the no-edit shortcut');
});

test('an early pause in a new prompt never reopens a completed cycle of the same session', async t => {
  const root = await repo(t),
    event = claudeStop(root);
  await runGate({
    harness: 'claude',
    input: event,
    root,
    deps: fakes([report({ findings: [finding], revision: 'r1' })]),
  });
  await runGate({
    harness: 'claude',
    input: { ...event, stop_hook_active: true },
    root,
    deps: fakes([report({ status: 'Verified', revision: 'r2' })]),
  });
  const completed = await gateState(root);
  assert.equal(completed.rounds, 1);
  assert.equal(completed.lastDecision, 'allow');
  await snapshotBeforePrompt(root, 'claude', event);
  const state = await readTaskSnapshot(root);
  state.status = 'paused';
  await saveTask(state);
  const paused = await runGate({ harness: 'claude', input: event, root, deps: fakes([]) });
  assert.equal(paused.round, 0);
  assert.deepEqual(await gateState(root), completed);
  const resumed = await readTaskSnapshot(root);
  resumed.status = 'pending';
  await saveTask(resumed);
  const next = await runGate({
    harness: 'claude',
    input: event,
    root,
    deps: fakes([report({ findings: [finding], revision: 'r3' })]),
  });
  assert.equal(next.round, 1);
  assert.notEqual((await gateState(root)).cycleId, completed.cycleId);
});
const invalidJourney = id =>
  JSON.stringify({
    schema: 1,
    id,
    criterion: 'The heading stays',
    steps: [{ action: 'assertText', target: '#title', expected: 'Title' }],
  });
const journeyFixture = async t => {
  const root = await repo(t);
  await writeFile(join(root, 'index.html'), '<!doctype html><title>T</title><h1 id="title">Title</h1>');
  await mkdir(join(root, 'checks', 'added'), { recursive: true });
  return root;
};
const cliStatus = root =>
  new Promise((resolve, reject) =>
    execFile(process.execPath, [cli, 'status', root, '--json'], (error, stdout, stderr) => {
      if (!stdout) return reject(Error(stderr, { cause: error }));
      try {
        resolve({ exitCode: error?.code ?? 0, report: JSON.parse(stdout) });
      } catch (error) {
        reject(error);
      }
    }),
  );
const commitFixture = async root => {
  const git = (...args) =>
    new Promise((resolve, reject) =>
      execFile(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
        { cwd: root },
        error => (error ? reject(error) : resolve()),
      ),
    );
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
};

test('an invalid journey file the session added goes back with its reason; one that predates the session still blocks', async t => {
  // Added by the agent after the pre-prompt snapshot: a finding with the step and the expected target shape, then Needs review.
  const root = await repo(t),
    event = claudeStop(root);
  // A page gives the built-in UI check, which consumes journeys.
  await writeFile(join(root, 'index.html'), '<!doctype html><title>T</title><h1 id="title">Title</h1>');
  await mkdir(join(root, 'checks', 'added'), { recursive: true });
  assert.deepEqual(await snapshotBeforePrompt(root, 'claude', event), {});
  await writeFile(join(root, 'checks', 'added', 'agent.journey.json'), invalidJourney('agent'));
  const deps = fakes([], {
    runTask: async () => {
      throw Error('checks must not run while a journey is invalid');
    },
  });
  const sent = await runGate({ harness: 'claude', input: event, root, deps });
  assert.equal(sent.decision, 'continue');
  assert.equal(sent.status, 'Needs review');
  assert.match(sent.reason, /checks\/added\/agent\.journey\.json that you added is invalid/);
  assert.match(sent.reason, /\{"selector": "#total"\}.*\(step 1\)/);
  const again = await runGate({ harness: 'claude', input: { ...event, stop_hook_active: true }, root, deps });
  assert.equal(again.decision, 'allow');
  assert.notEqual(again.kind, 'human');
  assert.equal(again.status, 'Needs review');
  // Present before the prompt: the agent did not write it, so it is not sent back as the agent's work.
  const older = await repo(t),
    olderEvent = claudeStop(older);
  await writeFile(join(older, 'index.html'), '<!doctype html><title>T</title><h1 id="title">Title</h1>');
  await mkdir(join(older, 'checks', 'added'), { recursive: true });
  await commitFixture(older);
  await writeFile(join(older, 'checks', 'added', 'old.journey.json'), invalidJourney('old'));
  await snapshotBeforePrompt(older, 'claude', olderEvent);
  const blocked = await runGate({ harness: 'claude', input: olderEvent, root: older, deps });
  assert.equal(blocked.kind, 'human');
  assert.equal(blocked.status, 'Blocked');
  assert.match(blocked.message, /Protected validation files could not be determined/);
  const policyPath = join(older, 'chalko.config.json');
  await writeFile(policyPath, '{}');
  const policyBlock = await runGate({ harness: 'claude', input: olderEvent, root: older, deps });
  assert.match(policyBlock.message, /chalko.config.json changed/);
  await unlink(policyPath);
  const replayed = await runGate({ harness: 'claude', input: olderEvent, root: older, deps });
  assert.equal(replayed.kind, 'human');
  assert.equal(replayed.status, 'Blocked');
});

test('the first invalid journey Stop persists its decision for status without a task checkpoint', async t => {
  const root = await journeyFixture(t),
    input = claudeStop(root);
  await snapshotBeforePrompt(root, 'claude', input);
  await writeFile(join(root, 'checks', 'added', 'agent.journey.json'), invalidJourney('agent'));
  const result = await runGate({ harness: 'claude', input, root });
  assert.equal(result.decision, 'continue');
  await writeFile(join(root, '.chalko', 'gate.json'), JSON.stringify({ lastDecision: 'allow' }));
  const { exitCode, report } = await cliStatus(root);
  assert.equal(exitCode, 2);
  assert.equal(report.taskId, null);
  assert.equal(report.gate.status, 'Needs review');
  assert.equal(report.gate.decision, 'continue');
  assert.match(report.stopReason, /agent\.journey\.json.*step 1/);
  assert.match(await readFile(join(root, '.chalko', 'gate-report.md'), 'utf8'), /agent\.journey\.json.*step 1/);
  await assert.rejects(readTaskSnapshot(root), { code: 'ENOENT' });
});

test('the first Stop compares invalid journeys with the Git base when no prompt snapshot exists', async t => {
  const root = await journeyFixture(t);
  await commitFixture(root);
  const path = join(root, 'checks', 'added', 'agent.journey.json');
  await writeFile(path, invalidJourney('agent'));
  const input = claudeStop(root);
  const result = await runGate({ harness: 'claude', input, root, options: { maxRounds: 1 } });
  assert.equal(result.decision, 'continue');
  assert.equal(result.round, 1);

  // The journey repair consumes the same round budget as its first Stop.
  await writeFile(path, invalidJourney('agent').replace('"#title"', '{"selector":"#title"}'));
  const next = await runGate({
    harness: 'claude',
    input: claudeStop(root, { active: true }),
    root,
    options: { maxRounds: 1 },
    deps: fakes([report({ findings: [finding] })]),
  });
  assert.equal(next.decision, 'allow');
  assert.equal(next.kind, 'rounds_exhausted');
  assert.equal(next.round, 1);

  const committed = await journeyFixture(t);
  await writeFile(join(committed, 'checks', 'added', 'older.journey.json'), invalidJourney('older'));
  await commitFixture(committed);
  const blocked = await runGate({ harness: 'claude', input: claudeStop(committed), root: committed });
  assert.equal(blocked.status, 'Blocked');
  const saved = await cliStatus(committed);
  assert.equal(saved.exitCode, 3);
  assert.equal(saved.report.gate.decision, 'allow');
  assert.equal(saved.report.gate.kind, 'human');
});

test('an invalid journey uses the host token budget before requesting a continuation', async t => {
  for (const existingTask of [false, true]) {
    const root = await journeyFixture(t),
      input = claudeStop(root);
    if (existingTask) await createTask(root, 'audit', gatePolicy('claude', {}).task, { origin: 'gate' });
    await snapshotBeforePrompt(root, 'claude', input);
    await writeFile(join(root, 'checks', 'added', 'agent.journey.json'), invalidJourney('agent'));
    let reads = 0;
    const result = await runGate({
      harness: 'claude',
      input,
      root,
      options: { maxAgentTokens: 1000 },
      deps: {
        hostUsageSince: async ({ since }) => {
          reads++;
          assert.ok(Number.isSafeInteger(since));
          return existingTask
            ? { status: 'unavailable', reason: 'transcript_missing' }
            : { status: 'measured', tokens: 2000 };
        },
      },
    });
    assert.equal(reads, 1);
    assert.equal(result.decision, 'allow');
    assert.equal(result.kind, 'budget_exhausted');
    assert.equal(result.round, 0);
    assert.match(result.message, /[Bb]udget/);
    const { exitCode, report } = await cliStatus(root);
    assert.equal(exitCode, 2);
    assert.equal(report.gate.status, 'Needs review');
    assert.equal(report.gate.kind, 'budget_exhausted');
    assert.match(report.stopReason, /[Bb]udget/);
  }
});

test('the gate uses remaining rounds when first-Stop repair exposes a second invalid journey', async t => {
  const root = await journeyFixture(t);
  const input = claudeStop(root);
  await snapshotBeforePrompt(root, 'claude', input);
  const folder = join(root, 'checks', 'added');
  const firstPath = join(folder, 'first.journey.json');
  await writeFile(firstPath, invalidJourney('first'));
  await writeFile(join(folder, 'second.journey.json'), invalidJourney('second'));
  const stop = active =>
    runGate({ harness: 'claude', input: { ...input, stop_hook_active: active }, root, options: { maxRounds: 3 } });
  const first = await stop(false);
  assert.equal(first.decision, 'continue');
  assert.match(first.reason, /first\.journey\.json/);

  await writeFile(firstPath, invalidJourney('first').replace('"#title"', '{"selector":"#title"}'));
  const next = await stop(true);
  assert.equal(next.decision, 'continue');
  assert.equal(next.round, 2);
  assert.match(next.reason, /second\.journey\.json/);

  const unchanged = await stop(true);
  assert.equal(unchanged.kind, 'no_progress');
  assert.equal(unchanged.round, 2);
});

test('Polish caps invalid journey repairs before task discovery and preserves a smaller limit', async t => {
  for (const maxRounds of [3, 1]) {
    const root = await journeyFixture(t);
    const input = claudeStop(root);
    await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ visualReview: { polish: true } }));
    await snapshotBeforePrompt(root, 'claude', input);
    const limit = Math.min(2, maxRounds);
    for (let i = 0; i <= limit; i++) {
      const id = 'step-' + i;
      const path = join(root, 'checks', 'added', id + '.journey.json');
      await writeFile(path, invalidJourney(id));
      const result = await runGate({
        harness: 'claude',
        input: { ...input, stop_hook_active: i > 0 },
        root,
        options: { maxRounds },
      });
      if (i === limit) {
        assert.equal(result.kind, 'rounds_exhausted');
        assert.equal(result.round, limit);
      } else {
        assert.equal(result.decision, 'continue');
        assert.match(result.reason, new RegExp('round ' + (i + 1) + '/' + limit));
        await writeFile(path, invalidJourney(id).replace('"#title"', '{"selector":"#title"}'));
      }
    }
  }
});

test('Polish keeps suggestions advisory even for a fully verified task and still routes defects', () => {
  const r = report({ status: 'Verified', opportunities: [{ id: 'idea', priority: 'high', taste: true }] });
  const args = { report: r, state: {}, gate: { rounds: 0, sentImprovements: [] }, policy: { maxRounds: 2 } };
  assert.equal(decideGate(args).kind, 'improvement');
  r.visualReview.polish = true;
  assert.equal(decideGate(args).kind, 'verified');
  r.gate.status = 'Needs review';
  r.findings = [finding];
  assert.equal(decideGate(args).decision, 'continue');
  args.gate.rounds = 2;
  assert.equal(decideGate(args).kind, 'rounds_exhausted');
});
