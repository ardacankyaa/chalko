import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerRecordPath, readOwnerRecord, writeOwnerRecord } from '../scripts/chalko/owner-records.mjs';
import { createTask, saveTask } from '../scripts/chalko/harness.mjs';
import { readAccepted } from '../scripts/chalko/accept.mjs';
import { recordInstalledPolicy, runGate } from '../scripts/chalko/gate.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-owner-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.chalko'));
  await writeFile(join(root, 'app.mjs'), 'export const value=1;\n');
  return root;
}
test('owner records cannot be transplanted to another project or purpose', async t => {
  const root = await fixture(t),
    other = await fixture(t);
  await writeOwnerRecord(root, 'accepted', { schema: 1, findings: [{ id: 'first' }] });
  await copyFile(await ownerRecordPath(root, 'accepted'), await ownerRecordPath(other, 'accepted'));
  await assert.rejects(readOwnerRecord(other, 'accepted'), /different project or purpose/);
  await copyFile(await ownerRecordPath(root, 'accepted'), await ownerRecordPath(root, 'gate'));
  await assert.rejects(readOwnerRecord(root, 'gate'), /different project or purpose/);
});
test('agent-writable acceptance and cycle mirrors cannot suppress findings or pin a decision', async t => {
  const root = await fixture(t),
    finding = {
      id: 'blocking-issue',
      status: 'open',
      title: 'Critical defect',
      path: 'app.mjs',
      severity: 'high',
      line: 1,
    };
  const forged = {
    schema: 1,
    cycleId: 'forged',
    harness: 'claude',
    sessionId: 's1',
    rounds: 999,
    history: [],
    sentImprovements: [],
    acceptedPin: [{ id: finding.id }],
    knownFindings: [finding.id],
    policyPin: 'wrong',
  };
  await writeFile(join(root, '.chalko/gate.json'), JSON.stringify(forged));
  await writeFile(join(root, '.chalko/accepted.json'), JSON.stringify({ schema: 1, findings: [{ id: finding.id }] }));
  assert.deepEqual(await readAccepted(root), []);
  const result = await runGate({
    harness: 'claude',
    root,
    input: { session_id: 's1', cwd: root, hook_event_name: 'Stop' },
    options: { allowUntested: true },
    deps: {
      env: {},
      runTask: async state => {
        assert.deepEqual(state.accepted, []);
        state.status = 'needs_review';
        return state;
      },
      statusReport: async () => ({
        gate: { status: 'Needs review', revision: 'r1', reasons: ['Unresolved findings'] },
        checks: [],
        findings: [finding],
        reviewedScopes: 1,
        totalScopes: 1,
        coverageLimits: [],
      }),
    },
  });
  assert.equal(result.decision, 'continue');
  assert.equal(result.round, 1);
  const cycle = await readOwnerRecord(root, 'gate');
  assert.notEqual(cycle.cycleId, 'forged');
  assert.deepEqual(cycle.acceptedPin, []);
});

test('a malformed owner cycle reports an unverified stop before dispatch', async t => {
  const root = await fixture(t);
  await writeFile(await ownerRecordPath(root, 'gate'), '{');
  const result = await runGate({
    harness: 'claude',
    root,
    input: { cwd: root, hook_event_name: 'Stop', session_id: 's1' },
    deps: {
      env: {},
      runTask: async () => assert.fail('Invalid cycle must stop before dispatch'),
    },
  });
  assert.equal(result.kind, 'human');
  assert.match(result.message, /owner record could not be read/);
});
test('installed policy rejects a changed project config before validation or model dispatch', async t => {
  const root = await fixture(t);
  await recordInstalledPolicy(root);
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'edited', command: ['node', 'app.mjs'] }] }),
  );
  const result = await runGate({
    harness: 'antigravity',
    root,
    input: { cwd: root, hook_event_name: 'Stop', session_id: 's1' },
    options: { requireInstallPin: true },
    deps: {
      env: {},
      runTask: async () => assert.fail('Changed policy must stop before running the task'),
    },
  });
  assert.equal(result.kind, 'human');
  assert.match(result.message, /installed validation policy is missing or changed/);
});
test('snapshotless Stop rejects a validator changed after installation even without Git', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node app.mjs' } }));
  await recordInstalledPolicy(root);
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  const result = await runGate({
    harness: 'antigravity',
    root,
    input: { cwd: root, hook_event_name: 'Stop', session_id: 's1' },
    options: { requireInstallPin: true },
    deps: {
      env: {},
      runTask: async () => assert.fail('Changed validator must stop before running the task'),
    },
  });
  assert.equal(result.decision, 'continue');
  assert.match(result.reason, /package\.json/);
});

test('interrupted Stop preserves the active cycle, charged calls, and unverified report', async t => {
  const root = await fixture(t);
  await writeFile(join(root, '.chalko/gate-report.md'), 'Previous decision: **Verified**');
  const input = { cwd: root, hook_event_name: 'Stop', session_id: 'interrupted-session', stop_hook_active: false };
  const report = {
    gate: { status: 'Needs review', revision: 'r1', reasons: ['Source review pending'] },
    checks: [],
    findings: [],
    reviewedScopes: 0,
    totalScopes: 1,
  };
  let checkpoint;
  const deps = {
    env: {},
    statusReport: async () => report,
    runTask: async state => {
      checkpoint = { taskId: state.id, cycleId: state.gateCycle.id };
      state.status = 'running';
      state.active = { kind: 'review', ids: ['source-0'] };
      state.calls = 1;
      state.activeMs = 420;
      state.inFlight = { request: { jobId: 'source-0', startedAt: new Date().toISOString() } };
      await saveTask(state);
      throw Error('Simulated abrupt Stop loss');
    },
  };
  await assert.rejects(
    runGate({ root, harness: 'claude', input, options: { requireTests: false }, deps }),
    /Simulated abrupt Stop loss/,
  );
  const stored = await readOwnerRecord(root, 'gate');
  assert.equal(stored?.inProgress, true);
  assert.equal(stored?.cycleId, checkpoint.cycleId);
  const openReport = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(openReport, /No completion verdict/i);
  assert.equal(openReport.includes('**Verified**'), false);
  deps.runTask = async state => {
    assert.equal(state.id, checkpoint.taskId);
    assert.equal(state.gateCycle.id, checkpoint.cycleId);
    assert.equal(state.calls, 1);
    assert.equal(state.activeMs, 420);
    assert.equal(state.usage.unknownCalls, 1);
    assert.equal(state.active, null);
    state.status = 'needs_review';
    return state;
  };
  await runGate({ root, harness: 'claude', input, options: { requireTests: false }, deps });
  assert.notEqual((await readOwnerRecord(root, 'gate')).inProgress, true);
});

test('a Stop interrupted immediately after initial checkpoint creation can keep that task', async t => {
  const root = await fixture(t);
  const input = { cwd: root, hook_event_name: 'Stop', session_id: 'initial-stop' };
  const options = { requireTests: false };
  let taskId;
  const createThenInterrupt = async (...args) => {
    const state = await createTask(...args);
    taskId = state.id;
    throw Error('Interrupted immediately after creation');
  };
  await assert.rejects(
    runGate({ root, harness: 'claude', input, options, deps: { env: {}, createTask: createThenInterrupt } }),
    /Interrupted immediately after creation/,
  );
  let resumed = false;
  await runGate({
    root,
    harness: 'claude',
    input,
    options,
    deps: {
      env: {},
      runTask: async state => {
        assert.equal(state.id, taskId);
        resumed = true;
        state.status = 'needs_review';
        return state;
      },
      statusReport: async () => ({
        gate: { status: 'Needs review', revision: 'r1', reasons: ['Source review pending'] },
        checks: [],
        findings: [],
        reviewedScopes: 0,
        totalScopes: 1,
      }),
    },
  });
  assert.equal(resumed, true);
});
