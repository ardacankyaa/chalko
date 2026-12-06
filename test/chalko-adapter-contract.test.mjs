import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CAPABILITY_KEYS,
  EVIDENCE_LEVELS,
  SUPPORT_BADGES,
  CLAUDE_VERIFIED_EVIDENCE,
  evaluateAdapterContract,
  assertCapability,
  supportMatrix,
  integrationContractForHarness,
} from '../src/adapter-contract.mjs';
import { inspectAgent, inspectAdapterSupport } from '../scripts/chalko/doctor.mjs';
import { projectReadiness, followUps } from '../scripts/chalko/hooks.mjs';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { runOpenCode, OPENCODE_VERSION } from '../scripts/chalko/opencode.mjs';
import { OPENCODE_ANONYMOUS_MODELS } from '../scripts/chalko/opencode-relay.mjs';
import { runAntigravitySdk } from '../scripts/chalko/antigravity-sdk.mjs';
import { createTask, runTask, statusReport, saveTask, loadTask } from '../scripts/chalko/harness.mjs';
import { main as runCli } from '../scripts/chalko.mjs';
import { EXPORTS, exportSkill } from '../src/exports.mjs';
import { buildIntegration, buildSetupGuide } from '../src/integration.mjs';
import { messages } from '../src/i18n.mjs';

test('Claude preflight qualifies the detected version against the selected profile', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-claude-preflight-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { model, effort, platform, arch } = CLAUDE_VERIFIED_EVIDENCE;
  const pinnedPlatform = process.platform === platform && process.arch === arch;
  for (const entry of ['cli', 'gate']) {
    const options = entry === 'cli' ? { models: { standard: { model, effort } } } : { model, effort };
    for (const [response, version] of [
      [{ status: 'passed', output: '2.1.325 (Claude Code)\n' }, '2.1.325'],
      [{ status: 'passed', output: 'Claude Code 2.1.324' }, '2.1.324'],
      [{ status: 'passed', output: 'unknown build' }, null],
      [{ status: 'blocked', output: '2.1.325 (Claude Code)' }, null],
    ]) {
      const calls = [];
      const readiness = await projectReadiness(root, {
        harness: 'claude',
        entry,
        options,
        inspectVersion: async query => {
          calls.push(query);
          return response;
        },
      });
      assert.deepEqual(calls, [
        { command: ['claude', '--version'], cwd: root, timeoutMs: 10000, maxOutputBytes: 4096 },
      ]);
      const contract = readiness.adapterContract;
      assert.equal(contract.clientVersion, version);
      assert.equal(contract.verifiedEvidence !== null, pinnedPlatform && version === '2.1.325');
      if (!version) assert.match(contract.qualificationNote, /client version not detected/);
      if (version === '2.1.324') assert.match(contract.qualificationNote, /client version 2\.1\.324 differs/);
    }
  }
});

test('shared adapter contract evaluates all 10 capabilities independently with no silent fallback', () => {
  const targets = [
    {
      adapter: 'claude',
      clientMode: 'claude-code',
      clientVersion: CLAUDE_VERIFIED_EVIDENCE.clientVersion,
      model: CLAUDE_VERIFIED_EVIDENCE.model,
      effort: CLAUDE_VERIFIED_EVIDENCE.effort,
    },
    {
      adapter: 'claude',
      clientMode: 'claude-code',
      clientVersion: '2.1.300',
      model: 'claude-opus-5-5',
      effort: 'high',
    },
    { adapter: 'codex', clientMode: 'codex-exec' },
    { adapter: 'codex', clientMode: 'codex-interactive' },
    { adapter: 'antigravity', clientMode: 'antigravity-cli', clientVersion: '1.5.3', model: 'gemini-3.8-flash-low' },
    { adapter: 'antigravity', clientMode: 'antigravity-desktop' },
    { adapter: 'antigravity-sdk' },
    { adapter: 'api' },
    { adapter: 'opencode' },
    { adapter: 'cursor', clientMode: 'mcp-bridge' },
    { adapter: 'deepseek', clientMode: 'mcp-bridge' },
    { adapter: 'opencode-v2', clientMode: 'mcp-bridge' },
    { adapter: 'omp', clientMode: 'mcp-bridge' },
    { adapter: 'generic', clientMode: 'mcp-bridge' },
  ];
  for (const platform of ['win32', 'linux']) {
    for (const target of targets) {
      const contract = evaluateAdapterContract({ ...target, platform, arch: 'x64' });
      assert.deepEqual(Object.keys(contract.capabilities), CAPABILITY_KEYS);
      for (const key of CAPABILITY_KEYS) {
        const cap = contract.capabilities[key];
        assert.equal(typeof cap.supported, 'boolean');
        assert.ok(Object.values(EVIDENCE_LEVELS).includes(cap.evidence));
        assert.equal(typeof cap.mode, 'string');
        assert.equal(typeof cap.note, 'string');
      }
      assert.ok(contract.statusBadges.every(b => SUPPORT_BADGES.includes(b)));
    }
  }
  const pinnedClaude = evaluateAdapterContract({
    adapter: 'claude',
    clientVersion: '2.1.325',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    platform: 'win32',
    arch: 'x64',
  });
  assert.equal(pinnedClaude.capabilities.sourceReview.evidence, EVIDENCE_LEVELS.NATIVE_VERIFIED);
  assert.equal(pinnedClaude.verifiedEvidence.clientVersion, '2.1.325');
  const otherClaude = evaluateAdapterContract({
    adapter: 'claude',
    clientVersion: '2.1.325',
    model: 'claude-sonnet-5-5',
    effort: 'high',
    platform: 'linux',
    arch: 'x64',
  });
  assert.equal(otherClaude.capabilities.sourceReview.evidence, EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC);
  assert.equal(otherClaude.verifiedEvidence, null);
  assert.throws(() => evaluateAdapterContract({ adapter: 'unknown-provider' }), /Unsupported adapter contract target/);
  assert.equal(evaluateAdapterContract({ adapter: 'codex-exec' }).clientMode, 'codex-exec');
  assert.equal(evaluateAdapterContract({ adapter: 'codex-exec' }).passiveHooksSupported, false);
  assert.equal(inspectAdapterSupport({ adapter: 'antigravity-desktop' }).clientMode, 'antigravity-desktop');
  assert.equal(integrationContractForHarness('antigravity-cli').clientMode, 'antigravity-cli');
  assert.equal(integrationContractForHarness('api').clientMode, 'api');
});

test('codex exec vs interactive and desktop vs CLI separate passive hooks and supervisor needs', () => {
  const execContract = evaluateAdapterContract({ adapter: 'codex', clientMode: 'codex-exec' });
  assert.equal(execContract.capabilities.passiveHooks.supported, false);
  assert.equal(execContract.capabilities.passiveHooks.evidence, EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN);
  assert.equal(execContract.requiresSupervisorWrapper, true);
  assert.ok(execContract.statusBadges.includes('requires_supervisor_wrapper'));

  const interactive = evaluateAdapterContract({ adapter: 'codex', clientMode: 'codex-interactive' });
  assert.equal(interactive.capabilities.passiveHooks.supported, true);
  assert.equal(interactive.requiresSupervisorWrapper, false);

  const desktop = evaluateAdapterContract({ adapter: 'antigravity', clientMode: 'antigravity-desktop' });
  assert.equal(desktop.runnerSupported, false);
  assert.equal(desktop.capabilities.sourceReview.supported, false);
  assert.equal(desktop.capabilities.usageAccounting.evidence, EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN);

  const cliLinux = evaluateAdapterContract({
    adapter: 'antigravity',
    clientMode: 'antigravity-cli',
    platform: 'linux',
    arch: 'x64',
    clientVersion: '1.5.3',
    model: 'gemini-3.8-flash-low',
  });
  assert.equal(cliLinux.capabilities.sourceReview.supported, false);
  assert.throws(() => assertCapability(cliLinux, 'sourceReview'), /Fallback to another provider is disabled/);
});

test('harness, agents, doctor, preflight, exports, integration and i18n share one contract', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-contract-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.mjs'), 'export const ok=true;\n');
  // Antigravity SDK refuses UX visual review and missing visual input at options/agent boundary
  await assert.rejects(
    () => createTask(root, 'fix', { adapter: 'antigravity-sdk', improveUX: true }),
    /Missing capability visualInput.*Fallback to another provider is disabled/,
  );
  const sdkVisual = await runAgent({
    adapter: 'antigravity-sdk',
    root,
    purpose: 'visual-review',
    prompt: 'Check layout',
  });
  assert.equal(sdkVisual.status, 'blocked');
  assert.equal(sdkVisual.providerInvoked, false);

  // quotaRecoverySummary matches contract metadata across adapters
  const codexTask = await createTask(root, 'audit', { adapter: 'codex', concurrency: 1, maxAgentCalls: 10 });
  const codexReport = await statusReport(codexTask);
  assert.equal(codexReport.quotaRecovery.requiresSupervisorWrapper, true);
  assert.equal(codexReport.quotaRecovery.passiveHooks, false);
  assert.equal(codexReport.quotaRecovery.verifiedLive, false);
  const sdkTask = await createTask(root, 'audit', { adapter: 'antigravity-sdk', concurrency: 1, maxAgentCalls: 10 });
  const sdkReport = await statusReport(sdkTask);
  assert.equal(sdkReport.quotaRecovery.automatic, false);
  assert.equal(sdkReport.quotaRecovery.typedResetContract, false);

  // Doctor exposes unified contract and inspectAdapterSupport covers all targets without model calls
  assert.ok(inspectAdapterSupport().adapters.length >= 11);
  const sdkSupport = inspectAdapterSupport({ adapter: 'antigravity-sdk' });
  assert.equal(sdkSupport.capabilities.visualInput.supported, false);
  const docReport = await inspectAgent(
    { adapter: 'claude', root },
    { execute: async () => ({ status: 'passed', exitCode: 0, output: '2.1.325 (Claude Code)' }) },
  );
  assert.equal(docReport.providerInvoked, false);
  assert.equal(docReport.contract.adapter, 'claude');
  assert.equal(docReport.contract.capabilities.usageAccounting.mode, 'session_cumulative');

  // Preflight & followUps surface codex exec non-passive hook limitation without running commands/models
  const readiness = await projectReadiness(root, { harness: 'codex', clientMode: 'codex-exec' });
  assert.equal(readiness.adapterContract.passiveHooksSupported, false);
  assert.equal(readiness.adapterContract.requiresSupervisorWrapper, true);
  assert.ok(readiness.warnings.some(w => /codex exec/i.test(w)));
  const codexNotes = followUps(['codex'], { options: { trustChecks: true }, checks: ['npm test'] });
  assert.ok(codexNotes.some(n => /codex exec.*supervisor/i.test(n)));
  let out = '';
  const log = console.log;
  console.log = v => {
    out += String(v);
  };
  try {
    await runCli(['preflight', root, '--agent', 'codex', '--client-mode', 'codex-exec', '--json']);
  } finally {
    console.log = log;
  }
  const cliJson = JSON.parse(out);
  assert.equal(cliJson.adapterContract.clientMode, 'codex-exec');
  assert.equal(cliJson.adapterContract.requiresSupervisorWrapper, true);
  let execOut = '';
  const log2 = console.log;
  console.log = v => {
    execOut += String(v);
  };
  try {
    await runCli(['preflight', root, '--agent', 'codex-exec', '--json']);
  } finally {
    console.log = log2;
  }
  assert.equal(JSON.parse(execOut).adapterContract.clientMode, 'codex-exec');

  // UI exports, setup integration and i18n expose all 4 required distinct status badges cleanly
  for (const item of EXPORTS) assert.ok(exportSkill(item.id, 'en').contract.statusBadges.length >= 1);
  const execIntegration = buildIntegration({
    harness: 'codex-exec',
    hubRoot: 'C:/Tools/CHALKO',
    projectRoot: 'C:/Projects/App',
  });
  assert.equal(execIntegration.contract.clientMode, 'codex-exec');
  const execGuide = buildSetupGuide(execIntegration);
  assert.match(execGuide, /## Capability & support contract/);
  assert.match(execGuide, /codex exec` does NOT trigger passive/i);
  assert.ok(integrationContractForHarness('antigravity-desktop').capabilities.sessionResume.supported === false);
  for (const locale of [messages.en, messages.tr]) {
    for (const b of SUPPORT_BADGES) assert.equal(typeof locale['support.badge.' + b], 'string');
    for (const k of CAPABILITY_KEYS) assert.equal(typeof locale['capability.' + k], 'string');
  }
});

test('non-Claude runners enforce signal abort, unconfirmed termination receipts and non-replayable pauses', async t => {
  // Signal passed into runAgent reaches antigravity-sdk before launch
  const controller = new AbortController();
  controller.abort();
  let spawned = false;
  const abortedSdk = await runAgent(
    { adapter: 'antigravity-sdk', root: process.cwd(), prompt: 'Inspect' },
    {
      signal: controller.signal,
      spawn: () => {
        spawned = true;
        throw Error('no spawn');
      },
    },
  );
  assert.equal(spawned, false);
  assert.equal(abortedSdk.status, 'blocked');
  assert.equal(abortedSdk.reason, 'interrupted');

  // OpenCode surfaces unconfirmed termination outcomes when child kill leaves unconfirmed descendants. OpenCode is not qualified
  // on macOS, where it refuses before launch; that refusal is tested in chalko-opencode.test.mjs.
  if (process.platform !== 'darwin') {
    const ocRoot = await realpath(await mkdtemp(join(tmpdir(), 'chalko-oc-abort-')));
    const ocIso = await realpath(await mkdtemp(join(tmpdir(), 'chalko-oc-iso-')));
    t.after(async () => {
      await rm(ocRoot, { recursive: true, force: true });
      await rm(ocIso, { recursive: true, force: true });
    });
    let childRef;
    const fakeOcSpawn = () => {
      const child = new EventEmitter();
      child.pid = 424242;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(c, e, cb) {
          cb();
        },
      });
      child.kill = () => {
        queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
      };
      childRef = child;
      queueMicrotask(() => ocController.abort());
      return child;
    };
    const fakeOcTerminate = async child => ({
      pid: child.pid,
      confirmed: false,
      scope: 'process-tree',
      reason: 'descendants_unverified',
    });
    const ocController = new AbortController();
    const pendingOc = runOpenCode(
      { root: ocRoot, prompt: 'Inspect', purpose: 'inline-review', model: 'opencode/' + OPENCODE_ANONYMOUS_MODELS[0] },
      {
        command: ['opencode'],
        isolationRoot: ocIso,
        prepareLaunch: async command => command,
        inspectVersion: async () => ({ status: 'passed', exitCode: 0, output: OPENCODE_VERSION + '\n' }),
        spawn: fakeOcSpawn,
        terminateProcessTree: async child => {
          const res = await fakeOcTerminate(child);
          child.kill('SIGKILL');
          return res;
        },
        signal: ocController.signal,
        fetchApi: async () => {
          throw Error('offline');
        },
      },
    );
    const ocRes = await pendingOc;
    assert.equal(ocRes.status, 'blocked');
    assert.equal(ocRes.reason, 'opencode_interrupted');
    assert.equal(ocRes.termination?.confirmed, false);
    assert.equal(childRef?.pid, 424242);
  }

  // Quota wait + user pause across non-Claude adapters preserves checkpoint/budget and never replays while paused
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-nonclaude-pause-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const v=1;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'api',
    maxAgentCalls: 5,
    apiEndpoint: 'https://api.example.invalid/v1',
    models: { standard: { model: 'deepseek-chat' } },
  });
  let calls = 0;
  await runTask(state, {
    invokeAgent: async () => {
      calls++;
      return {
        status: 'quota',
        providerInvoked: true,
        reason: 'rate_limit',
        retryAt: new Date(Date.now() + 60000).toISOString(),
        quotaEvidence: { kind: 'quota', reason: 'rate_limit', source: 'api_http_429_retry_after' },
        usage: null,
        text: '',
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(state.status, 'waiting_limit');
  // User pause preserves paused stop while retaining checkpoint; further runTask with premature/unelapsed resume stops safely
  state.status = 'paused';
  state.resumeAfterQuota = false;
  state.stopReason = 'User paused during quota wait';
  await saveTask(state);
  const paused = await loadTask(root);
  assert.equal(paused.status, 'paused');
  const rerun = await runTask(paused, {
    invokeAgent: async () => {
      calls++;
      return { status: 'completed' };
    },
  });
  assert.equal(rerun.status, 'paused');
  assert.equal(calls, 1);
});
