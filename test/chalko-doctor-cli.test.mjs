import test from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../scripts/chalko.mjs';

test('doctor routes an explicit provider without starting or replacing a task', async t => {
  const outputs = [];
  t.mock.method(console, 'log', value => outputs.push(JSON.parse(value)));
  const requests = [];
  const inspect = async options => {
    requests.push(options);
    return { adapter: options.adapter, providerInvoked: false, quota: { kind: 'unknown' } };
  };
  assert.equal(await main(['doctor', '.', '--agent', 'codex', '--json'], { inspectAgent: inspect }), 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].adapter, 'codex');
  assert.equal(outputs[0].adapter, 'codex');
  assert.equal(outputs[0].providerInvoked, false);
  assert.equal(await main(['doctor', '.'], { inspectAgent: inspect }), 0);
  assert.equal(requests[1].adapter, 'antigravity');
  for (const args of [
    ['--agent', 'invalid'],
    ['--agent', 'antigravity-sdk'],
    ['--model', 'some-model'],
    ['--trust-checks'],
    ['--watch'],
  ])
    await assert.rejects(() => main(['doctor', '.', ...args], { inspectAgent: inspect }));
  assert.equal(requests.length, 2);
});
