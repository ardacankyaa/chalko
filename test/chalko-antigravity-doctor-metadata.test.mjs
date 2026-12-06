import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectAgent } from '../scripts/chalko/doctor.mjs';
const zero = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
const base = { status: 'SUCCESS', conversation_id: '', response: '', num_turns: 0, usage: zero };
test('Antigravity doctor shows native shared quota metadata while retaining the isolation and recovery blockers', async () => {
  const commands = [],
    reset = new Date(Date.now() + 3600000).toISOString();
  const execute = async r => {
    commands.push(r.command);
    return {
      status: 'passed',
      output: r.command.includes('--version')
        ? '1.4.7'
        : JSON.stringify({
            ...base,
            command: r.command.includes('/help')
              ? { name: 'help', data: { commands: [{ name: 'usage' }] } }
              : {
                  name: 'usage',
                  data: {
                    groups: [
                      {
                        name: 'Claude and GPT models',
                        buckets: [
                          {
                            id: '3p-weekly',
                            name: 'Weekly',
                            window: 'weekly',
                            remaining_fraction: 1,
                            reset_time: reset,
                          },
                          { id: '3p-5h', name: 'Five hour', window: '5h', remaining_fraction: 1, reset_time: reset },
                        ],
                      },
                    ],
                  },
                },
          }),
    };
  };
  const report = await inspectAgent(
    { adapter: 'antigravity', root: process.cwd(), model: 'claude-opus-5-5-medium' },
    { execute, inspectAntigravity: async () => ({ installed: true, version: '1.4.7', nativeExecution: false }) },
  );
  assert.equal(report.quotaMetadata.observed, true);
  assert.equal(report.quota.kind, 'ready');
  assert.equal(report.quota.scope, 'shared-model-family');
  assert.equal(report.quota.ordinaryUsageAllowed, null);
  assert.equal(report.nativeExecution, false);
  assert.equal(report.liveRecoveryTestedByDoctor, false);
  assert.equal(report.providerInvoked, false);
  assert.equal(commands.length, 4);
});
test('Antigravity doctor gives the documented 1.5.3 read-only quota path enough time without extending a caller deadline', async () => {
  const requested = [],
    commands = [],
    reset = new Date(Date.now() + 7 * 86400000).toISOString(),
    shortReset = new Date(Date.now() + 3600000).toISOString();
  const receipt = {
    ...base,
    command: {
      name: 'usage',
      data: {
        description: '',
        groups: [
          {
            name: 'Gemini Models',
            description: '',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: reset,
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 1,
                reset_time: shortReset,
              },
            ],
          },
        ],
      },
    },
  };
  const execute = async request => {
    commands.push(request);
    return { status: 'passed', output: request.command.includes('--version') ? '1.5.3' : JSON.stringify(receipt) };
  };
  const inspectAntigravity = async ({ timeoutMs }) => {
    requested.push(timeoutMs);
    return { installed: true, version: '1.5.3', nativeExecution: false };
  };
  const report = await inspectAgent(
    { adapter: 'antigravity', root: process.cwd(), model: 'gemini-3.8-flash-high' },
    { execute, inspectAntigravity },
  );
  assert.equal(requested[0], 60000);
  assert.equal(report.quotaMetadata.observed, true);
  assert.equal(report.quota.kind, 'ready');
  assert.deepEqual(
    commands.map(c => c.command.slice(1)),
    [['--version'], ['--print', '/usage', '--output-format', 'json', '--print-timeout', '30s'], ['--version']],
  );
  const usageCall = commands.find(c => c.command.includes('/usage'));
  assert.ok(usageCall.timeoutMs > 10000 && usageCall.timeoutMs <= 35000);
  commands.length = 0;
  await inspectAgent(
    { adapter: 'antigravity', root: process.cwd(), model: 'gemini-3.8-flash-high', timeoutMs: 1800 },
    { execute, inspectAntigravity },
  );
  assert.equal(requested[1], 1800);
  assert.ok(commands.every(c => c.timeoutMs <= 1800));
});
