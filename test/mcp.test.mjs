import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRun } from '../src/engine.mjs';
import { createBridge } from '../scripts/mcp-server.mjs';
const request = (id, name, args = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});
test('MCP bridge exposes next coverage without executing work or repeating claims', async () => {
  const state = createRun();
  let saves = 0;
  const handle = createBridge({
    state,
    save: async () => {
      saves++;
    },
  });
  const init = await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(init.result.capabilities.tools !== undefined, true);
  const claimed = JSON.parse((await handle(request(2, 'claim_review_job'))).result.content[0].text);
  assert.equal(claimed.job.kind, 'scan');
  assert.equal(state.calls, 1);
  assert.ok(saves > 0);
  const repeated = JSON.parse((await handle(request(3, 'claim_review_job'))).result.content[0].text);
  assert.equal(repeated.job.id, claimed.job.id);
  assert.equal(state.calls, 1);
  await handle(request(4, 'report_review_result', { jobId: claimed.job.id, result: { findings: [] } }));
  assert.equal(state.jobs[0].status, 'done');
  assert.equal(state.jobs[1].status, 'pending');
});
test('review bridge rejects inherited names and tools from other servers without a write', async () => {
  const state = createRun();
  const before = structuredClone(state);
  let writes = 0;
  const handle = createBridge({ state, save: async () => writes++ });
  for (const name of ['__proto__', 'constructor', 'toString', 'run_registered_checks', 'run_required_checks']) {
    const { result } = await handle(request(1, name));
    assert.equal(result.isError, true, name);
    assert.equal(result.content[0].text, 'Unknown review tool');
  }
  assert.equal(writes, 0);
  assert.deepEqual(state, before);
});

test('MCP bridge rejects invented job results without changing the ledger', async () => {
  const state = createRun();
  const response = await createBridge({ state })(
    request(1, 'report_review_result', { jobId: 'invented', result: { findings: [] } }),
  );
  assert.equal(response.result.isError, true);
  assert.equal(state.calls, 0);
});
test('a quota checkpoint through MCP does not claim more work before retry', async () => {
  const state = createRun();
  const now = 100000;
  const handle = createBridge({ state, now: () => now });
  const j = JSON.parse((await handle(request(1, 'claim_review_job'))).result.content[0].text).job;
  await handle(request(2, 'report_review_quota', { jobId: j.id, retryAt: new Date(now + 60000).toISOString() }));
  const result = JSON.parse((await handle(request(3, 'claim_review_job'))).result.content[0].text);
  assert.equal(result.job, null);
  assert.equal(state.calls, 1);
});

test('a late quota report cannot undo user pause, including after its reset deadline', async () => {
  const state = createRun({}, 100000);
  let time = 100000;
  const handle = createBridge({ state, now: () => time });
  const j = JSON.parse((await handle(request(1, 'claim_review_job'))).result.content[0].text).job;
  await handle(request(2, 'set_review_paused', { paused: true }));
  await handle(request(3, 'report_review_quota', { jobId: j.id, retryAt: new Date(160000).toISOString() }));
  assert.equal(state.status, 'paused');
  assert.equal(state.beforePause, 'waiting_limit');
  time = 170000;
  const result = JSON.parse((await handle(request(4, 'claim_review_job'))).result.content[0].text);
  assert.equal(result.job, null);
  assert.equal(state.calls, 1);
  await handle(request(5, 'set_review_paused', { paused: false }));
  const resumed = JSON.parse((await handle(request(6, 'claim_review_job'))).result.content[0].text);
  assert.equal(resumed.job.id, j.id);
});
test('repeated pause keeps the provider wait when explicit resume happens before reset', async () => {
  const state = createRun({}, 100000);
  let time = 100000;
  const handle = createBridge({ state, now: () => time }),
    j = JSON.parse((await handle(request(1, 'claim_review_job'))).result.content[0].text).job;
  await handle(request(2, 'report_review_quota', { jobId: j.id, retryAt: new Date(160000).toISOString() }));
  await handle(request(3, 'set_review_paused', { paused: true }));
  await handle(request(4, 'set_review_paused', { paused: true }));
  await handle(request(5, 'set_review_paused', { paused: false }));
  assert.equal(state.status, 'waiting_limit');
  assert.equal(JSON.parse((await handle(request(6, 'claim_review_job'))).result.content[0].text).job, null);
  time = 160001;
  assert.equal(JSON.parse((await handle(request(7, 'claim_review_job'))).result.content[0].text).job.id, j.id);
});
test('failed persistence rolls back in-memory state so get_review_state and later writes stay clean', async () => {
  const state = createRun({}, 100000);
  let failSave = true;
  const persisted = [];
  const handle = createBridge({
    state,
    now: () => 100000,
    save: async s => {
      if (failSave) throw Error('disk full');
      persisted.push(structuredClone(s));
    },
  });
  const pausedRes = await handle(request(1, 'set_review_paused', { paused: true }));
  assert.equal(pausedRes.result.isError, true);
  assert.match(pausedRes.result.content[0].text, /disk full/);
  const afterPauseFail = JSON.parse((await handle(request(2, 'get_review_state'))).result.content[0].text);
  assert.equal(afterPauseFail.status, 'active');

  const claimFail = await handle(request(3, 'claim_review_job'));
  assert.equal(claimFail.result.isError, true);
  assert.equal(state.calls, 0);
  assert.equal(state.jobs[0].status, 'pending');

  failSave = false;
  const claimOk = await handle(request(4, 'claim_review_job'));
  assert.equal(claimOk.result.isError, undefined);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].status, 'active');
  assert.equal(persisted[0].calls, 1);
});

test('tools/list describes effects on the local review ledger, including repeatable pause and read', async () => {
  const state = createRun();
  let writes = 0;
  const handle = createBridge({
    state,
    save: async () => {
      writes++;
    },
  });
  const { result } = await handle({ id: 1, method: 'tools/list' });
  const expected = {
    get_review_state: [true, false, true],
    claim_review_job: [false, true, false],
    report_review_result: [false, true, false],
    report_review_quota: [false, true, false],
    set_review_paused: [false, true, true],
  };
  assert.deepEqual(result.tools.map(t => t.name).sort(), Object.keys(expected).sort());
  for (const { name, annotations } of result.tools) {
    const [readOnlyHint, destructiveHint, idempotentHint] = expected[name];
    assert.deepEqual(annotations, { readOnlyHint, destructiveHint, idempotentHint, openWorldHint: false });
  }
  await handle(request(2, 'get_review_state'));
  assert.equal(writes, 0);
  await handle(request(3, 'set_review_paused', { paused: true }));
  assert.equal(state.status, 'paused');
  const paused = structuredClone(state);
  await handle(request(4, 'set_review_paused', { paused: true }));
  assert.deepEqual(state, paused);
});

test('standalone benchmark server declares the fixed local check and its call limit', () => {
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const response = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../qa/bench/product-check-server.mjs', import.meta.url)), process.cwd()],
    { input: request + '\n', encoding: 'utf8', timeout: 15000 },
  );
  const { tools } = JSON.parse(response).result;
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'run_registered_checks');
  assert.deepEqual(tools[0].annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  });
});
