import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRun, DEFAULT_MODELS } from '../src/engine.mjs';
import { runSteps, saveState, loadState, callCommand, prepareRun, defaultStatePath } from '../scripts/runner.mjs';
test('durable runner completes all demo faults and saves a resumable record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-'));
  try {
    const path = join(dir, 'run.json');
    const state = createRun();
    await runSteps({ state, save: s => saveState(path, s) });
    const loaded = await loadState(path);
    assert.equal(loaded.status, 'complete');
    assert.equal(loaded.findings.length, 3);
    assert.ok(loaded.findings.every(f => f.status === 'resolved'));
    assert.equal(loaded.cleanPasses, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('command adapter receives the selected model and effort', async () => {
  const result = await callCommand(
    {
      command: [
        process.execPath,
        '--input-type=module',
        '-e',
        "let s='';for await(const c of process.stdin)s+=c;const r=JSON.parse(s);console.log(JSON.stringify({model:r.route.model,effort:r.route.effort}))",
      ],
    },
    { route: { model: 'selected-deep-model', effort: 'high' } },
  );
  assert.deepEqual(result, { model: 'selected-deep-model', effort: 'high' });
});
test('provider quota checkpoints and does not execute a second call', async () => {
  const s = createRun({ mode: 'adapter', areas: [{ id: 'a', label: 'A' }] });
  const config = {
    models: DEFAULT_MODELS,
    adapter: {
      command: [
        process.execPath,
        '-e',
        "console.log(JSON.stringify({error:{code:'quota_exceeded',retryAt:'2099-01-01T00:00:00Z'}}))",
      ],
    },
  };
  let saves = 0;
  await runSteps({
    state: s,
    config,
    save: async () => {
      saves++;
    },
  });
  assert.equal(s.status, 'waiting_limit');
  assert.equal(s.calls, 1);
  assert.ok(saves >= 3);
  await runSteps({ state: s, config });
  assert.equal(s.calls, 1);
});
test('demo and adapter use separate default state paths and mode mismatch is rejected', async () => {
  assert.notEqual(defaultStatePath('demo'), defaultStatePath('adapter'));
  const adapterConfig = {
    mode: 'adapter',
    areas: [{ id: 'a', label: 'A' }],
    project: { root: '/tmp/a', baseUrl: 'http://localhost:3000/' },
  };
  const saved = createRun(adapterConfig);
  assert.throws(() => prepareRun({ ...adapterConfig, mode: 'demo' }, saved), /mode differs/i);
  let called = false;
  await assert.rejects(
    () =>
      runSteps({
        state: saved,
        config: { ...adapterConfig, mode: 'demo' },
        execute: async () => {
          called = true;
          return {};
        },
      }),
    /mode differs/i,
  );
  assert.equal(called, false);
  await assert.rejects(
    () =>
      runSteps({
        state: { ...saved, mode: 'adaptor' },
        config: adapterConfig,
        execute: async () => {
          called = true;
          return {};
        },
      }),
    /Invalid run mode/,
  );
  assert.equal(called, false);
});
test('resuming an adapter run re-evaluates current autoRepair permission from config', async () => {
  const config = {
    mode: 'adapter',
    areas: [{ id: 'a', label: 'A' }],
    policy: { autoRepair: true },
    models: DEFAULT_MODELS,
  };
  const state = prepareRun(config, null);
  const f = {
    key: 'x',
    title: 'X',
    severity: 'low',
    expected: 'A',
    actual: 'B',
    evidence: ['trace'],
    reproduction: ['Open'],
  };
  let calls = 0;
  await runSteps({
    state,
    config,
    execute: async (_adapter, req) => {
      calls++;
      if (req.job.kind === 'scan')
        return { acceptedRoute: req.route, findings: req.job.category === 'functionality' ? [f] : [] };
      if (req.job.kind === 'confirm') return { acceptedRoute: req.route, confirmed: true };
      throw Error('Repair should not have started after permission revocation');
    },
    maxSteps: 4,
  });
  assert.equal(calls, 4);
  assert.equal(state.phase, 'repair');
  const resumed = prepareRun({ ...config, policy: { autoRepair: false } }, state);
  assert.equal(resumed.policy.autoRepair, false);
  await runSteps({
    state: resumed,
    config: { ...config, policy: { autoRepair: false } },
    execute: async () => {
      throw Error('Adapter must not run repair when autoRepair was disabled');
    },
  });
  assert.equal(resumed.status, 'awaiting_decision');
  assert.equal(resumed.reasonKey, 'engine.repairUnauthorized');
});
