import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { runAgent } from '../scripts/chalko/agents.mjs';
const root = process.cwd(),
  sid = '12345678-1234-4234-8234-123456789abc';
const result = events => events.map(e => JSON.stringify(e)).join('\n') + '\n';
function provider(events, { classification = { kind: 'ready', source: 'codex_app_server' }, code = 0 } = {}) {
  const seen = { calls: 0, probes: [] };
  return {
    seen,
    prepareLaunch: async command => command,
    inspectMcp: async () => ({ status: 'passed', output: '[]' }),
    inspectVersion: async () => ({ status: 'passed', output: '2.1.277 (Claude Code)' }),
    inspectLimits: async options => {
      seen.probes.push(options);
      return { status: 'read', classification };
    },
    spawn: () => {
      seen.calls++;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(c, e, done) {
          done();
        },
      });
      child.kill = () => true;
      child.stdin.on('finish', () =>
        queueMicrotask(() => {
          child.stdout.end(result(events));
          child.emit('close', code, null);
        }),
      );
      return child;
    },
  };
}
test('Codex typed preflight quota never starts a model and preserves authoritative deadline', async () => {
  const retryAt = '2027-01-01T00:00:00.000Z',
    fake = provider([], {
      classification: { kind: 'quota', source: 'codex_app_server', reason: 'usage_limit_reached', retryAt },
    });
  const stopped = await runAgent({ adapter: 'codex', root, prompt: 'Review' }, fake);
  assert.equal(stopped.status, 'quota');
  assert.equal(stopped.retryAt, retryAt);
  assert.equal(stopped.providerInvoked, false);
  assert.equal(fake.seen.calls, 0);
  assert.equal(fake.seen.probes[0].limitId, 'codex');
  assert.ok(fake.seen.probes[0].isolationArgs.includes('hooks'));
  fake.inspectLimits = async () => ({ status: 'read', classification: { kind: 'ready', source: 'codex_app_server' } });
  const ready = await runAgent(
    { adapter: 'codex', root, prompt: 'Review' },
    provider([{ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }]),
  );
  assert.equal(ready.status, 'completed');
});
test('provider-attributed requested-model quota is not hidden by a general bucket selection', async () => {
  const fake = provider([]);
  fake.inspectLimits = async () => ({
    status: 'read',
    classification: { kind: 'unknown', reason: 'ordinary_usage_denied' },
    snapshot: {
      ordinaryUsageAllowed: false,
      rateLimitsByLimitId: {
        codex: { limitId: 'codex', primary: { usedPercent: 20, resetsAt: 1794000000 } },
        astra: {
          limitId: 'astra',
          normalModelSlug: 'gpt-6-astra',
          rateLimitReachedType: 'rate_limit_reached',
          primary: { usedPercent: 100, resetsAt: 1794000000 },
        },
      },
    },
  });
  const r = await runAgent({ adapter: 'codex', root, prompt: 'Review', model: 'gpt-6-astra' }, fake);
  assert.equal(r.status, 'quota');
  assert.equal(r.quotaEvidence.model, 'gpt-6-astra');
  assert.equal(fake.seen.calls, 0);
});
test('Codex billing and unavailable recovery metadata fail closed without a model call', async () => {
  for (const kind of ['billing', 'unknown']) {
    const fake = provider([], { classification: { kind, source: 'codex_app_server', reason: 'test_' + kind } });
    const r = await runAgent({ adapter: 'codex', root, prompt: 'Review' }, fake);
    assert.equal(r.status, 'blocked');
    assert.equal(r.providerInvoked, false);
    assert.equal(fake.seen.calls, 0);
  }
});
test('Codex generic execution failure becomes quota only after fresh authoritative metadata', async () => {
  const fake = provider([{ type: 'turn.failed', error: { message: 'not a typed quota contract' } }], { code: 1 });
  let probes = 0;
  fake.inspectLimits = async () => ({
    status: 'read',
    classification:
      ++probes === 1
        ? { kind: 'ready' }
        : {
            kind: 'quota',
            reason: 'usage_limit_reached',
            source: 'codex_app_server',
            retryAt: '2027-01-01T00:00:00.000Z',
          },
  });
  const r = await runAgent({ adapter: 'codex', root, prompt: 'Review' }, fake);
  assert.equal(r.status, 'quota');
  assert.equal(probes, 2);
  assert.equal(r.providerInvoked, true);
});
test('Claude warning does not stop; rejected event keeps reset; billing overrides prior quota', async () => {
  const completed = {
    type: 'result',
    subtype: 'success',
    session_id: sid,
    result: '{}',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
  const warning = await runAgent(
    { adapter: 'claude', root, prompt: 'Review' },
    provider([{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } }, completed]),
  );
  assert.equal(warning.status, 'completed');
  const rejected = {
    type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1794000000 },
  };
  const quota = await runAgent({ adapter: 'claude', root, prompt: 'Review' }, provider([rejected], { code: 1 }));
  assert.equal(quota.status, 'quota');
  assert.equal(quota.retryAt, new Date(1794000000000).toISOString());
  const billing = await runAgent(
    { adapter: 'claude', root, prompt: 'Review' },
    provider([rejected, { type: 'assistant', error: 'billing_error' }], { code: 1 }),
  );
  assert.equal(billing.status, 'blocked');
  assert.equal(billing.reason, 'billing_error');
});
