import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, symlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { handoffLines } from '../scripts/chalko/handoff.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
// A per-call timeout can interrupt a deep source review or leave a confirmed defect without a repair plan. The run continues
// within the task budget when usage can be bounded and stops fail-closed when it cannot. Synthetic fixtures only: the provider
// is faked and the Codex sessions folder is a temporary directory (the real home directory is never read).
const digest = s => createHash('sha256').update(s).digest('hex'),
  sid = '0199a7c2-1234-7abc-8def-123456789abc';
const pad = n => String(n).padStart(2, '0');
async function sessionsDir(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chalko-codex-sessions-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
/** A Codex rollout log as Codex writes it under sessions/YYYY/MM/DD (local date). */
async function rollout(
  dir,
  id,
  {
    totals = [
      [12000, 4000, 900],
      [20000, 8000, 3000],
    ],
    metaId = id,
    date = new Date(),
    extra = [],
    window = 272000,
    tail = '',
  } = {},
) {
  const day = join(dir, String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
  await mkdir(day, { recursive: true });
  const usage = ([input, cached, output]) => ({
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: Math.floor(output / 2),
    total_tokens: input + output,
  });
  const lines = [
    {
      timestamp: date.toISOString(),
      type: 'session_meta',
      payload: {
        id: metaId,
        timestamp: date.toISOString(),
        cwd: 'C:/fixture',
        originator: 'codex_exec',
        cli_version: '0.171.0-alpha.13',
      },
    },
    { timestamp: date.toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: {} } },
    ...totals.map((total, i) => ({
      timestamp: date.toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: usage(total),
          last_token_usage: usage(i ? total.map((v, k) => v - totals[i - 1][k]) : total),
          ...(window === null ? {} : { model_context_window: window }),
        },
      },
    })),
    ...extra,
  ];
  const file = join(day, 'rollout-' + date.toISOString().slice(0, 19).replaceAll(':', '-') + '-' + id + '.jsonl');
  await writeFile(file, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n' + tail);
  return file;
}
async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-timeout-finish-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/test.mjs' } }),
  );
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'checks/test.mjs'),
    "import assert from 'node:assert/strict';import {answer}from'../app.js';assert.equal(answer,43);",
  );
  return {
    root,
    state: await createTask(root, 'fix', {
      adapter: 'codex',
      trustChecks: true,
      concurrency: 1,
      maxTokens: 700000,
      maxMinutes: 45,
      ...options,
    }),
  };
}
async function review(o) {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
    source = await readFile(join(o.root, 'app.js'), 'utf8');
  const findings =
    files.includes('app.js') && source.includes('42')
      ? [
          {
            title: 'Wrong answer',
            severity: 'medium',
            path: 'app.js',
            line: 1,
            expected: '43',
            actual: '42',
            reproduction: ['node checks/test.mjs'],
            evidence: ['app.js:1 exports 42'],
          },
        ]
      : [];
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      providerInvoked: true,
      text: JSON.stringify({ findings, reviewedFiles: files }),
      usage: { inputTokens: 10, outputTokens: 5 },
      exitCode: 0,
    },
    () => source.includes('42'),
  );
}
async function proposal(o) {
  const source = await readFile(join(o.root, 'app.js'), 'utf8');
  return {
    status: 'completed',
    providerInvoked: true,
    text: JSON.stringify({
      edits: [{ path: 'app.js', expectedHash: digest(source), content: source.replace('42', '43') }],
    }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
}
/** The repair-plan call of the evidence run: Codex starts a session, then the process is stopped at the per-call limit with no final usage. */
const timedOutPlan = async o => {
  await o.onSession(sid);
  return {
    status: 'blocked',
    providerInvoked: true,
    reason: 'timeout',
    sessionId: sid,
    usage: null,
    text: '',
    exitCode: null,
  };
};

test('per-call timeouts are sized by call kind and scope size, bounded by the remaining time and an explicit override', async () => {
  const { callTimeoutMs } = await import('../scripts/chalko/call-timeout.mjs');
  const base = 180000,
    size = (kind, extra = {}) =>
      callTimeoutMs({
        adapter: 'codex',
        baseMs: base,
        kind,
        tier: 'standard',
        promptBytes: 8000,
        remainingMs: 3600000,
        ...extra,
      }).timeoutMs;
  assert.equal(size('review', { tier: 'fast' }), base, 'a small low-risk review keeps the base limit');
  assert.equal(size('review'), base);
  assert.ok(size('review', { tier: 'deep' }) > base, 'a deep review gets more time than a standard one');
  assert.ok(size('architecture') > base);
  assert.ok(size('repair-plan') >= 2 * base, 'an edit proposal writes complete files and gets at least twice the base');
  assert.ok(size('native-repair') > size('repair-plan'), 'an editing session gets the most time');
  assert.ok(size('repair-plan', { promptBytes: 100000 }) > size('repair-plan'), 'a larger scope gets more time');
  assert.ok(size('native-repair', { promptBytes: 128 * 1024 }) <= 6 * base, 'sized limits are capped');
  assert.equal(size('repair-plan', { remainingMs: 90000 }), 90000, 'never past the remaining active-minute budget');
  assert.ok(
    size('review', { previousTimeoutMs: base }) >= 2 * base,
    'a call retried after a timeout gets at least twice the limit that expired',
  );
  const explicit = callTimeoutMs({
    adapter: 'codex',
    baseMs: base,
    explicitMs: 300000,
    kind: 'native-repair',
    tier: 'deep',
    promptBytes: 100000,
    remainingMs: 3600000,
  });
  assert.deepEqual(
    [explicit.timeoutMs, explicit.basis],
    [300000, 'explicit'],
    '--call-timeout-seconds replaces sizing',
  );
  assert.equal(
    callTimeoutMs({
      adapter: 'codex',
      baseMs: base,
      explicitMs: 300000,
      kind: 'review',
      tier: 'fast',
      promptBytes: 1,
      remainingMs: 120000,
    }).timeoutMs,
    120000,
    'an explicit limit is still bounded by the remaining time',
  );
  for (const adapter of ['api', 'opencode', 'antigravity', 'antigravity-sdk'])
    assert.equal(
      callTimeoutMs({
        adapter,
        baseMs: base,
        kind: 'repair-plan',
        tier: 'deep',
        promptBytes: 100000,
        remainingMs: 3600000,
      }).timeoutMs,
      base,
      adapter + ' keeps its flat limit',
    );
});

test('--call-timeout-seconds is parsed, bounded and validated as a saved execution option', async () => {
  const { parseArguments } = await import('../scripts/chalko.mjs');
  const { resolveExecutionOptions } = await import('../scripts/chalko/execution-options.mjs');
  assert.equal(parseArguments(['resume', '--call-timeout-seconds', '400']).options.callTimeoutMs, 400000);
  assert.throws(() => parseArguments(['fix', '--call-timeout-seconds', '3601']), /cannot exceed 3600/);
  assert.throws(() => parseArguments(['fix', '--call-timeout-seconds', '0']), /Invalid numeric option/);
  assert.throws(() => resolveExecutionOptions({ adapter: 'codex', callTimeoutMs: 500 }), /callTimeoutMs/);
  assert.equal(resolveExecutionOptions({ adapter: 'codex' }).callTimeoutMs, undefined, 'absent means sized');
});

test('the agent receives the sized limit for each call kind', async t => {
  const { state } = await fixture(t, { maxTokens: null });
  const seen = [];
  await runTask(state, {
    invokeAgent: async o => {
      seen.push({ purpose: o.purpose ?? 'review', effort: o.effort, timeoutMs: o.timeoutMs });
      return o.purpose === 'edit-proposal' ? proposal(o) : review(o);
    },
  });
  assert.equal(state.status, 'verified');
  const plan = seen.find(s => s.purpose === 'edit-proposal'),
    deep = seen.find(s => s.purpose !== 'edit-proposal' && s.effort === 'high');
  assert.ok(plan && plan.timeoutMs >= 2 * state.options.timeoutMs, 'repair-plan limit ' + plan?.timeoutMs);
  assert.ok(deep && deep.timeoutMs > state.options.timeoutMs, 'deep review limit ' + deep?.timeoutMs);
  assert.ok(
    state.callLedger.every(c => Number.isSafeInteger(c.timeoutMs)),
    'every recorded call names its limit',
  );
});

test("codex session usage is recovered only from that session's own log inside the sessions folder", async t => {
  const { recoverCodexSessionUsage } = await import('../scripts/chalko/codex-session-usage.mjs');
  const dir = await sessionsDir(t),
    now = Date.now();
  await rollout(dir, sid);
  await rollout(dir, '0199a7c2-1234-7abc-8def-0000000000ff', { totals: [[999999, 0, 999999]] });
  const recovered = await recoverCodexSessionUsage({
    sessionId: sid,
    sessionsDir: dir,
    startedAt: now - 60000,
    finishedAt: now,
  });
  assert.equal(recovered.status, 'recovered');
  assert.deepEqual(
    {
      input: recovered.usage.inputTokens,
      cached: recovered.usage.cachedInputTokens,
      output: recovered.usage.outputTokens,
      total: recovered.usage.totalBudgetTokens,
    },
    { input: 20000, cached: 8000, output: 3000, total: 23000 },
    'the final cumulative token_count of that session',
  );
  assert.equal(recovered.usage.source, 'provider_reported_recovered');
  assert.equal(
    recovered.contextWindow,
    272000,
    'model_context_window from the final token_count bounds one unlogged request',
  );
  // A request cannot be bounded without the window; a torn line means the log may have lost lines at the kill.
  const noWindow = await sessionsDir(t),
    windowless = '0199a7c2-1234-7abc-8def-000000001111';
  await rollout(noWindow, windowless, { window: null });
  const unbounded = await recoverCodexSessionUsage({
    sessionId: windowless,
    sessionsDir: noWindow,
    startedAt: now,
    finishedAt: now,
  });
  assert.deepEqual(
    [unbounded.status, unbounded.contextWindow],
    ['recovered', null],
    'without a window the usage is reported, unbounded',
  );
  await rollout(noWindow, '0199a7c2-1234-7abc-8def-000000002222', { window: -1 });
  assert.equal(
    (
      await recoverCodexSessionUsage({
        sessionId: '0199a7c2-1234-7abc-8def-000000002222',
        sessionsDir: noWindow,
        startedAt: now,
        finishedAt: now,
      })
    ).contextWindow,
    null,
    'an invalid window is no bound',
  );
  const torn = await sessionsDir(t),
    tornId = '0199a7c2-1234-7abc-8def-000000003333';
  await rollout(torn, tornId, {
    tail: '{"timestamp":"2026-11-23T15:50:04.000Z","type":"event_msg","payload":{"type":"token_co',
  });
  assert.equal(
    (await recoverCodexSessionUsage({ sessionId: tornId, sessionsDir: torn, startedAt: now, finishedAt: now })).reason,
    'log_line_unparseable',
    'a torn last line is a detected gap',
  );
  assert.equal(
    (
      await recoverCodexSessionUsage({
        sessionId: '0199a7c2-1234-7abc-8def-00000000aaaa',
        sessionsDir: dir,
        startedAt: now - 60000,
        finishedAt: now,
      })
    ).status,
    'unavailable',
    'no file for the session',
  );
  assert.equal(
    (await recoverCodexSessionUsage({ sessionId: '../' + sid, sessionsDir: dir, startedAt: now, finishedAt: now }))
      .status,
    'unavailable',
    'only a plain session id is accepted',
  );
  const other = await sessionsDir(t),
    mismatch = '0199a7c2-1234-7abc-8def-00000000bbbb';
  await rollout(other, mismatch, { metaId: sid });
  assert.equal(
    (await recoverCodexSessionUsage({ sessionId: mismatch, sessionsDir: other, startedAt: now, finishedAt: now }))
      .reason,
    'session_meta_mismatch',
  );
  const none = await sessionsDir(t),
    noCount = '0199a7c2-1234-7abc-8def-00000000cccc';
  await rollout(none, noCount, { totals: [] });
  assert.equal(
    (await recoverCodexSessionUsage({ sessionId: noCount, sessionsDir: none, startedAt: now, finishedAt: now })).reason,
    'no_token_count',
  );
  const bad = await sessionsDir(t),
    decreasing = '0199a7c2-1234-7abc-8def-00000000dddd';
  await rollout(bad, decreasing, {
    totals: [
      [20000, 8000, 3000],
      [10000, 0, 100],
    ],
  });
  assert.equal(
    (await recoverCodexSessionUsage({ sessionId: decreasing, sessionsDir: bad, startedAt: now, finishedAt: now }))
      .reason,
    'counters_decreased',
  );
  const big = await sessionsDir(t),
    large = '0199a7c2-1234-7abc-8def-00000000eeee';
  await rollout(big, large, { extra: ['x'.repeat(4096)] });
  assert.equal(
    (
      await recoverCodexSessionUsage({
        sessionId: large,
        sessionsDir: big,
        startedAt: now,
        finishedAt: now,
        maxBytes: 2048,
      })
    ).reason,
    'log_too_large',
  );
  // A day folder linked to a folder outside the sessions folder is never read (a junction on Windows needs no privilege).
  const outside = await sessionsDir(t),
    escaped = '0199a7c2-1234-7abc-8def-00000000ffff',
    target = await rollout(outside, escaped),
    linkRoot = await sessionsDir(t);
  const day = new Date(),
    month = join(linkRoot, String(day.getFullYear()), pad(day.getMonth() + 1));
  await mkdir(month, { recursive: true });
  await symlink(dirname(target), join(month, pad(day.getDate())), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(
    (await recoverCodexSessionUsage({ sessionId: escaped, sessionsDir: linkRoot, startedAt: now, finishedAt: now }))
      .reason,
    'outside_sessions_dir',
  );
});

test('a repair-plan timeout with a recoverable Codex session log records the usage and finishes the repair', async t => {
  const { state } = await fixture(t),
    dir = await sessionsDir(t);
  await rollout(dir, sid);
  const plans = [];
  await runTask(state, {
    codexSessionsDir: dir,
    invokeAgent: async o => {
      if (o.purpose !== 'edit-proposal') return review(o);
      plans.push({ timeoutMs: o.timeoutMs, sessionId: o.sessionId });
      return plans.length === 1 ? timedOutPlan(o) : proposal(o);
    },
  });
  assert.equal(plans.length, 2, 'the timed-out plan is retried once in the same run');
  assert.ok(plans[1].timeoutMs >= 2 * plans[0].timeoutMs, 'the retry gets at least twice the limit that expired');
  assert.equal(plans[1].sessionId, undefined, 'the retry starts a fresh session instead of replaying the stopped one');
  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal(state.usage.unknownCalls, 0, 'recovered usage is known usage');
  assert.equal(state.usage.recoveredCalls, 1);
  const timedOut = state.callLedger.find(c => c.stage === 'repair-plan' && c.status === 'blocked');
  assert.equal(timedOut.usageSource, 'provider_reported_recovered');
  assert.equal(timedOut.tokenBreakdown.totalBudgetTokens, 23000);
  assert.equal(
    state.usage.recoveredAllowanceTokens,
    2 * 272000,
    'a possible unlogged in-flight request is charged at twice the context window (input bound + output bound)',
  );
  assert.equal(timedOut.allowanceTokens, 2 * 272000);
  assert.ok(state.events.some(e => e.type === 'provider-usage-recovered' && e.detail.sessionId === sid));
  assert.ok(state.events.some(e => e.type === 'provider-timeout-retry'));
});

test('under a token cap a recovered log without a context-window bound leaves the usage unknown and stops fail-closed', async t => {
  const { state } = await fixture(t),
    dir = await sessionsDir(t);
  await rollout(dir, sid, { window: null });
  let plans = 0;
  await runTask(state, {
    codexSessionsDir: dir,
    invokeAgent: async o => {
      if (o.purpose !== 'edit-proposal') return review(o);
      plans++;
      return plans === 1 ? timedOutPlan(o) : proposal(o);
    },
  });
  assert.equal(plans, 1, 'no retry on usage that cannot be bounded');
  assert.equal(state.status, 'blocked');
  assert.equal(state.usage.unknownCalls, 1);
  assert.equal(state.usage.recoveredCalls ?? 0, 0);
  assert.ok(state.events.some(e => e.type === 'provider-usage-unrecovered' && e.detail.reason === 'no_request_bound'));
});

test('without a token cap a log without a window is still recorded as recovered usage for reporting', async t => {
  const { state } = await fixture(t, { maxTokens: null }),
    dir = await sessionsDir(t);
  await rollout(dir, sid, { window: null });
  let plans = 0;
  await runTask(state, {
    codexSessionsDir: dir,
    invokeAgent: async o => {
      if (o.purpose !== 'edit-proposal') return review(o);
      plans++;
      return plans === 1 ? timedOutPlan(o) : proposal(o);
    },
  });
  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal(state.usage.unknownCalls, 0);
  assert.equal(state.usage.recoveredCalls, 1);
  assert.equal(
    state.usage.recoveredAllowanceTokens ?? 0,
    0,
    'no bound, no allowance; nothing is enforced without a cap',
  );
  assert.equal(
    state.callLedger.find(c => c.stage === 'repair-plan' && c.status === 'blocked').usageSource,
    'provider_reported_recovered',
  );
});

test('a repair-plan timeout without a session log still stops fail-closed and says what is open and what to run next', async t => {
  const { state } = await fixture(t),
    dir = await sessionsDir(t);
  let plans = 0;
  await runTask(state, {
    codexSessionsDir: dir,
    invokeAgent: async o => {
      if (o.purpose !== 'edit-proposal') return review(o);
      plans++;
      return timedOutPlan(o);
    },
  });
  assert.equal(plans, 1, 'unknown usage is never retried automatically');
  assert.equal(state.status, 'blocked');
  assert.equal(state.usage.unknownCalls, 1);
  assert.equal(state.usage.recoveredCalls ?? 0, 0);
  const report = await statusReport(state);
  assert.equal(report.stop.kind, 'timeout');
  const handoff = report.handoff;
  assert.ok(handoff, 'a stopped run with open work has a handoff');
  assert.ok(
    handoff.verified.some(v => /review scope/.test(v)),
    JSON.stringify(handoff.verified),
  );
  const findings = handoff.open.filter(o => o.kind === 'finding');
  assert.deepEqual(
    findings.map(o => o.location),
    ['app.js:1'],
    'the open source finding with its path:line',
  );
  assert.match(findings[0].title, /Wrong answer/);
  assert.equal(findings[0].severity, 'medium');
  assert.ok(
    handoff.open.some(o => o.kind === 'check' && o.id === 'check:test'),
    'the failing required check is open too',
  );
  assert.equal(handoff.openCount, handoff.open.length);
  assert.match(handoff.next.reason, /repair-plan/);
  assert.match(handoff.next.reason, /usage/i);
  assert.match(handoff.next.command, / fix /);
  assert.match(handoff.next.command, /--new/);
  // The cap is per task; the spend so far is stated and the new cap is the user's choice. Every saved flag is carried.
  assert.match(handoff.next.reason, /per task/);
  assert.match(handoff.next.reason, /\d+ tokens counted against the cap/);
  assert.match(handoff.next.reason, /1 call\(s\) with unknown usage/);
  assert.match(handoff.next.command, /--max-tokens <tokens>/);
  assert.doesNotMatch(handoff.next.command, /--max-tokens 700000/);
  for (const flag of [
    '--agent codex',
    '--timeout-seconds 180',
    '--repair-strategy auto',
    '--review-strategy independent',
    '--review-context tools',
    '--smoke-calls 0',
    '--max-minutes 45',
    '--trust-checks',
  ])
    assert.ok(handoff.next.command.includes(flag), flag + ' in ' + handoff.next.command);
  assert.doesNotMatch(handoff.next.command, /--call-timeout-seconds/, 'sizing is not replaced by one fixed limit');
});

test('the timeout handoff resumes with sizing, raises --max-minutes only when needed and says so, and keeps an explicit limit doubled', async () => {
  const { nextStep } = await import('../scripts/chalko/handoff.mjs');
  const report = {
    gate: { status: 'Blocked' },
    checks: [],
    stop: { kind: 'timeout', stage: 'repair-plan', jobs: ['repair-plan-1'], timeoutMs: 360000 },
  };
  const state = (options = {}, activeMs = 0) => ({
    root: '/fixture',
    mode: 'fix',
    status: 'blocked',
    activeMs,
    usage: { unknownCalls: 0 },
    options: { adapter: 'codex', maxMinutes: 45, timeoutMs: 180000, trustChecks: true, ...options },
  });
  const plain = nextStep(state(), report);
  assert.match(plain.command, / resume .*--trust-checks$/);
  assert.doesNotMatch(plain.command, /--call-timeout-seconds|--max-minutes/);
  assert.match(plain.reason, /twice/, 'the reason says the resumed call gets a longer limit by itself');
  const tight = nextStep(state({ maxMinutes: 20 }, 19 * 60000), report);
  const minutes = Number(tight.command.match(/--max-minutes (\d+)/)?.[1]);
  assert.ok(minutes > 20, 'raised above the saved 20 minutes: ' + tight.command);
  assert.match(tight.reason, new RegExp('raises your active-time budget from 20 to ' + minutes + ' minutes'));
  const roomy = nextStep(state({ maxMinutes: 240 }, 200 * 60000), report);
  assert.match(roomy.command, / resume /);
  assert.doesNotMatch(roomy.command, /--max-minutes/, 'never a flag that does not increase the budget');
  // Final review 3: at the 240-minute maximum with less time left than the next call's limit, a resume would stop on wall time.
  const spent = nextStep(state({ maxMinutes: 240 }, 239 * 60000), report);
  assert.match(spent.reason, /active-time budget .*is spent/i);
  assert.match(spent.reason, /240/);
  assert.doesNotMatch(spent.command, / resume /, 'no resume that will stop on wall time');
  assert.match(spent.command, / fix .*--new/);
  assert.match(
    nextStep(state({ callTimeoutMs: 300000 }), { ...report, stop: { ...report.stop, timeoutMs: 300000 } }).command,
    /--call-timeout-seconds 600/,
    'an explicit fixed limit is doubled explicitly',
  );
  for (const adapter of ['api', 'opencode', 'antigravity']) {
    const unsized = nextStep(state({ adapter }), {
      ...report,
      stop: {
        kind: 'timeout',
        stage: 'source-review',
        adapter,
        jobs: ['source-0'],
        timeoutMs: 180000,
        timeoutBasis: 'base',
      },
    });
    assert.match(unsized.command, /--timeout-seconds 360/, adapter + ' suggests larger flat --timeout-seconds');
    assert.match(unsized.reason, /no automatic sizing/i, adapter + ' does not claim automatic doubling');
  }
  const atCeiling = nextStep(state({ adapter: 'claude' }), {
    ...report,
    stop: {
      kind: 'timeout',
      stage: 'repair-plan',
      adapter: 'claude',
      jobs: ['repair-plan-1'],
      timeoutMs: 1080000,
      timeoutBasis: 'sized',
    },
  });
  assert.match(atCeiling.command, /--timeout-seconds 360/, 'sized ceiling prompts a larger base');
  assert.match(atCeiling.reason, /1080 s/, 'reports the 6x sized ceiling');
  const maxCeiling = nextStep(state({ adapter: 'claude', timeoutMs: 3600000 }), {
    ...report,
    stop: {
      kind: 'timeout',
      stage: 'repair-plan',
      adapter: 'claude',
      jobs: ['repair-plan-1'],
      timeoutMs: 3600000,
      timeoutBasis: 'sized',
    },
  });
  assert.doesNotMatch(maxCeiling.command, /--timeout-seconds/, 'already at 3600 s ceiling');
});

test('the unknown-usage handoff counts the in-flight window charge in the spend that counts against the cap', async () => {
  const { nextStep } = await import('../scripts/chalko/handoff.mjs');
  const report = {
    gate: { status: 'Blocked' },
    checks: [],
    stop: { kind: 'timeout', stage: 'repair-plan', jobs: ['repair-plan-1'], timeoutMs: 360000 },
  };
  const step = nextStep(
    {
      root: '/fixture',
      mode: 'fix',
      status: 'blocked',
      activeMs: 0,
      usage: { unknownCalls: 1, totalBudgetTokens: 1000, recoveredAllowanceTokens: 544000 },
      options: { adapter: 'codex', maxMinutes: 45, timeoutMs: 180000, maxTokens: 700000 },
    },
    report,
  );
  assert.match(step.reason, /545000 tokens counted against the cap/);
  assert.match(step.reason, /1000 provider-reported/);
  assert.match(step.reason, /544000 charged for unlogged in-flight requests/);
});

test('the handoff lists findings resolved but not verified on the current revision as open', async () => {
  const { stopHandoff } = await import('../scripts/chalko/handoff.mjs');
  const report = {
    gate: { status: 'Needs review' },
    status: 'needs_review',
    checks: [],
    reviewedScopes: 1,
    totalScopes: 1,
    metrics: { verifiedResolvedFindings: 1 },
    accepted: [],
    findings: [
      { id: 'a', status: 'resolved', path: 'a.js', line: 1, title: 'Verified fix' },
      { id: 'b', status: 'resolved', path: 'b.js', line: 3, title: 'Unverified fix', severity: 'high' },
    ],
  };
  const handoff = stopHandoff(
    {
      root: '/fixture',
      mode: 'fix',
      status: 'needs_review',
      usage: { unknownCalls: 0 },
      options: { maxMinutes: 20, timeoutMs: 180000 },
    },
    report,
    { verifiedFindingIds: ['a'] },
  );
  assert.deepEqual(
    handoff.open.map(o => [o.id, o.location, o.status]),
    [['b', 'b.js:3', 'pending_verification']],
  );
});

test('a timeout with known usage and no token cap says to resume, which doubles the expired limit', async t => {
  const { state } = await fixture(t, { maxTokens: null });
  let plans = 0;
  // The plan times out twice (the in-run retry too); its usage is reported both times.
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose !== 'edit-proposal') return review(o);
      plans++;
      return {
        status: 'blocked',
        providerInvoked: true,
        reason: 'timeout',
        usage: { inputTokens: 5, outputTokens: 1 },
        text: '',
      };
    },
  });
  assert.equal(plans, 2);
  assert.equal(state.status, 'blocked');
  const report = await statusReport(state);
  assert.equal(report.stop.kind, 'timeout');
  assert.match(report.handoff.next.command, / resume /);
  assert.doesNotMatch(
    report.handoff.next.command,
    /--call-timeout-seconds/,
    'a plain resume keeps sizing and the retry',
  );
  assert.match(report.handoff.next.command, /--trust-checks/);
  const lines = handoffLines(report.handoff).join('\n');
  assert.match(lines, /^Verified so far: /);
  assert.match(lines, /Open \(\d+\):/);
  assert.match(lines, /\[medium\] app\.js:1 Wrong answer/);
});

test('a source review that timed out with known usage is retried once in the same run with a longer limit', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-timeout-review-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const state = await createTask(root, 'audit', { adapter: 'codex', concurrency: 1, trustChecks: true });
  const check = async ({ command }) => ({
    command,
    status: 'passed',
    exitCode: 0,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    output: 'synthetic passing check',
  });
  let first = true;
  await runTask(state, {
    executeCheck: check,
    invokeAgent: async o => {
      if (first) {
        first = false;
        return {
          status: 'blocked',
          providerInvoked: true,
          reason: 'timeout',
          usage: { inputTokens: 4, outputTokens: 1 },
          text: '',
        };
      }
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        providerInvoked: true,
        usage: { inputTokens: 10, outputTokens: 5 },
        exitCode: 0,
        text: JSON.stringify({
          findings: [],
          reviewedFiles: files,
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'Fixture',
        }),
      };
    },
  });
  assert.equal(state.status, 'verified', state.stopReason);
  const retry = state.events.find(e => e.type === 'provider-timeout-retry');
  assert.ok(retry, 'the retry is recorded');
  const calls = state.callLedger.filter(c => c.job === retry.detail.job);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].timeoutMs >= 2 * calls[0].timeoutMs, 'limits ' + calls.map(c => c.timeoutMs));
  assert.equal((await statusReport(state)).handoff, null, 'a verified task has no handoff');
});
