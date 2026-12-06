import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectAgent } from '../scripts/chalko/doctor.mjs';
import { inspectCodexIsolation } from '../scripts/chalko/provider-preflight.mjs';

const root = process.cwd(),
  pass = output => ({ status: 'passed', exitCode: 0, output });
test('Codex doctor verifies inherited MCP isolation before sanitized general quota metadata', async () => {
  const calls = [];
  let probes = 0;
  const execute = async request => {
    calls.push(request);
    if (request.command.at(-1) === '--version') return pass('codex-cli 0.163.0-alpha.11');
    assert.deepEqual(request.command.slice(-3), ['mcp', 'list', '--json']);
    return pass(JSON.stringify([{ name: 'private_server_name', enabled: ++probes === 1 }]));
  };
  const report = await inspectAgent(
    { adapter: 'codex', root },
    {
      execute,
      inspectLimits: async request => {
        assert.equal(probes, 2);
        assert.ok(request.isolationArgs.includes('mcp_servers.private_server_name.enabled=false'));
        assert.equal(request.limitId, 'codex');
        assert.equal(request.model, undefined);
        return {
          classification: {
            kind: 'quota',
            reason: 'window_exhausted',
            retryAt: '2026-10-24T00:00:00.000Z',
            accountId: 'do-not-return',
          },
          snapshot: { email: 'private@example.test' },
        };
      },
    },
  );
  assert.equal(report.adapter, 'codex');
  assert.equal(report.installed, true);
  assert.equal(report.version, '0.163.0-alpha.11');
  assert.equal(report.isolationVerified, true);
  assert.equal(report.disabledMcpServerCount, 1);
  assert.equal(report.providerInvoked, false);
  assert.equal(report.liveRecoveryTestedByDoctor, false);
  assert.equal(report.taskStateModified, false);
  assert.equal(report.quota.kind, 'quota');
  assert.equal(report.quota.scope, 'general-account');
  assert.equal(report.quota.retryAt, '2026-10-24T00:00:00.000Z');
  assert.ok(!/private_server_name|accountId|do-not-return|email/.test(JSON.stringify(report)));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.timeoutMs <= 10000 && c.maxOutputBytes <= 262144));
});
test('failed, malformed or changing MCP isolation prevents even a metadata app-server probe', async () => {
  for (const second of [
    [{ name: 'original', enabled: true }],
    [
      { name: 'original', enabled: false },
      { name: 'new_server', enabled: false },
    ],
    { not: 'an array' },
    [{ name: 'bad.name', enabled: false }],
  ]) {
    let probes = 0,
      quotaCalls = 0;
    const execute = async request =>
      request.command.at(-1) === '--version'
        ? pass('codex-cli 0.163.0-alpha.11')
        : pass(JSON.stringify(++probes === 1 ? [{ name: 'original', enabled: true }] : second));
    const report = await inspectAgent(
      { adapter: 'codex', root },
      {
        execute,
        inspectLimits: async () => {
          quotaCalls++;
          throw Error('must not run');
        },
      },
    );
    assert.equal(report.isolationVerified, false);
    assert.equal(report.quota.kind, 'unknown');
    assert.equal(quotaCalls, 0);
  }
});
test('Claude version metadata never guesses readiness, authentication or a quota reset', async () => {
  for (const [version, compatible, scope] of [
    ['2.1.302 (Claude Code)', true, 'session_cumulative'],
    ['Claude Code 2.1.260', true, 'call'],
    ['2.1.247 (Claude Code)', false, null],
  ]) {
    const calls = [];
    let quotaCalls = 0;
    const report = await inspectAgent(
      { adapter: 'claude', root },
      {
        execute: async request => {
          calls.push(request.command);
          return pass(version);
        },
        inspectLimits: async () => {
          quotaCalls++;
        },
      },
    );
    assert.deepEqual(calls, [['claude', '--version']]);
    assert.equal(quotaCalls, 0);
    assert.equal(report.minimumVersionSatisfied, compatible);
    assert.equal(report.usageScope, scope);
    assert.equal(report.quota.kind, 'unknown');
    assert.equal(report.quota.retryAt, null);
    assert.equal(report.providerInvoked, false);
    assert.equal(report.taskStateModified, false);
  }
});
test('missing providers, malformed output and RPC failures remain bounded unknown observations', async () => {
  for (const execute of [
    async () => {
      throw Error('private path');
    },
    async () => pass('secret-value'),
    async () => ({ status: 'failed', output: 'codex-cli 0.163.0-alpha.11' }),
  ]) {
    const report = await inspectAgent(
      { adapter: 'codex', root },
      {
        execute,
        inspectLimits: async () => {
          throw Error('must not run');
        },
      },
    );
    assert.equal(report.installed, false);
    assert.equal(report.version, null);
    assert.equal(report.quota.kind, 'unknown');
    assert.ok(!JSON.stringify(report).includes('secret-value'));
    assert.ok(!JSON.stringify(report).includes('private path'));
  }
  const report = await inspectAgent(
    { adapter: 'codex', root },
    {
      execute: async request => pass(request.command.at(-1) === '--version' ? 'codex-cli 0.163.0-alpha.11' : '[]'),
      inspectLimits: async () => {
        throw Error('private RPC');
      },
    },
  );
  assert.equal(report.installed, true);
  assert.equal(report.quota.kind, 'unknown');
  assert.ok(!JSON.stringify(report).includes('private RPC'));
});
test('Antigravity diagnostics retain capability boundaries without model execution', async () => {
  let calls = 0;
  const report = await inspectAgent(
    { adapter: 'antigravity', root },
    {
      inspectAntigravity: async options => {
        calls++;
        assert.equal(options.root, root);
        return {
          adapter: 'antigravity',
          nativeExecution: false,
          installed: true,
          version: '1.2.5',
          blockers: ['Missing native isolation contract'],
        };
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(report.nativeExecution, false);
  assert.equal(report.providerInvoked, false);
  assert.equal(report.liveRecoveryTestedByDoctor, false);
  assert.equal(report.blockers.length, 1);
});
test('invalid requests and expired isolation deadlines do not spawn a provider', async () => {
  let calls = 0;
  const deps = {
    execute: async () => {
      calls++;
      throw Error('must not run');
    },
  };
  for (const options of [
    { root, adapter: 'antigravity-sdk' },
    { root, adapter: 'codex', timeoutMs: 0 },
    { root: 'relative', adapter: 'claude' },
  ])
    await assert.rejects(() => inspectAgent(options, deps));
  await assert.rejects(() => inspectCodexIsolation({ root, deadline: Date.now() - 1 }, deps));
  assert.equal(calls, 0);
});
