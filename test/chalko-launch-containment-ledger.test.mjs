import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, unlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowsJobLauncher, inspectWindowsJobContainment } from '../scripts/chalko/windows-job.mjs';
import { supervisorStatus, startSupervisor } from '../scripts/chalko/supervisor.mjs';
import { createTask, readTaskSnapshot, runTask } from '../scripts/chalko/harness.mjs';
import { main as runCli } from '../scripts/chalko.mjs';
import { evaluateAdapterContract, EVIDENCE_LEVELS } from '../src/adapter-contract.mjs';
import {
  createImmutablePlan,
  verifyImmutablePlan,
  appendExperimentEvent,
  writeTerminalOutcomeOnce,
  reconcileExperimentLedger,
} from '../qa/bench/recording.mjs';
import { digest } from '../qa/bench/fixture.mjs';

const chalkoCli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
const pause = ms => new Promise(done => setTimeout(done, ms));

async function makeTempProject(t, prefix = 'chalko-containment-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'containment-fixture',
      private: true,
      scripts: { test: 'node -e "setTimeout(()=>process.exit(0), 1500)"' },
    }),
  );
  await writeFile(join(root, 'index.mjs'), 'export const value = 1;\n');
  t.after(async () => {
    await pause(150);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test('contract separates launcherAlive from detachedAfterLauncherExit without misreporting Wait-Process as detached proof', () => {
  const unpinned = evaluateAdapterContract({
    adapter: 'codex',
    clientMode: 'codex-exec',
    clientVersion: '0.169.0-alpha.11.1',
  });
  assert.equal(unpinned.executionLifetimes.launcherAlive.evidence, EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC);
  assert.equal(unpinned.executionLifetimes.detachedAfterLauncherExit.evidence, EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC);

  const pinned = evaluateAdapterContract({
    adapter: 'codex',
    clientMode: 'codex-exec',
    clientVersion: '0.169.0-alpha.11.1',
    model: 'gpt-6-astra',
    effort: 'medium',
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(pinned.executionLifetimes.launcherAlive.evidence, EVIDENCE_LEVELS.NATIVE_VERIFIED);
  assert.match(pinned.executionLifetimes.launcherAlive.note, /Node 24\.15\.0/);
  assert.match(pinned.executionLifetimes.launcherAlive.note, /Wait-Process/);
  assert.equal(pinned.executionLifetimes.detachedAfterLauncherExit.evidence, EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC);
  assert.match(pinned.executionLifetimes.detachedAfterLauncherExit.note, /NOT detached proof/);
});

test(
  'Windows kill-on-close Job Object terminates --background supervisor on launcher exit, preserves task checkpoint, diagnoses Job containment, and blocks unconfirmed new work',
  { skip: process.platform !== 'win32' },
  async t => {
    const root = await makeTempProject(t, 'chalko-job-repro-');
    const exe = await windowsJobLauncher();
    const preflight = await inspectWindowsJobContainment();
    assert.equal(typeof preflight.inspectable, 'boolean');

    const deadline = Date.now() + 25000;
    // Run `chalko fix ... --background` inside a short-lived KILL_ON_JOB_CLOSE Job Object.
    // Keep the Task pending/waiting slightly longer so the launcher returns cleanly and exits while supervisor is active.
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'containment-fixture',
        private: true,
        scripts: { test: 'node -e "setTimeout(()=>process.exit(0), 8000)"' },
      }),
    );
    const stdout = await new Promise((done, fail) => {
      execFile(
        exe,
        [
          String(deadline),
          String(process.pid),
          process.execPath,
          chalkoCli,
          'fix',
          root,
          '--checks-only',
          '--trust-checks',
          '--background',
          '--json',
        ],
        { cwd: root, windowsHide: true, timeout: 25000, maxBuffer: 1024 * 1024 },
        (error, out, err) => {
          if (out && out.trim().startsWith('{')) return done(out);
          if (error && out) return done(out);
          fail(error ?? Error(err || 'Job launcher failed'));
        },
      );
    });
    const launched = JSON.parse(stdout);
    const originalTaskId = launched.taskId;
    assert.ok(launched.background?.supervisor?.pid);

    // Allow Windows Job Object cleanup to propagate, then inspect state offline.
    await pause(300);
    const sup = await supervisorStatus(root);
    assert.equal(sup.phase, 'interrupted');
    assert.equal(sup.running, false);
    assert.equal(sup.pidAlive, false);
    assert.equal(sup.launcherContainment?.inJob, true);
    assert.equal(sup.launcherContainment?.killOnJobClose, true);
    assert.ok(
      Number.isSafeInteger(sup.launcherContainment?.limitFlags) && (sup.launcherContainment.limitFlags & 0x2000) !== 0,
    );
    assert.equal(sup.exitDiagnosis?.kind, 'host_job_close_likely');
    assert.equal(sup.exitDiagnosis?.inJob, true);
    assert.equal(sup.exitDiagnosis?.killOnJobClose, true);
    assert.match(sup.reason, /Windows Job Object \(KILL_ON_JOB_CLOSE/);

    // Checkpoint is preserved intact (no silent erase or false verified).
    const preservedTask = await readTaskSnapshot(root);
    assert.equal(preservedTask.id, originalTaskId);
    assert.notEqual(preservedTask.status, 'verified');
    assert.equal(preservedTask.calls, 0);

    // Unconfirmed process exit blocks subsequent dispatch / supervisor restart / `--new` task creation.
    const blockedRun = await runTask(preservedTask);
    assert.equal(blockedRun.status, 'blocked');
    assert.match(blockedRun.stopReason, /supervisor recovery blocked/i);
    await assert.rejects(
      () => startSupervisor(root),
      /supervisor recovery blocked|unresolved|without durable|unconfirmed/i,
    );
    const newCode = await runCli(['fix', root, '--new', '--checks-only', '--trust-checks']);
    assert.equal(newCode, 3);
    assert.equal((await readTaskSnapshot(root)).id, originalTaskId);
    const afterCli = await readTaskSnapshot(root);
    assert.equal(afterCli.status, 'blocked');
    assert.match(afterCli.stopReason, /supervisor recovery blocked/i);
  },
);

test('immutable plan, append-only ledger, budget preservation after interruption, and non-overwritable terminal outcome', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-immutable-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const basePlan = {
    schema: 1,
    id: 'test-immutable-plan',
    fixtureId: 'async-worker-v1',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 20, maxTokens: 300000, maxMinutes: 30 },
  };
  const { planHash } = await createImmutablePlan(dir, basePlan);

  // Exclusive creation blocks overwriting PLAN.json.
  await assert.rejects(() => createImmutablePlan(dir, basePlan), /already exists/i);

  // Attempt 1 -> run 1 -> 2 provider calls -> interruption -> attempt 2 (with recoveryConfirmed).
  const e1 = await appendExperimentEvent(dir, { kind: 'launch_attempt', planHash, detail: { tempDir: 'arm-1' } });
  assert.equal(e1.ledgerState.launchAttempts, 1);
  assert.equal(e1.ledgerState.providerCalls, 0);
  assert.equal(e1.ledgerState.productRuns, 0);

  const e2 = await appendExperimentEvent(dir, { kind: 'product_run_started', planHash });
  assert.equal(e2.ledgerState.productRuns, 1);

  const e3 = await appendExperimentEvent(dir, { kind: 'provider_call', planHash, callsDelta: 2, tokensDelta: 15000 });
  assert.equal(e3.ledgerState.providerCalls, 2);
  assert.equal(e3.ledgerState.budget.remainingCalls, 18);
  assert.equal(e3.ledgerState.budget.remainingTokens, 285000);

  const e4 = await appendExperimentEvent(dir, {
    kind: 'interruption',
    planHash,
    detail: { kind: 'host_job_close_likely' },
  });
  assert.equal(e4.ledgerState.interruptionCount, 1);
  assert.equal(e4.ledgerState.unresolvedInterruption, true);
  // Interruption never resets cumulative budget or counters.
  assert.equal(e4.ledgerState.budget.spentCalls, 2);
  assert.equal(e4.ledgerState.budget.spentTokens, 15000);
  assert.equal(e4.ledgerState.budget.remainingCalls, 18);
  assert.equal(e4.ledgerState.budget.remainingTokens, 285000);

  // Unresolved interruption blocks new launch until recoveryConfirmed is true.
  await assert.rejects(
    () => appendExperimentEvent(dir, { kind: 'launch_attempt', planHash }),
    /Unresolved process interruption/i,
  );

  // Second launch keeps cumulative budget intact (still 18 calls / 285,000 tokens remaining) and separates counters.
  const e5 = await appendExperimentEvent(dir, {
    kind: 'launch_attempt',
    planHash,
    recoveryConfirmed: true,
    detail: { tempDir: 'arm-2' },
  });
  assert.equal(e5.ledgerState.launchAttempts, 2);
  assert.equal(e5.ledgerState.providerCalls, 2);
  assert.equal(e5.ledgerState.productRuns, 1);
  assert.equal(e5.ledgerState.budget.remainingCalls, 18);
  assert.equal(e5.ledgerState.budget.remainingTokens, 285000);

  // Reject modified plan (tamper test).
  const rawPlan = JSON.parse(await readFile(join(dir, 'PLAN.json'), 'utf8'));
  const originalRaw = await readFile(join(dir, 'PLAN.json'), 'utf8');
  await writeFile(
    join(dir, 'PLAN.json'),
    JSON.stringify(
      { ...rawPlan, totalPlanBudget: { maxRuns: 1, maxAgentCalls: 99, maxTokens: 999999, maxMinutes: 90 } },
      null,
      2,
    ) + '\n',
  );
  await assert.rejects(() => verifyImmutablePlan(dir, planHash), /self-hash|modified/i);
  await assert.rejects(
    () => appendExperimentEvent(dir, { kind: 'provider_call', planHash, callsDelta: 1, tokensDelta: 100 }),
    /self-hash|modified/i,
  );

  // Restore valid immutable plan and write terminal outcome once.
  await writeFile(join(dir, 'PLAN.json'), originalRaw);
  const { outcome } = await writeTerminalOutcomeOnce(
    dir,
    { schema: 1, planId: 'test-immutable-plan', planHash, passed: true },
    { planHash },
  );
  assert.equal(outcome.ledgerCounters.launchAttempts, 2);
  assert.equal(outcome.ledgerCounters.providerCalls, 2);
  assert.equal(outcome.ledgerCounters.productRuns, 1);
  assert.equal(outcome.ledgerCounters.interruptionCount, 1);

  // Refuses overwriting terminal outcome or launching further calls after terminal outcome.
  await assert.rejects(
    () =>
      writeTerminalOutcomeOnce(
        dir,
        { schema: 1, planId: 'test-immutable-plan', planHash, passed: false },
        { planHash },
      ),
    /already exists|cannot be overwritten/i,
  );
  await assert.rejects(
    () => appendExperimentEvent(dir, { kind: 'launch_attempt', planHash }),
    /Terminal outcome already recorded/i,
  );
  await assert.rejects(
    () => appendExperimentEvent(dir, { kind: 'provider_call', planHash, callsDelta: 1, tokensDelta: 100 }),
    /Terminal outcome already recorded/i,
  );
  await assert.rejects(
    () => appendExperimentEvent(dir, { kind: 'interruption', planHash }),
    /Terminal outcome already recorded/i,
  );

  // Exhausted cumulative budget blocks launch cleanly (on a separate fresh ledger directory).
  const dir2 = await mkdtemp(join(tmpdir(), 'chalko-budget-exhaust-'));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const p2 = await createImmutablePlan(dir2, {
    schema: 1,
    id: 'exhaust-test',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 2, maxTokens: 1000, maxMinutes: 5 },
  });
  await appendExperimentEvent(dir2, { kind: 'launch_attempt', planHash: p2.planHash });
  await appendExperimentEvent(dir2, { kind: 'provider_call', planHash: p2.planHash, callsDelta: 2, tokensDelta: 1000 });
  await appendExperimentEvent(dir2, { kind: 'interruption', planHash: p2.planHash });
  await assert.rejects(
    () => appendExperimentEvent(dir2, { kind: 'launch_attempt', planHash: p2.planHash, recoveryConfirmed: true }),
    /Cumulative budget exhausted/i,
  );
});

test('PLAN.json budget authority blocks inflated ledger-state.json and ledger.jsonl limits and records durable block', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-budget-tamper-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const planInput = {
    schema: 1,
    id: 'budget-authority',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 2, maxTokens: 1000, maxMinutes: 5 },
  };
  const { planHash } = await createImmutablePlan(dir, planInput);
  await appendExperimentEvent(dir, { kind: 'launch_attempt', planHash });
  await appendExperimentEvent(dir, { kind: 'provider_call', planHash, callsDelta: 1, tokensDelta: 400 });

  // Case A: Inflate only ledger-state.json (cache tampering).
  const originalStateRaw = await readFile(join(dir, 'ledger-state.json'), 'utf8');
  const tamperedState = JSON.parse(originalStateRaw);
  tamperedState.budget = {
    maxAgentCalls: 100,
    maxTokens: 1000000,
    spentCalls: 0,
    spentTokens: 0,
    unknownCalls: 0,
    remainingCalls: 100,
    remainingTokens: 1000000,
  };
  await writeFile(join(dir, 'ledger-state.json'), JSON.stringify(tamperedState, null, 2) + '\n');
  await assert.rejects(() => appendExperimentEvent(dir, { kind: 'launch_attempt', planHash }), /cache mismatch/i);
  const recA = await reconcileExperimentLedger(dir, { planHash });
  assert.equal(recA.blocked, true);
  assert.equal(recA.reconciled, false);
  assert.equal(recA.alreadyBlocked, false);
  assert.match(recA.reason, /cache mismatch/i);
  const recARepeat = await reconcileExperimentLedger(dir, { planHash });
  assert.equal(recARepeat.blocked, true);
  assert.equal(recARepeat.alreadyBlocked, true);
  await assert.rejects(() => appendExperimentEvent(dir, { kind: 'launch_attempt', planHash }), /cache mismatch/i);

  // Case B: both the ledger.jsonl entry AND ledger-state.json carry 100 calls / 1,000,000 tokens vs PLAN 2 / 1000.
  const dirB = await mkdtemp(join(tmpdir(), 'chalko-budget-chain-tamper-'));
  t.after(() => rm(dirB, { recursive: true, force: true }));
  const { planHash: pHashB } = await createImmutablePlan(dirB, planInput);
  const badEntry = {
    schema: 1,
    seq: 1,
    at: new Date().toISOString(),
    kind: 'launch_attempt',
    planHash: pHashB,
    prevHash: null,
    launchAttempts: 1,
    providerCalls: 0,
    productRuns: 0,
    interruptionCount: 0,
    unresolvedInterruption: false,
    budget: {
      maxAgentCalls: 100,
      maxTokens: 1000000,
      spentCalls: 0,
      spentTokens: 0,
      unknownCalls: 0,
      remainingCalls: 100,
      remainingTokens: 1000000,
    },
    detail: {},
  };
  const badState = {
    schema: 1,
    planHash: pHashB,
    seq: 1,
    lastEventHash: digest(badEntry),
    launchAttempts: 1,
    providerCalls: 0,
    productRuns: 0,
    interruptionCount: 0,
    unresolvedInterruption: false,
    terminalOutcomeRecorded: false,
    terminalOutcomePath: null,
    budget: badEntry.budget,
  };
  await writeFile(join(dirB, 'ledger.jsonl'), JSON.stringify(badEntry) + '\n');
  await writeFile(join(dirB, 'ledger-state.json'), JSON.stringify(badState, null, 2) + '\n');
  await assert.rejects(
    () => appendExperimentEvent(dirB, { kind: 'launch_attempt', planHash: pHashB }),
    /mismatch with immutable PLAN\.json/i,
  );
  const recB = await reconcileExperimentLedger(dirB, { planHash: pHashB });
  assert.equal(recB.blocked, true);
  assert.match(recB.reason, /mismatch with immutable PLAN\.json/i);
});

test('terminal OUTCOME -> ledger -> state interruption reconciles idempotently when matching, and blocks corrupt or contradictory outcomes without deleting history', async t => {
  // Case 1: a simulated crash right after the OUTCOME.json write (matching derived counters, before product_run_terminal append).
  const dir1 = await mkdtemp(join(tmpdir(), 'chalko-terminal-window1-'));
  t.after(() => rm(dir1, { recursive: true, force: true }));
  const { planHash } = await createImmutablePlan(dir1, {
    schema: 1,
    id: 'term-w1',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 2, maxTokens: 1000, maxMinutes: 5 },
  });
  await appendExperimentEvent(dir1, { kind: 'launch_attempt', planHash });
  await appendExperimentEvent(dir1, { kind: 'product_run_started', planHash });
  await appendExperimentEvent(dir1, { kind: 'provider_call', planHash, callsDelta: 1, tokensDelta: 250 });
  const stateBefore = JSON.parse(await readFile(join(dir1, 'ledger-state.json'), 'utf8'));
  const logBefore = await readFile(join(dir1, 'ledger.jsonl'), 'utf8');

  // Simulate crash right after writeExclusiveJson(OUTCOME.json), before product_run_terminal append & state update.
  const coreOutcome = {
    schema: 1,
    planId: 'term-w1',
    planHash,
    passed: true,
    ledgerCounters: {
      launchAttempts: stateBefore.launchAttempts,
      providerCalls: stateBefore.providerCalls,
      productRuns: stateBefore.productRuns,
      interruptionCount: stateBefore.interruptionCount,
      budget: stateBefore.budget,
    },
  };
  const signedOutcome = { ...coreOutcome, outcomeHash: digest(coreOutcome) };
  const outcomeRaw = JSON.stringify(signedOutcome, null, 2) + '\n';
  await writeFile(join(dir1, 'OUTCOME.json'), outcomeRaw);

  // launch_attempt and writeTerminalOutcomeOnce MUST be blocked immediately even before reconciliation.
  await assert.rejects(
    () => appendExperimentEvent(dir1, { kind: 'launch_attempt', planHash }),
    /Terminal outcome already recorded/i,
  );
  await assert.rejects(
    () => writeTerminalOutcomeOnce(dir1, { schema: 1, planId: 'term-w1', planHash, passed: true }, { planHash }),
    /already recorded|cannot be overwritten/i,
  );

  // Safe reconciliation completes product_run_terminal and syncs ledger-state.json without altering OUTCOME.json or prior lines.
  const r1 = await reconcileExperimentLedger(dir1, { planHash });
  assert.equal(r1.blocked, false);
  assert.equal(r1.reconciled, true);
  assert.equal(r1.terminalOutcomeRecorded, true);
  assert.equal(await readFile(join(dir1, 'OUTCOME.json'), 'utf8'), outcomeRaw);
  const logAfter = await readFile(join(dir1, 'ledger.jsonl'), 'utf8');
  assert.ok(logAfter.startsWith(logBefore));
  assert.equal(logAfter.split('\n').filter(Boolean).length, 4);
  assert.equal(r1.ledgerState.budget.remainingCalls, 1);
  assert.equal(r1.ledgerState.budget.remainingTokens, 750);

  // Re-running reconciliation is idempotent and execution remains permanently closed.
  const r2 = await reconcileExperimentLedger(dir1, { planHash });
  assert.equal(r2.blocked, false);
  assert.equal(r2.reconciled, false);
  assert.equal(r2.alreadyConsistent, true);
  assert.equal(r2.terminalOutcomeRecorded, true);
  await assert.rejects(
    () => appendExperimentEvent(dir1, { kind: 'launch_attempt', planHash }),
    /Terminal outcome already recorded/i,
  );

  // Case 2: Crash between product_run_terminal append and ledger-state.json update (also tests normal interruption event tail lag preserving budget).
  const dir2 = await mkdtemp(join(tmpdir(), 'chalko-terminal-window2-'));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const p2 = await createImmutablePlan(dir2, {
    schema: 1,
    id: 'term-w2',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 4, maxTokens: 2000, maxMinutes: 5 },
  });
  await appendExperimentEvent(dir2, { kind: 'launch_attempt', planHash: p2.planHash });
  await appendExperimentEvent(dir2, { kind: 'provider_call', planHash: p2.planHash, callsDelta: 1, tokensDelta: 500 });
  const staleCacheRaw = await readFile(join(dir2, 'ledger-state.json'), 'utf8');
  await writeTerminalOutcomeOnce(
    dir2,
    { schema: 1, planId: 'term-w2', planHash: p2.planHash, passed: true },
    { planHash: p2.planHash },
  );
  const outcomeRaw2 = await readFile(join(dir2, 'OUTCOME.json'), 'utf8');
  // Rewind cache only to seq=2 to simulate crash after ledger append before ledger-state update.
  await writeFile(join(dir2, 'ledger-state.json'), staleCacheRaw);
  await assert.rejects(
    () => appendExperimentEvent(dir2, { kind: 'launch_attempt', planHash: p2.planHash }),
    /Terminal outcome already recorded/i,
  );
  const r2w = await reconcileExperimentLedger(dir2, { planHash: p2.planHash });
  assert.equal(r2w.blocked, false);
  assert.equal(r2w.reconciled, true);
  assert.equal(r2w.terminalOutcomeRecorded, true);
  assert.equal(r2w.ledgerState.budget.spentCalls, 1);
  assert.equal(r2w.ledgerState.budget.remainingCalls, 3);
  assert.equal(await readFile(join(dir2, 'OUTCOME.json'), 'utf8'), outcomeRaw2);

  // Case 2b: Normal interruption event cache lag reconciles without resetting budget, and maxRuns blocks a second product run.
  const dir2b = await mkdtemp(join(tmpdir(), 'chalko-interruption-cache-lag-'));
  t.after(() => rm(dir2b, { recursive: true, force: true }));
  const p2b = await createImmutablePlan(dir2b, {
    schema: 1,
    id: 'int-lag',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 4, maxTokens: 2000, maxMinutes: 5 },
  });
  await appendExperimentEvent(dir2b, { kind: 'launch_attempt', planHash: p2b.planHash });
  await appendExperimentEvent(dir2b, { kind: 'product_run_started', planHash: p2b.planHash });
  await appendExperimentEvent(dir2b, {
    kind: 'provider_call',
    planHash: p2b.planHash,
    callsDelta: 1,
    tokensDelta: 600,
  });
  const beforeIntCache = await readFile(join(dir2b, 'ledger-state.json'), 'utf8');
  await appendExperimentEvent(dir2b, { kind: 'interruption', planHash: p2b.planHash });
  await writeFile(join(dir2b, 'ledger-state.json'), beforeIntCache);
  const rLag = await reconcileExperimentLedger(dir2b, { planHash: p2b.planHash });
  assert.equal(rLag.blocked, false);
  assert.equal(rLag.reconciled, true);
  assert.equal(rLag.ledgerState.unresolvedInterruption, true);
  assert.equal(rLag.ledgerState.budget.spentCalls, 1);
  assert.equal(rLag.ledgerState.budget.spentTokens, 600);
  assert.equal(rLag.ledgerState.budget.remainingCalls, 3);
  assert.equal(rLag.ledgerState.budget.remainingTokens, 1400);
  await appendExperimentEvent(dir2b, { kind: 'launch_attempt', planHash: p2b.planHash, recoveryConfirmed: true });
  await assert.rejects(
    () => appendExperimentEvent(dir2b, { kind: 'product_run_started', planHash: p2b.planHash }),
    /maxRuns reached/i,
  );

  // Case 3: Corrupt or counter-mismatched OUTCOME.json produces durable block without deleting/rewriting OUTCOME.json.
  const dir3 = await mkdtemp(join(tmpdir(), 'chalko-terminal-corrupt-'));
  t.after(() => rm(dir3, { recursive: true, force: true }));
  const p3 = await createImmutablePlan(dir3, {
    schema: 1,
    id: 'term-corrupt',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 2, maxTokens: 1000, maxMinutes: 5 },
  });
  await appendExperimentEvent(dir3, { kind: 'launch_attempt', planHash: p3.planHash });
  const corruptPayload = '{"schema":1,"planHash":"wrong"}\n';
  await writeFile(join(dir3, 'OUTCOME.json'), corruptPayload);
  await assert.rejects(
    () => appendExperimentEvent(dir3, { kind: 'launch_attempt', planHash: p3.planHash }),
    /planHash mismatch|corrupt/i,
  );
  const rec3 = await reconcileExperimentLedger(dir3, { planHash: p3.planHash });
  assert.equal(rec3.blocked, true);
  assert.equal(rec3.reconciled, false);
  assert.equal(await readFile(join(dir3, 'OUTCOME.json'), 'utf8'), corruptPayload);
  assert.match(JSON.parse(await readFile(join(dir3, 'ledger-block.json'), 'utf8')).reason, /planHash mismatch/i);

  // Case 4: Reviewer-identified edge cases:
  // (a) product_run_started rejects recoveryConfirmed while unresolvedInterruption is true;
  // (b) missing ledger-state.json cache reconstructs safely from verified non-empty chain;
  // (c) tampered PLAN.json produces durable ledger-block.json via reconcileExperimentLedger without throwing.
  const dir4 = await mkdtemp(join(tmpdir(), 'chalko-ledger-edge-cases-'));
  t.after(() => rm(dir4, { recursive: true, force: true }));
  const p4 = await createImmutablePlan(dir4, {
    schema: 1,
    id: 'edge-cases',
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 4, maxTokens: 2000, maxMinutes: 5 },
  });
  await appendExperimentEvent(dir4, { kind: 'launch_attempt', planHash: p4.planHash });
  await appendExperimentEvent(dir4, { kind: 'interruption', planHash: p4.planHash });
  await assert.rejects(
    () => appendExperimentEvent(dir4, { kind: 'product_run_started', planHash: p4.planHash, recoveryConfirmed: true }),
    /Unresolved process interruption blocks product run start/i,
  );

  // Missing cache with non-empty verified chain reconciles safely without losing interruption/budget state.
  await unlink(join(dir4, 'ledger-state.json'));
  const rMissing = await reconcileExperimentLedger(dir4, { planHash: p4.planHash });
  assert.equal(rMissing.blocked, false);
  assert.equal(rMissing.reconciled, true);
  assert.equal(rMissing.ledgerState.unresolvedInterruption, true);

  // Tampered PLAN.json produces a recorded ledger-block.json cleanly inside reconcileExperimentLedger.
  const badPlan = JSON.parse(await readFile(join(dir4, 'PLAN.json'), 'utf8'));
  badPlan.totalPlanBudget.maxAgentCalls = 99;
  await writeFile(join(dir4, 'PLAN.json'), JSON.stringify(badPlan, null, 2) + '\n');
  const recTamperedPlan = await reconcileExperimentLedger(dir4, { planHash: p4.planHash });
  assert.equal(recTamperedPlan.blocked, true);
  assert.equal(recTamperedPlan.reconciled, false);
  assert.match(JSON.parse(await readFile(join(dir4, 'ledger-block.json'), 'utf8')).reason, /PLAN\.json/i);
});

test('pilot PLAN/OUTCOME schema rejects missing, invalid or mismatched SHA-256 hashes and derives canonical release metadata from PLAN.json', async t => {
  const fullRev = '70c87c23627ad79cc56d752c8610421618bf9e62588eea1efca9e0621c2b4039';
  const proto = '858819685c5ccb188ed2f8c563539de9bf722bae6e3a028903468d84f032cb9d';
  const implHash = '43bea987b4aa4b7ee830ba4aae83ba636d8346dfb8fa65026a35e505fcb74b40';
  const oracleHash = '96dd7123771dabbdc4dab0926b81cba09ea16f5688a14a51836dcfc903bad2e3';

  const badPlanDir = await mkdtemp(join(tmpdir(), 'chalko-bad-pilot-plan-'));
  t.after(() => rm(badPlanDir, { recursive: true, force: true }));
  await assert.rejects(
    () =>
      createImmutablePlan(badPlanDir, {
        schema: 1,
        kind: 'real_project_rc2_subproject_pilot',
        chalkoReleaseCandidate: {
          commit: '1aa65a975ed9589a31a9e8981810ddb3d85f7bf9',
          sourceRevision: '70c87c23627ad79cc56d752c62b4039',
        },
        totalPlanBudget: { maxRuns: 1, maxAgentCalls: 12, maxTokens: 350000 },
      }),
    /sourceRevision|sha-?256/i,
  );

  const dir = await mkdtemp(join(tmpdir(), 'chalko-pilot-outcome-sha-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { planHash } = await createImmutablePlan(dir, {
    schema: 1,
    kind: 'real_project_rc2_subproject_pilot',
    chalkoReleaseCandidate: {
      commit: '1aa65a975ed9589a31a9e8981810ddb3d85f7bf9',
      sourceRevision: fullRev,
      implementationArchiveHash: implHash,
      compatibilityProtocol: proto,
    },
    targetProject: { name: 'the pilot app', oracleSha256: oracleHash },
    totalPlanBudget: { maxRuns: 1, maxAgentCalls: 12, maxTokens: 350000 },
  });

  for (const badCandidate of [
    { chalkoReleaseCandidate: { commit: '1aa65a975ed9589a31a9e8981810ddb3d85f7bf9' } },
    {
      chalkoReleaseCandidate: {
        commit: '1aa65a975ed9589a31a9e8981810ddb3d85f7bf9',
        sourceRevision: '70c87c23627ad79cc56d752c62b4039',
      },
    },
    { chalkoReleaseCandidate: { commit: '1aa65a975ed9589a31a9e8981810ddb3d85f7bf9', sourceRevision: 'Z'.repeat(64) } },
    { chalkoReleaseCandidate: { commit: '1aa65a975ed9589a31a9e8981810ddb3d85f7bf9', sourceRevision: 'a'.repeat(64) } },
    { acceptanceChecks: { frozenOracleSha256: 'b'.repeat(64) } },
  ]) {
    await assert.rejects(
      () => writeTerminalOutcomeOnce(dir, { schema: 1, planHash, passed: false, ...badCandidate }, { planHash }),
      /sha-?256|sourceRevision|oracleSha256|mismatch|missing/i,
    );
  }

  const { outcome } = await writeTerminalOutcomeOnce(
    dir,
    { schema: 1, planHash, passed: false, outcomeStatus: 'needs_review' },
    { planHash },
  );
  assert.equal(outcome.chalkoReleaseCandidate.sourceRevision, fullRev);
  assert.equal(outcome.chalkoReleaseCandidate.compatibilityProtocol, proto);
  assert.equal(outcome.chalkoReleaseCandidate.implementationArchiveHash, implHash);
  assert.equal(outcome.targetProject.oracleSha256, oracleHash);
});
