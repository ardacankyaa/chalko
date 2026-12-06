import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTask, runTask, loadTask, saveTask } from '../scripts/chalko/harness.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
const success = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'fixture check',
});
const review = async o => ({
  status: 'completed',
  text: JSON.stringify({
    findings: [],
    reviewedFiles: JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
  }),
  usage: { inputTokens: 10, outputTokens: 5 },
});
async function fixture(t, { origin } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-provider-switch-'));
  t.after(async () => {
    const child = relative(resolve(tmpdir()), resolve(root));
    assert.ok(child && !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  const state = await createTask(root, 'audit', { adapter: 'claude', trustChecks: true, concurrency: 1 }, { origin });
  const deadline = new Date(Date.now() + 600000).toISOString();
  let calls = 0;
  await runTask(state, {
    executeCheck: success,
    invokeAgent: async o =>
      ++calls === 1
        ? review(o)
        : { status: 'quota', providerInvoked: false, reason: 'fixture Claude quota', retryAt: deadline },
  });
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.reviews.length, 1);
  return { root, state, deadline };
}
async function select(root, adapter) {
  try {
    await exec(
      process.execPath,
      [
        cli,
        'resume',
        root,
        '--agent',
        adapter,
        '--model',
        'fixture-' + adapter,
        '--effort',
        'medium',
        '--checks-only',
        '--json',
      ],
      { windowsHide: true, timeout: 20000, maxBuffer: 1000000 },
    );
  } catch (e) {
    if (![2, 3].includes(e.code)) throw e;
  }
  return loadTask(root);
}
test('explicit different-provider resume keeps completed reviews and the old provider deadline while allowing the selected provider', async t => {
  const { root, state, deadline } = await fixture(t),
    oldReview = state.reviews[0],
    oldEvidence = state.evidence[0],
    oldCalls = state.calls;
  const next = await select(root, 'codex');
  assert.notEqual(
    next.status,
    'waiting_limit',
    'the prior provider quota must not block explicitly selected Codex checks',
  );
  assert.notEqual(next.status, 'verified', 'checks-only cannot manufacture complete review coverage');
  assert.equal(next.providerQuotaWaits.claude.retryAt, deadline);
  assert.equal(next.retryAt, undefined);
  assert.equal(next.calls, oldCalls);
  assert.equal(next.reviews[0].logHash, oldReview.logHash);
  assert.equal(next.evidence[0].logHash, oldEvidence.logHash);
  next.options.checksOnly = false;
  const observed = [];
  await runTask(next, {
    executeCheck: success,
    invokeAgent: async o => {
      observed.push(o);
      assert.equal(o.adapter, 'codex');
      return review(o);
    },
  });
  assert.equal(next.status, 'verified');
  assert.equal(observed.length, 1, 'only the outstanding architecture scope runs');
  assert.equal(next.reviews.find(r => r.jobId === oldReview.jobId).logHash, oldReview.logHash);
});
test('explicit API selection preserves and restores the saved native quota deadline', async t => {
  const { root, deadline } = await fixture(t),
    next = await select(root, 'api');
  assert.equal(next.options.adapter, 'api');
  assert.notEqual(next.status, 'waiting_limit');
  assert.equal(next.providerQuotaWaits.claude.retryAt, deadline);
  const restored = await select(root, 'claude');
  assert.equal(restored.status, 'waiting_limit');
  assert.equal(restored.retryAt, deadline);
});
test('same-provider resume cannot escape its quota by changing model or effort', async t => {
  const { root, state, deadline } = await fixture(t),
    next = await select(root, 'claude');
  assert.equal(next.status, 'waiting_limit');
  assert.equal(next.retryAt, deadline);
  assert.equal(next.calls, state.calls);
});
test('returning to a provider restores its original future deadline across checkpoint reload', async t => {
  const { root, deadline } = await fixture(t),
    other = await select(root, 'codex');
  assert.notEqual(other.status, 'waiting_limit');
  const back = await select(root, 'claude');
  assert.equal(back.status, 'waiting_limit');
  assert.equal(back.retryAt, deadline);
  assert.equal(back.stopReason, 'fixture Claude quota');
  assert.equal(back.providerQuotaWaits.claude.retryAt, deadline);
});
test('a configured Stop hook returning to an earlier provider restores its wait before any audit call', async t => {
  const { root, deadline } = await fixture(t, { origin: 'gate' });
  await select(root, 'codex');
  let calls = 0;
  const result = await runGate({
    harness: 'codex',
    root,
    input: { cwd: root, session_id: 'provider-return', hook_event_name: 'Stop' },
    options: { adapter: 'claude' },
    deps: {
      runTask: async () => {
        calls++;
        throw Error('Must not dispatch during the restored wait');
      },
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.kind, 'waiting_limit');
  const restored = await loadTask(root);
  assert.equal(restored.retryAt, deadline);
  assert.equal(restored.options.adapter, 'claude');
});
test('same-provider resume preserves a paused quota deadline and uncertain repairs prevent provider switching', async t => {
  const { root, state, deadline } = await fixture(t);
  state.status = 'paused';
  state.resumeAfterQuota = true;
  state.stopReason = 'User paused';
  await saveTask(state);
  const same = await select(root, 'claude');
  assert.equal(same.status, 'waiting_limit');
  assert.equal(same.retryAt, deadline);
  same.pendingMutation = true;
  same.active = { kind: 'repair' };
  await saveTask(same);
  const unsafe = await select(root, 'codex');
  assert.equal(unsafe.pendingMutation, true);
  assert.equal(unsafe.options.adapter, 'claude');
  assert.equal(unsafe.retryAt, deadline);
});
