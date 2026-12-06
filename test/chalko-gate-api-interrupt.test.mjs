import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { withProcessSignal } from '../scripts/chalko/process.mjs';

test('an interrupted API gate cancels the active request and blocks later dispatch', async () => {
  const controller = new AbortController(),
    signal = controller.signal;
  const request = { adapter: 'api', model: 'example/model', prompt: 'Review the source', readOnly: true };
  let requests = 0;
  const deps = {
    env: { CHALKO_API_BASE_URL: 'http://127.0.0.1:8312' },
    fetchApi: async (_url, { signal: requestSignal }) => {
      requests++;
      controller.abort();
      assert.equal(requestSignal.aborted, true);
      throw requestSignal.reason;
    },
  };
  const first = await withProcessSignal(signal, () => runAgent(request, deps));
  assert.equal(first.reason, 'api_timeout_or_cancelled');
  assert.equal(first.providerInvoked, true);
  const next = await withProcessSignal(signal, () => runAgent(request, deps));
  assert.equal(next.reason, 'api_cancelled_before_dispatch');
  assert.equal(next.providerInvoked, false);
  assert.equal(requests, 1);
});
