import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { probeCodexLimits } from '../scripts/chalko/codex-limits.mjs';
const isolationArgs = [
  '--disable',
  'plugins',
  '--disable',
  'apps',
  '--disable',
  'hooks',
  '--config',
  'web_search="disabled"',
];
function server(replies) {
  const sent = [],
    spawns = [];
  const spawn = (file, args, options) => {
    spawns.push({ file, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      queueMicrotask(() => child.emit('close', 0));
      return true;
    };
    child.stdin = new Writable({
      write(chunk, encoding, done) {
        for (const line of String(chunk).trim().split('\n')) {
          const value = JSON.parse(line);
          sent.push(value);
          const reply = replies(value);
          if (reply !== undefined)
            queueMicrotask(() => child.stdout.write(typeof reply === 'string' ? reply : JSON.stringify(reply) + '\n'));
        }
        done();
      },
    });
    return child;
  };
  return { spawn, sent, spawns, resolveProgram: async value => value, prepareLaunch: async command => command };
}
const quota = {
  ordinaryUsageAllowed: false,
  accountId: 'PRIVATE-ACCOUNT',
  rateLimits: {
    limitId: 'codex',
    normalModelSlug: 'model-a',
    primary: { usedPercent: 100, resetsAt: 2000000000 },
    rateLimitReachedType: 'rate_limit_reached',
    credits: { hasCredits: false, unlimited: false, balance: 'PRIVATE-BALANCE' },
  },
};
const reply = value =>
  value.id === 1
    ? { id: 1, result: { userAgent: 'codex/0.163.0-alpha.11', codexHome: 'PRIVATE-HOME' } }
    : value.id === 2
      ? { id: 2, result: quota }
      : undefined;
test('probe performs only initialize/initialized/read and returns a sanitized attributed reset', async () => {
  const fake = server(reply),
    r = await probeCodexLimits({ root: process.cwd(), isolationArgs, model: 'model-a' }, fake);
  assert.equal(r.status, 'read');
  assert.equal(r.classification.kind, 'quota');
  assert.equal(r.classification.retryAt, new Date(2000000000000).toISOString());
  assert.deepEqual(
    fake.sent.map(v => v.method),
    ['initialize', 'initialized', 'account/rateLimits/read'],
  );
  assert.equal(fake.sent[2].params.supportsLunaReserve, false);
  assert.equal(fake.sent[2].params.excludeResetCreditDetails, true);
  for (const secret of ['PRIVATE-ACCOUNT', 'PRIVATE-BALANCE', 'PRIVATE-HOME'])
    assert.ok(!JSON.stringify(r).includes(secret));
  assert.ok(fake.spawns[0].args.includes('app-server'));
  assert.equal(fake.spawns[0].options.shell, false);
});
test('unknown requested model never inherits an unrelated exhausted bucket', async () => {
  const fake = server(reply),
    r = await probeCodexLimits({ root: process.cwd(), isolationArgs, model: 'unmapped' }, fake);
  assert.equal(r.status, 'read');
  assert.equal(r.classification.kind, 'unknown');
});
test('RPC failures, unexpected server requests and malformed stdout remain unavailable', async () => {
  for (const response of [
    { id: 1, error: { code: -1, message: 'PRIVATE-ERROR' } },
    { id: 42, method: 'account/chatgptAuthTokens/refresh', params: { secret: 'PRIVATE' } },
    'not-json\n',
  ]) {
    const fake = server(value => (value.id === 1 ? response : undefined)),
      r = await probeCodexLimits({ root: process.cwd(), isolationArgs }, fake);
    assert.equal(r.status, 'unavailable');
    assert.ok(!JSON.stringify(r).includes('PRIVATE'));
  }
});
test('timeout/output limits settle without a model turn or retrying authentication', async () => {
  let fake = server(() => undefined),
    r = await probeCodexLimits({ root: process.cwd(), isolationArgs, timeoutMs: 20 }, fake);
  assert.equal(r.reason, 'timeout');
  fake = server(() => 'x'.repeat(2048) + '\n');
  r = await probeCodexLimits({ root: process.cwd(), isolationArgs, maxOutputBytes: 1024 }, fake);
  assert.equal(r.reason, 'output_limit');
  assert.ok(fake.sent.every(value => !value.method?.startsWith('turn/')));
});
test('unsafe or incomplete isolation arguments cannot accidentally invoke exec', async () => {
  for (const args of [[], ['exec', 'unsafe'], [...isolationArgs, '--config', 'web_search="live"']]) {
    const fake = server(reply),
      r = await probeCodexLimits({ root: process.cwd(), isolationArgs: args }, fake);
    assert.equal(r.status, 'unavailable');
    assert.equal(fake.spawns.length, 0);
  }
});
