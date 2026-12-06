import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTask, loadTask, runTask, readTaskSnapshot, statusReport } from '../scripts/chalko/harness.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
import { runSupervisor } from '../scripts/chalko/supervisor.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
// A native repair rejected for quota after its editing session started leaves an uncertain write. The checkpoint is
// waiting for the provider and has a pending mutation at the same time. Nothing replays the repair automatically; after an explicit
// reconciliation the saved provider wait still holds. Synthetic fixtures only; the provider is faked and the CLI runs with no provider on PATH.
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-repair-quota-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  return root;
}
const finding = {
  title: 'Wrong value',
  severity: 'high',
  path: 'app.js',
  line: 1,
  expected: '43',
  actual: '42',
  reproduction: ['Inspect answer'],
  evidence: ['app.js:1'],
};
const review = async o => {
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 2, outputTokens: 1 },
      exitCode: 0,
      text: JSON.stringify({
        findings: paths.includes('app.js') ? [finding] : [],
        reviewedFiles: paths,
        summary: 'Fixture',
      }),
    },
    () => false,
  );
};
const claudeStop = root => ({
  session_id: 's1',
  transcript_path: '/tmp/t.jsonl',
  cwd: root,
  hook_event_name: 'Stop',
  stop_hook_active: false,
});

test('a native repair quota after the session started is never replayed and keeps its provider wait through reconciliation', async t => {
  const root = await fixture(t),
    retryAt = new Date(Date.now() + 30 * 60000).toISOString();
  let state = await createTask(root, 'fix', { adapter: 'codex', repairStrategy: 'native', concurrency: 1 });
  let repairs = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (o.readOnly) return review(o);
      repairs++;
      await o.onSession('native-session-1');
      await writeFile(join(root, 'app.js'), 'export const answer=43; // partial\n');
      return {
        status: 'quota',
        providerInvoked: true,
        reason: 'rate_limit',
        retryAt,
        sessionId: 'native-session-1',
        usage: null,
        text: '',
      };
    },
  });
  assert.equal(repairs, 1);
  assert.equal(state.status, 'waiting_limit', state.stopReason);
  assert.equal(state.pendingMutation, true);
  assert.equal(state.retryAt, retryAt);
  assert.equal(state.resumeAfterQuota, true);
  assert.equal(state.repairs.at(-1).status, 'interrupted');
  const iterations = state.iterations,
    calls = state.calls;

  // 1. runTask on the checkpoint does not replay the repair, whatever the agent would do.
  state = await loadTask(root);
  await runTask(state, {
    invokeAgent: async () => {
      throw Error('an uncertain repair must not be replayed');
    },
  });
  assert.equal(state.pendingMutation, true);
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /reconcile/);
  assert.equal(state.iterations, iterations);
  assert.equal(state.calls, calls);
  assert.equal(state.retryAt, retryAt, 'the provider wait survives');
  assert.equal(state.resumeAfterQuota, true);
  assert.equal((await statusReport(state)).stop.kind, 'pending_mutation');

  // 2. The gate and the supervisor refuse to run while the mutation is pending.
  const runs = [];
  const gate = await runGate({
    harness: 'claude',
    input: claudeStop(root),
    root,
    deps: {
      env: {},
      runTask: async s => {
        runs.push(s.id);
        return s;
      },
      statusReport: async () => {
        throw Error('no report');
      },
      regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    },
  });
  assert.equal(gate.kind, 'human');
  assert.match(gate.output.systemMessage, /reconcile/);
  assert.equal(runs.length, 0);
  let supervised = 0;
  const supervisor = await runSupervisor(root, {
    invoke: async () => {
      supervised++;
      return { code: 0 };
    },
  });
  assert.equal(supervised, 0);
  assert.equal(supervisor.phase, 'needs_review');
  assert.match(supervisor.reason, /reconciliation/);
  const saved = await readTaskSnapshot(root);
  assert.equal(saved.pendingMutation, true);
  assert.equal(saved.retryAt, retryAt);
  assert.equal(saved.calls, calls);

  // 3. After an explicit reconciliation the task still waits for the saved provider deadline; no provider is reachable from this CLI.
  const empty = await mkdtemp(join(tmpdir(), 'chalko-no-provider-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  env.PATH = empty;
  const resumed = await exec(process.execPath, [cli, 'resume', root, '--reconcile', '--json'], {
    env,
    timeout: 60000,
    windowsHide: true,
  }).catch(error => error);
  const after = await readTaskSnapshot(root);
  assert.equal(after.pendingMutation, false, String(resumed.stderr ?? ''));
  assert.equal(after.status, 'waiting_limit');
  assert.equal(after.retryAt, retryAt);
  assert.equal(after.calls, calls, 'reconciliation dispatched nothing before the deadline');
  assert.equal(after.iterations, iterations);
  assert.equal(after.repairApplication?.status ?? null, null);
  assert.ok(after.mutationAttempt.reconciledAt);
  assert.match(
    await readFile(join(root, 'app.js'), 'utf8'),
    /partial/,
    'the uncertain write is left for the person, not rolled back or replayed',
  );
});
