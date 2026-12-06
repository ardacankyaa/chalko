import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  runTask,
  loadTask,
  saveTask,
  statusReport,
  inspectSavedProcessLogs,
} from '../scripts/chalko/harness.mjs';
import { hash, verificationGate } from '../scripts/chalko/evidence.mjs';
import { actionableItems, decideGate, gateFailure, logDetail, runGate } from '../scripts/chalko/gate.mjs';
import { stopHandoff } from '../scripts/chalko/handoff.mjs';
import { formatStatusLine } from '../scripts/chalko/status-line.mjs';
import { loadEvidenceKey, sealTaskEvidence } from '../scripts/chalko/evidence-seal.mjs';
import { interruptionUnresolved } from '../scripts/chalko/process-recovery.mjs';
import { visionInputReceipts } from '../scripts/chalko/vision-input.mjs';
import { VISUAL_DIMENSIONS } from '../scripts/chalko/visual-review.mjs';

const fixture = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-flaky-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  return root;
};

const passCheck = async ({ command }) => {
  const now = new Date().toISOString();
  return { command, status: 'passed', exitCode: 0, startedAt: now, finishedAt: now, output: 'ok' };
};

const failCheck =
  (exitCode = 1, output = 'AssertionError: transient failure', extra = {}) =>
  async ({ command }) => {
    const now = new Date().toISOString();
    return { command, status: 'failed', exitCode, startedAt: now, finishedAt: now, output, ...extra };
  };

const cleanReview = async options => {
  const paths = JSON.parse(options.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'Clean fixture review' }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
};

test('1. fail->pass rerun marks check flaky with 2 sealed logs, blocks Verified, dispatches 0 repairs, and gate allows not_actionable', async t => {
  const root = await fixture(t);
  const s = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 2,
    maxAgentCalls: 20,
  });
  let checkCalls = 0,
    repairCalls = 0;
  await runTask(s, {
    executeCheck: async o => {
      checkCalls++;
      return checkCalls === 1 ? failCheck(1, 'transient flake on attempt 1')(o) : passCheck(o);
    },
    invokeAgent: async o => {
      if (!o.readOnly || o.purpose === 'edit-proposal' || o.purpose === 'visual-diagnosis') {
        repairCalls++;
        return assert.fail('Flaky check must not dispatch repair');
      }
      return cleanReview(o);
    },
  });

  assert.equal(checkCalls, 2, 'failing required check must rerun once');
  assert.equal(repairCalls, 0, 'flaky check must dispatch 0 repair calls in fix mode');
  assert.equal(s.repairs.length, 0);
  assert.equal(s.iterations, 0);
  assert.equal(s.status, 'needs_review');
  assert.equal(
    s.findings.find(f => f.id === 'check:test'),
    undefined,
    'flaky check must not open check:<id> failure finding',
  );

  const ev = s.evidence.filter(e => e.checkId === 'test').at(-1);
  assert.equal(ev.status, 'flaky');
  assert.equal(ev.flaky, true);
  assert.equal(ev.attempts, 2);
  assert.equal(ev.exitCode, 0);
  assert.equal(ev.initialExitCode, 1);
  assert.ok(ev.initialLog?.startsWith('.chalko/logs/'));
  assert.ok(ev.log?.startsWith('.chalko/logs/'));
  assert.notEqual(ev.initialLog, ev.log);
  assert.equal(hash(await readFile(join(root, ev.initialLog), 'utf8')), ev.initialLogHash);
  assert.equal(hash(await readFile(join(root, ev.log), 'utf8')), ev.logHash);
  assert.equal(ev.revision, s.revision);
  assert.equal(ev.endRevision, s.revision);

  const finishEvent = s.events.filter(e => e.type === 'check-finished').at(-1);
  assert.deepEqual(finishEvent?.detail, { id: 'test', exitCode: 0, attempts: 2, flaky: true, initialExitCode: 1 });

  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Needs review');
  assert.ok(
    report.gate.reasons.includes('Check flaky: test (failed then passed on rerun; stable pass required)'),
    JSON.stringify(report.gate.reasons),
  );
  assert.equal(report.checks[0].current, true);
  assert.equal(report.checks[0].evidence.status, 'flaky');

  // Handoff & status-line must not count flaky as passed
  assert.ok(report.handoff.verified.includes('0/1 required check(s) passed on the current revision'));
  const flakyOpen = report.handoff.open.find(o => o.id === 'check:test');
  assert.deepEqual(flakyOpen, {
    kind: 'check',
    id: 'check:test',
    severity: null,
    title: 'Required check test was flaky (failed then passed on rerun; requires a stable pass)',
    location: 'check test',
    status: 'flaky',
  });
  const line = formatStatusLine(report);
  assert.match(line, /CHALKO Needs review/);
  assert.match(line, /checks 0\/1/);
  assert.match(line, /1 open/);

  // Stop gate: not actionable, not verified, not session_verified, not low_only; allows as not_actionable with flaky:['test'] and NO failed (not a gate infrastructure error)
  assert.deepEqual(actionableItems(report), []);
  const gateState = { rounds: 0, lastRevision: null, sentImprovements: [] };
  const policy = { maxRounds: 3, requireTests: false };
  assert.equal(
    gateFailure(report),
    null,
    'flaky-only stopReason (containing "; " inside parens) must not be classified as gateFailure',
  );
  const verdict = decideGate({ report, state: s, gate: gateState, policy });
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.kind, 'not_actionable');
  assert.equal(verdict.failed, undefined, 'flaky check must not set verdict.failed');
  assert.deepEqual(verdict.flaky, ['test']);
  const detail = logDetail(verdict, report);
  assert.equal(detail.failed, undefined, 'flaky check must not log failed:true');
  assert.deepEqual(detail.flaky, ['test']);

  // Synthetic fixture omitting checks still parses flaky check IDs from gate.reasons without setting verdict.failed
  const noChecksReport = { ...report, checks: undefined, stopReason: null };
  const verdictNoChecks = decideGate({ report: noChecksReport, state: s, gate: gateState, policy });
  assert.equal(verdictNoChecks.kind, 'not_actionable');
  assert.equal(verdictNoChecks.failed, undefined);
  assert.deepEqual(verdictNoChecks.flaky, ['test']);

  // Even with pre-existing or low-severity deferred findings (and harness-joined stopReason), gate must not return session_verified, low_only, or verdict.failed
  const lowReasons = [...report.gate.reasons, 'Review reported findings: source-0', 'Unresolved findings'];
  const withLow = {
    ...report,
    gate: { ...report.gate, reasons: lowReasons },
    stopReason: lowReasons.join('; '),
    findings: [{ id: 'low-1', status: 'open', severity: 'low', path: 'app.js', line: 1, title: 'Minor style' }],
  };
  assert.equal(gateFailure(withLow), null);
  const verdictLow = decideGate({ report: withLow, state: s, gate: gateState, policy, changed: new Set(['other.js']) });
  assert.equal(verdictLow.decision, 'allow');
  assert.equal(verdictLow.kind, 'not_actionable');
  assert.equal(verdictLow.failed, undefined);
  assert.deepEqual(verdictLow.flaky, ['test']);
  assert.equal(verdictLow.deferred, 1);

  // Genuine Blocked / non-flaky failure coexisting with a flaky check must preserve BOTH verdict.failed AND verdict.flaky
  const flakyAndBudget = { ...report, stopReason: report.gate.reasons[0] + '; Wall time budget reached' };
  assert.equal(gateFailure(flakyAndBudget), 'Wall time budget reached');
  const verdictFlakyBudget = decideGate({ report: flakyAndBudget, state: s, gate: gateState, policy });
  assert.equal(verdictFlakyBudget.kind, 'not_actionable');
  assert.equal(verdictFlakyBudget.failed, 'Wall time budget reached');
  assert.deepEqual(verdictFlakyBudget.flaky, ['test']);
  const flakyAndBlocked = {
    ...report,
    gate: { ...report.gate, status: 'Blocked', reasons: [...report.gate.reasons, 'Area unreviewed: source-0'] },
    stopReason: 'Agent process failure: reviewer could not start',
  };
  const verdictFlakyBlocked = decideGate({
    report: flakyAndBlocked,
    state: { ...s, status: 'blocked' },
    gate: gateState,
    policy,
  });
  assert.equal(verdictFlakyBlocked.kind, 'not_actionable');
  assert.match(verdictFlakyBlocked.failed ?? '', /Agent process failure/);
  assert.deepEqual(verdictFlakyBlocked.flaky, ['test']);
  const blockedDetail = logDetail(verdictFlakyBlocked, flakyAndBlocked);
  assert.equal(blockedDetail.failed, true);
  assert.deepEqual(blockedDetail.flaky, ['test']);

  // End-to-end runGate: allowMessage, reportMarkdown (.chalko/gate-report.md), and logDetail must distinguish flaky from gate fail-open errors
  const gateRoot = await fixture(t);
  const gateRun = await runGate({
    harness: 'claude',
    input: { hook_event_name: 'Stop', cwd: gateRoot, session_id: 'flaky-s1', stop_hook_active: false },
    root: gateRoot,
    options: { requireTests: false },
    deps: {
      runTask: async st => {
        st.status = 'needs_review';
        st.stopReason = report.stopReason;
        return st;
      },
      statusReport: async () => report,
      sessionHead: async () => null,
      sessionChanges: async () => new Set(),
    },
  });
  assert.equal(gateRun.decision, 'allow');
  assert.equal(gateRun.kind, 'not_actionable');
  assert.equal(gateRun.failed, undefined, 'runGate must not mark flaky-only stop as failed:true');
  assert.deepEqual(gateRun.flaky, ['test']);
  assert.match(
    gateRun.output.systemMessage,
    /stop allowed, not Verified \(Needs review\)\. Required check\(s\) test were flaky/,
  );
  assert.doesNotMatch(gateRun.output.systemMessage, /its own run did not complete|fails open/i);
  const gateMd = await readFile(join(gateRoot, '.chalko/gate-report.md'), 'utf8');
  assert.match(gateMd, /\*\*Stop allowed, not Verified\.\*\* Required check\(s\) test were flaky/);
  assert.match(gateMd, /investigate the nondeterminism and obtain a stable attempt-1 pass/);
  assert.doesNotMatch(
    gateMd,
    /The gate could not verify this work|Its own run did not complete|The gate failed to verify|Fix the cause/,
  );

  // End-to-end runGate when BOTH genuine failure and flaky check coexist preserves fail-open copy AND flaky metadata
  const gateBlockedRoot = await fixture(t);
  const gateBlockedRun = await runGate({
    harness: 'claude',
    input: { hook_event_name: 'Stop', cwd: gateBlockedRoot, session_id: 'flaky-s2', stop_hook_active: false },
    root: gateBlockedRoot,
    options: { requireTests: false },
    deps: {
      runTask: async st => {
        st.status = 'blocked';
        st.stopReason = flakyAndBlocked.stopReason;
        return st;
      },
      statusReport: async () => flakyAndBlocked,
      sessionHead: async () => null,
      sessionChanges: async () => new Set(),
    },
  });
  assert.equal(gateBlockedRun.kind, 'not_actionable');
  assert.equal(gateBlockedRun.failed, true);
  assert.deepEqual(gateBlockedRun.flaky, ['test']);
  assert.match(
    gateBlockedRun.output.systemMessage,
    /could not verify this work: its own run did not complete \(Blocked\).*Flaky required check\(s\) also recorded: test/,
  );
  const blockedMd = await readFile(join(gateBlockedRoot, '.chalko/gate-report.md'), 'utf8');
  assert.match(blockedMd, /\*\*The gate could not verify this work\.\*\*/);
  assert.match(blockedMd, /Required check\(s\) test were flaky/);
});

test('2. fail->fail rerun records real failure with attempts=2, both logs, check:<id> finding, and actionable gate/repair', async t => {
  const root = await fixture(t);
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  let checkCalls = 0;
  await runTask(s, {
    executeCheck: async o => {
      checkCalls++;
      return checkCalls === 1 ? failCheck(1, 'attempt 1 failure')(o) : failCheck(2, 'attempt 2 failure')(o);
    },
    invokeAgent: cleanReview,
  });

  assert.equal(checkCalls, 2);
  assert.equal(s.status, 'needs_review');
  const ev = s.evidence.filter(e => e.checkId === 'test').at(-1);
  assert.equal(ev.status, 'failed');
  assert.equal(ev.flaky, false);
  assert.equal(ev.attempts, 2);
  assert.equal(ev.exitCode, 2);
  assert.equal(ev.initialExitCode, 1);
  assert.ok(ev.initialLog?.startsWith('.chalko/logs/'));
  assert.ok(ev.log?.startsWith('.chalko/logs/'));
  assert.notEqual(ev.initialLog, ev.log);
  assert.equal(hash(await readFile(join(root, ev.initialLog), 'utf8')), ev.initialLogHash);
  assert.equal(hash(await readFile(join(root, ev.log), 'utf8')), ev.logHash);

  const finishEvent = s.events.filter(e => e.type === 'check-finished').at(-1);
  assert.deepEqual(finishEvent?.detail, { id: 'test', exitCode: 2, attempts: 2, flaky: false });

  const finding = s.findings.find(f => f.id === 'check:test');
  assert.ok(finding, 'fail->fail must open check:<id> finding');
  assert.equal(finding.status, 'open');
  assert.deepEqual(finding.evidence, [ev.log, ev.initialLog]);

  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Needs review');
  assert.ok(report.gate.reasons.includes('Check failed: test (exit 2)'));
  const items = actionableItems(report);
  assert.equal(items.length, 1);
  assert.equal(items[0].type, 'check');
  assert.equal(items[0].id, 'test');
  const verdict = decideGate({
    report,
    state: s,
    gate: { rounds: 0, lastRevision: null, sentImprovements: [] },
    policy: { maxRounds: 3, requireTests: false },
  });
  assert.equal(verdict.decision, 'continue');
  assert.equal(verdict.kind, 'findings');
  assert.equal(verdict.items[0].id, 'test');

  // In fix mode, fail->fail dispatches repair
  const rootFix = await fixture(t);
  const sFix = await createTask(rootFix, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
    maxAgentCalls: 20,
    repairStrategy: 'native',
  });
  let repairCalls = 0;
  await runTask(sFix, {
    executeCheck: failCheck(1, 'real persistent failure'),
    invokeAgent: async o => {
      if (!o.readOnly) {
        repairCalls++;
        return { status: 'completed', text: 'no-op', usage: { inputTokens: 5, outputTokens: 5 }, exitCode: 0 };
      }
      return cleanReview(o);
    },
  });
  assert.equal(repairCalls, 1, 'real fail->fail check must still dispatch repair in fix mode');
});

test('3. resume after flaky does not reuse flaky evidence; fresh attempt-1 pass resolves prior finding and reaches Verified', async t => {
  const root = await fixture(t);
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  let phase = 'fail-pass',
    checkCalls = 0;
  const deps = {
    executeCheck: async o => {
      checkCalls++;
      if (phase === 'fail-pass') return checkCalls === 1 ? failCheck(1, 'flake')(o) : passCheck(o);
      return passCheck(o);
    },
    invokeAgent: cleanReview,
  };
  await runTask(s, deps);
  assert.equal(checkCalls, 2);
  assert.equal(s.status, 'needs_review');
  assert.equal(s.evidence.at(-1).status, 'flaky');

  // Seed an unresolved prior check:test finding to confirm fresh pass resolves it too
  s.findings.push({
    id: 'check:test',
    title: 'Validation failed: test',
    severity: 'high',
    path: 'package.json',
    line: 1,
    expected: 'Command exits successfully',
    actual: 'Nonzero exit: 1',
    reproduction: ['npm test'],
    evidence: ['.chalko/logs/old.json'],
    status: 'open',
    jobId: 'check:test',
    revision: s.revision,
  });
  await saveTask(s);

  phase = 'pass';
  const resumed = await loadTask(root);
  await runTask(resumed, deps);
  assert.equal(checkCalls, 3, 'flaky check must not be reused on resume; must run fresh once on attempt 1');
  assert.equal(resumed.evidence.at(-1).status, 'passed');
  assert.equal(resumed.evidence.at(-1).exitCode, 0);
  assert.equal(resumed.findings.find(f => f.id === 'check:test')?.status, 'resolved');
  assert.equal(resumed.status, 'verified');
  assert.equal((await statusReport(resumed)).gate.status, 'Verified');
});

test('4. earlier fail->fail check:<id> followed by fail->pass stays unresolved, dispatches 0 repairs, avoids visual misreport, and handoff avoids duplicates', async t => {
  const root = await fixture(t);
  const s = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 2,
    maxAgentCalls: 20,
    repairStrategy: 'native',
  });
  let runIndex = 0,
    checkCalls = 0,
    repairDispatches = 0;
  await runTask(s, {
    executeCheck: async o => {
      checkCalls++;
      return failCheck(1, 'persistent failure')(o);
    },
    invokeAgent: async o => {
      if (!o.readOnly)
        return {
          status: 'quota',
          providerInvoked: false,
          reason: 'rate_limit',
          retryAt: new Date(Date.now() - 1000).toISOString(),
        };
      return cleanReview(o);
    },
  });
  assert.equal(checkCalls, 2);
  assert.equal(s.findings.find(f => f.id === 'check:test')?.status, 'open');
  assert.equal(s.status, 'waiting_limit');

  // Step 2: resume in fix mode; now check fails attempt 1 and passes attempt 2 (flaky)
  s.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(s);
  runIndex = 0;
  const resumed = await loadTask(root);
  await runTask(resumed, {
    executeCheck: async o => {
      runIndex++;
      return runIndex === 1 ? failCheck(1, 'now flaky')(o) : passCheck(o);
    },
    invokeAgent: async o => {
      if (!o.readOnly || o.purpose === 'edit-proposal' || o.purpose === 'visual-diagnosis') {
        repairDispatches++;
        return assert.fail('Must not dispatch repair for flaky check');
      }
      return cleanReview(o);
    },
  });
  assert.equal(runIndex, 2);
  assert.equal(repairDispatches, 0, 'must not dispatch phantom repair when prior check:<id> is now flaky');
  assert.equal(
    resumed.findings.find(f => f.id === 'check:test')?.status,
    'open',
    'flaky must not resolve earlier check:<id> finding',
  );
  assert.equal(resumed.status, 'needs_review');
  assert.doesNotMatch(
    resumed.stopReason ?? '',
    /Visual issues remain/i,
    'must not fall into visual-issues stop reason',
  );
  assert.match(resumed.stopReason ?? '', /flaky/i);

  const report = await statusReport(resumed);
  const checkEntries = report.handoff.open.filter(o => o.id === 'check:test');
  assert.equal(checkEntries.length, 1, 'handoff must not duplicate check:test when older finding exists');
  assert.equal(checkEntries[0].status, 'flaky');
  assert.match(checkEntries[0].title, /flaky/i);

  // Step 3: resume again with clean attempt-1 pass -> resolves check:test and reaches Verified
  const finalRun = await loadTask(root);
  await runTask(finalRun, { executeCheck: passCheck, invokeAgent: cleanReview });
  assert.equal(finalRun.findings.find(f => f.id === 'check:test')?.status, 'resolved');
  assert.equal(finalRun.status, 'verified');
  assert.equal((await statusReport(finalRun)).gate.status, 'Verified');
});

test('5. tampered initialLog fails validLog and prevents Verified; unconfirmed termination in initialLog triggers recovery', async t => {
  const root = await fixture(t);
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  let calls = 0;
  await runTask(s, {
    executeCheck: async o => {
      calls++;
      return calls === 1 ? failCheck(1, 'initial fail')(o) : passCheck(o);
    },
    invokeAgent: cleanReview,
  });
  const ev = s.evidence.at(-1);
  assert.equal(ev.status, 'flaky');
  assert.equal((await statusReport(s)).checks[0].current, true);

  // Tamper attempt-1 log bytes on disk
  await writeFile(join(root, ev.initialLog), '{"tampered":true}');
  const tamperedReport = await statusReport(s);
  assert.equal(tamperedReport.checks[0].current, false, 'tampered initialLog must invalidate check record');
  assert.ok(
    tamperedReport.gate.reasons.some(r => r.includes('Execution evidence missing or altered: test')),
    JSON.stringify(tamperedReport.gate.reasons),
  );
  assert.notEqual(tamperedReport.gate.status, 'Verified');

  // Even if a sealed 'passed' record referenced a tampered initialLog, validLog must reject it and prevent Verified
  const root2 = await fixture(t);
  const s2 = await createTask(root2, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(s2, { executeCheck: passCheck, invokeAgent: cleanReview });
  assert.equal((await statusReport(s2)).gate.status, 'Verified');
  const initRel = '.chalko/logs/initial-test.json';
  const initBody = JSON.stringify({ status: 'failed', exitCode: 1, output: 'first' });
  await writeFile(join(root2, initRel), initBody);
  const key = await loadEvidenceKey(root2);
  const baseEv = s2.evidence.at(-1);
  const { seal, logSeal, evidenceTask, ...cleanEv } = baseEv;
  s2.evidence[s2.evidence.length - 1] = sealTaskEvidence(key, s2, {
    ...cleanEv,
    initialLog: initRel,
    initialLogHash: hash(initBody),
  });
  await saveTask(s2);
  assert.equal((await statusReport(await loadTask(root2))).gate.status, 'Verified', 'valid initialLog passes validLog');
  await writeFile(join(root2, initRel), '{"tampered":true}');
  const afterTamper = await statusReport(await loadTask(root2));
  assert.equal(afterTamper.gate.status, 'Needs review');
  assert.ok(afterTamper.gate.reasons.some(r => r.includes('Execution evidence missing or altered: test')));

  // Unconfirmed termination inside initialLog must be caught by savedLogProcessesValid
  const termBody = JSON.stringify({
    status: 'failed',
    exitCode: 1,
    termination: { pid: 99999, confirmed: false, reason: 'still alive' },
  });
  await writeFile(join(root2, initRel), termBody);
  s2.evidence[s2.evidence.length - 1] = sealTaskEvidence(key, s2, {
    ...cleanEv,
    initialLog: initRel,
    initialLogHash: hash(termBody),
  });
  await saveTask(s2);
  const loaded2 = await loadTask(root2);
  await inspectSavedProcessLogs(loaded2);
  assert.equal(
    interruptionUnresolved(loaded2.interruption),
    true,
    'unconfirmed termination in initialLog must raise recovery barrier',
  );
});

test('6. mutation or terminationReceipt on attempt 1 or 2 blocks cleanly; wall-time deadline before attempt 2 preserves attempt-1 failure', async t => {
  // 6a. Source mutation on attempt 1 blocks immediately without attempt 2
  {
    const root = await fixture(t);
    const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
    let calls = 0;
    await runTask(s, {
      executeCheck: async o => {
        calls++;
        await writeFile(join(root, 'app.js'), 'export const answer=99;\n');
        return failCheck(1, 'mutated')(o);
      },
      invokeAgent: cleanReview,
    });
    assert.equal(calls, 1, 'must not rerun after source mutation on attempt 1');
    assert.equal(s.status, 'blocked');
    assert.match(s.stopReason, /Validation changed source files: test/);
  }

  // 6b. Unconfirmed terminationReceipt on attempt 1 blocks immediately without attempt 2
  {
    const root = await fixture(t);
    const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
    let calls = 0;
    await runTask(s, {
      executeCheck: async o => {
        calls++;
        return failCheck(1, 'hung', { termination: { pid: 43210, confirmed: false, reason: 'still alive' } })(o);
      },
      invokeAgent: cleanReview,
    });
    assert.equal(calls, 1, 'must not rerun after unconfirmed termination on attempt 1');
    assert.equal(s.status, 'blocked');
    assert.equal(interruptionUnresolved(s.interruption), true);
  }

  // 6c. Source mutation on attempt 2 blocks cleanly and preserves attempt-1 evidence fields
  {
    const root = await fixture(t);
    const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
    let calls = 0;
    await runTask(s, {
      executeCheck: async o => {
        calls++;
        if (calls === 1) return failCheck(1, 'attempt 1 fail')(o);
        await writeFile(join(root, 'app.js'), 'export const answer=100;\n');
        return passCheck(o);
      },
      invokeAgent: cleanReview,
    });
    assert.equal(calls, 2);
    assert.equal(s.status, 'blocked');
    assert.match(s.stopReason, /Validation changed source files: test/);
    const ev = s.evidence.at(-1);
    assert.equal(ev.initialExitCode, 1);
    assert.ok(ev.initialLog?.startsWith('.chalko/logs/'));
    assert.ok(ev.initialLogHash);
  }

  // 6d. Unconfirmed terminationReceipt on attempt 2 blocks cleanly and preserves attempt-1 evidence fields
  {
    const root = await fixture(t);
    const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
    let calls = 0;
    await runTask(s, {
      executeCheck: async o => {
        calls++;
        if (calls === 1) return failCheck(1, 'attempt 1 fail')(o);
        return failCheck(1, 'attempt 2 hung', { termination: { pid: 43211, confirmed: false, reason: 'still alive' } })(
          o,
        );
      },
      invokeAgent: cleanReview,
    });
    assert.equal(calls, 2);
    assert.equal(s.status, 'blocked');
    assert.equal(interruptionUnresolved(s.interruption), true);
    const ev = s.evidence.at(-1);
    assert.equal(ev.initialExitCode, 1);
    assert.ok(ev.initialLog?.startsWith('.chalko/logs/'));
    assert.ok(ev.initialLogHash);
  }

  // 6e. Wall-time deadline reached before attempt 2 preserves attempt-1 failed evidence and stops cleanly
  {
    const root = await fixture(t);
    const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxMinutes: 1 });
    await saveTask(s);
    const loaded = await loadTask(root);
    let clock = 1_700_000_000_000,
      calls = 0;
    const now = () => clock;
    await runTask(loaded, {
      now,
      executeCheck: async o => {
        calls++;
        clock += 60_001;
        return failCheck(1, 'slow fail')(o);
      },
      invokeAgent: cleanReview,
    });
    assert.equal(calls, 1, 'must not launch attempt 2 after wall-time deadline');
    assert.equal(loaded.status, 'needs_review');
    assert.equal(loaded.stopReason, 'Wall time budget reached before required check rerun finished');
    const ev = loaded.evidence.at(-1);
    assert.equal(ev.status, 'failed');
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.initialLog, undefined);
    assert.ok(loaded.findings.find(f => f.id === 'check:test' && f.status === 'open'));
  }
});

test('7. legacy task.json without flaky/attempts/initialLog loads and evaluates compatibly', async t => {
  const root = await fixture(t);
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(s, { executeCheck: passCheck, invokeAgent: cleanReview });
  const ev = s.evidence.at(-1);
  assert.equal(Object.hasOwn(ev, 'flaky'), false);
  assert.equal(Object.hasOwn(ev, 'attempts'), false);
  assert.equal(Object.hasOwn(ev, 'initialLog'), false);
  assert.equal(Object.hasOwn(ev, 'initialLogHash'), false);

  const loaded = await loadTask(root);
  const report = await statusReport(loaded);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(report.checks[0].current, true);
  assert.equal(stopHandoff(loaded, report), null);
  assert.match(formatStatusLine(report), /CHALKO Verified \| checks 1\/1/);

  // Also test verificationGate directly on a legacy failed record without flaky/attempts/initialLog
  const legacyFailed = { ...loaded, evidence: [{ ...ev, status: 'failed', exitCode: 1 }], findings: [] };
  const gate = verificationGate(legacyFailed, loaded.revision);
  assert.equal(gate.status, 'Needs review');
  assert.ok(gate.reasons.includes('Check failed: test (exit 1)'));
});

test('8. runner-terminated or Command timeout check failures do not trigger automatic rerun', async t => {
  // 8a. Command timeout without termination receipt must not rerun
  {
    const root = await fixture(t);
    const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
    let calls = 0;
    await runTask(s, {
      executeCheck: async o => {
        calls++;
        return failCheck(null, 'timed out', { reason: 'Command timeout' })(o);
      },
      invokeAgent: cleanReview,
    });
    assert.equal(calls, 1, 'Command timeout must not trigger automatic rerun');
    const ev = s.evidence.at(-1);
    assert.equal(ev.status, 'failed');
    assert.equal(ev.reason, 'Command timeout');
    assert.equal(ev.initialLog, undefined);
    assert.ok(s.findings.find(f => f.id === 'check:test' && f.status === 'open'));
  }

  // 8b. Confirmed runner termination (e.g. Output budget exceeded) must not rerun
  {
    const root = await fixture(t);
    const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
    let calls = 0;
    await runTask(s, {
      executeCheck: async o => {
        calls++;
        return failCheck(null, 'output capped', {
          reason: 'Output budget exceeded',
          termination: { pid: 43212, confirmed: true, scope: 'process-tree', reason: 'output_budget' },
        })(o);
      },
      invokeAgent: cleanReview,
    });
    assert.equal(calls, 1, 'confirmed runner termination must not trigger automatic rerun');
    assert.equal(interruptionUnresolved(s.interruption), false);
    const ev = s.evidence.at(-1);
    assert.equal(ev.status, 'failed');
    assert.equal(ev.initialLog, undefined);
    assert.ok(s.findings.find(f => f.id === 'check:test' && f.status === 'open'));
  }
});

test('9. flaky runtime-ui capture check with visualReview runs visual review on attempt-2 packet and reports Check flaky', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-flaky-visual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const view="home";\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: { packet: '.chalko/captures/review.json', views: ['home'], criteria: 'Inspect home view.' },
    }),
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 10 });
  let checkCalls = 0,
    visualCalls = 0;
  await runTask(s, {
    executeCheck: async o => {
      checkCalls++;
      if (checkCalls === 1) return failCheck(1, 'transient capture failure')(o);
      const startedAt = new Date().toISOString();
      await mkdir(join(root, '.chalko/captures'), { recursive: true });
      await writeFile(join(root, '.chalko/captures/home.png'), png);
      const captureText = JSON.stringify({
        schema: 1,
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'home', path: '.chalko/captures/home.png', sha256: hash(png) }],
      });
      await writeFile(join(root, '.chalko/captures/review.json'), captureText);
      return {
        command: o.command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output: 'CHALKO_CAPTURE_SHA256 ' + hash(captureText),
      };
    },
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        visualCalls++;
        const receipts = visionInputReceipts(o.imageInputs);
        return {
          status: 'completed',
          exitCode: 0,
          usage: { inputTokens: 20, outputTokens: 10 },
          imageReceipts: receipts,
          imageCleanup: { complete: true },
          text: JSON.stringify({
            reviewedImages: ['home'],
            summary: 'Clean static view.',
            limits: ['Static image inspection only.'],
            findings: [],
            assessments: VISUAL_DIMENSIONS.map(dimension => ({
              imageId: 'home',
              dimension,
              status: 'pass',
              observation: 'Clear layout and legibility.',
            })),
            improvementReviews: [{ imageId: 'home', status: 'reviewed', observation: 'No operational friction seen.' }],
            opportunities: [],
          }),
        };
      }
      return cleanReview(o);
    },
  });

  assert.equal(checkCalls, 2, 'capture check should rerun once after attempt-1 failure');
  assert.equal(visualCalls, 1, 'visual review must run on attempt-2 valid capture packet');
  assert.equal(s.evidence.at(-1).status, 'flaky');
  assert.equal(s.visualReviews?.length, 1);
  assert.equal(s.status, 'needs_review');
  assert.match(s.stopReason ?? '', /Check flaky: runtime-ui/);
  assert.doesNotMatch(s.stopReason ?? '', /Visual capture unavailable/i);

  const report = await statusReport(s);
  assert.equal(report.visualReview.status, 'passed');
  assert.equal(report.gate.status, 'Needs review');
  assert.ok(
    report.gate.reasons.includes('Check flaky: runtime-ui (failed then passed on rerun; stable pass required)'),
    JSON.stringify(report.gate.reasons),
  );
  assert.ok(!report.gate.reasons.some(r => /Visual capture unavailable/i.test(r)), JSON.stringify(report.gate.reasons));
});
