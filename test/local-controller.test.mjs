import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { ownCheckpoint } from '../scripts/lib/checkpoint-lock.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createLocalController } from '../scripts/lib/local-controller.mjs';
const config = {
  mode: 'adapter',
  project: { root: '/controlled/project', baseUrl: 'http://127.0.0.1:4173/' },
  goal: 'Check the actual panel.',
  areas: [{ id: 'home', label: 'Home', path: '/#overview' }],
  policy: { cleanPasses: 2, maxPasses: 3, maxCalls: 20, autoRepair: false },
};
async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-controller-'));
  let c;
  try {
    await fn({
      dir,
      make: async (extra = {}) => {
        c = await createLocalController({
          config,
          checkpoint: join(dir, 'state.json'),
          inspector: { inspect: async () => ({ findings: [] }), close: async () => {} },
          ...extra,
        });
        return c;
      },
    });
  } finally {
    if (c) await c.close();
    const p = resolve(dir);
    if (!p.startsWith(resolve(tmpdir()) + sep) || !p.split(sep).at(-1).startsWith('chalko-controller-'))
      throw Error('Unsafe cleanup');
    await rm(p, { recursive: true, force: true });
  }
}
test('starting a connected review executes its real inspector and completes two full passes', () =>
  fixture(async ({ make }) => {
    let checks = 0;
    const c = await make({
      inspector: {
        inspect: async () => {
          checks++;
          return { findings: [] };
        },
        close: async () => {},
      },
    });
    await c.action('start');
    await c.settled();
    assert.equal(c.snapshot().state.status, 'complete');
    assert.equal(c.snapshot().state.cleanPasses, 2);
    assert.equal(checks, 6);
  }));

const waitFor = async (predicate, timeout = 2500) => {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > end) throw Error('Timed out waiting for controller state');
    await new Promise(r => setTimeout(r, 5));
  }
};
const request = (id, name, args = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});
const value = response => JSON.parse(response.result.content[0].text);
test('pause finishes the current read but prevents another claim until resume', () =>
  fixture(async ({ make }) => {
    let finish;
    const gate = new Promise(r => (finish = r));
    let count = 0;
    const c = await make({
      inspector: {
        inspect: async () => {
          count++;
          if (count === 1) await gate;
          return { findings: [] };
        },
        close: async () => finish(),
      },
    });
    await c.action('start');
    await waitFor(() => count === 1);
    await c.action('pause');
    finish();
    await c.settled();
    assert.equal(c.snapshot().state.status, 'paused');
    assert.equal(c.snapshot().state.calls, 1);
    await c.action('resume');
    await c.settled();
    assert.equal(c.snapshot().state.status, 'complete');
  }));
test('quota resumes automatically after the deadline while user pause cancels retry', () =>
  fixture(async ({ make }) => {
    let count = 0;
    const c = await make({
      inspector: {
        inspect: async () =>
          ++count === 1
            ? { error: { code: 'quota_exceeded', retryAt: new Date(Date.now() + 100).toISOString() } }
            : { findings: [] },
        close: async () => {},
      },
    });
    await c.action('start');
    await waitFor(() => c.snapshot().state.status === 'waiting_limit');
    const retry = Date.parse(c.snapshot().state.retryAt);
    assert.equal(count, 1);
    await waitFor(() => c.snapshot().state.status === 'complete');
    assert.ok(Date.now() >= retry);
    assert.equal(count, 7);
  }));
test('user pause persists during a quota wait', () =>
  fixture(async ({ make }) => {
    let count = 0;
    let time = Date.now();
    const c = await make({
      now: () => time,
      inspector: {
        inspect: async () => {
          count++;
          return { error: { code: 'quota_exceeded', retryAt: new Date(time + 60).toISOString() } };
        },
        close: async () => {},
      },
    });
    await c.action('start');
    await waitFor(() => {
      const snapshot = c.snapshot();
      return snapshot.state.status === 'waiting_limit' && snapshot.worker.status === 'waiting_limit';
    });
    // Keep the quota clock fixed until pause is committed, even if the runner stalls.
    await c.action('pause');
    time += 90;
    await new Promise(r => setTimeout(r, 90));
    assert.equal(count, 1);
    assert.equal(c.snapshot().state.status, 'paused');
  }));
test('clients cannot claim or report work owned by a different harness', () =>
  fixture(async ({ make }) => {
    const c = await make(),
      job = value(await c.rpc(request(1, 'claim_review_job'), 'client-a')).job;
    assert.equal((await c.rpc(request(2, 'claim_review_job'), 'client-b')).result.isError, true);
    assert.equal(
      (await c.rpc(request(3, 'report_review_result', { jobId: job.id, result: { findings: [] } }), 'client-b')).result
        .isError,
      true,
    );
    assert.equal(c.snapshot().state.jobs[0].status, 'running');
    await c.release('client-a');
    assert.equal(c.snapshot().state.jobs[0].status, 'pending');
    await c.action('start');
    await c.settled();
    assert.equal(c.snapshot().state.status, 'complete');
  }));
test('a second controller cannot own the checkpoint and a changed target is rejected', () =>
  fixture(async ({ dir, make }) => {
    const c = await make(),
      checkpoint = join(dir, 'state.json'),
      inspector = { inspect: async () => ({ findings: [] }), close: async () => {} };
    await assert.rejects(createLocalController({ config, checkpoint, inspector }), /already owned/);
    await c.close();
    await assert.rejects(
      createLocalController({ config: { ...config, goal: 'Changed scope' }, checkpoint, inspector }),
      /scope differs/i,
    );
  }));
test('a restarted controller resumes armed quota work without a new start command', () =>
  fixture(async ({ make }) => {
    const first = await make({
      inspector: {
        inspect: async () => ({ error: { code: 'quota_exceeded', retryAt: new Date(Date.now() + 80).toISOString() } }),
        close: async () => {},
      },
    });
    await first.action('start');
    await waitFor(() => first.snapshot().state.status === 'waiting_limit');
    await first.close();
    const resumed = await make();
    resumed.activate();
    await waitFor(() => resumed.snapshot().state.status === 'complete');
    assert.equal(resumed.snapshot().state.cleanPasses, 2);
  }));
test('a browser failure leaves blocked coverage and cannot become a clean result', () =>
  fixture(async ({ make }) => {
    const c = await make({
      inspector: {
        inspect: async () => {
          throw Error('Cannot open browser');
        },
        close: async () => {},
      },
    });
    await c.action('start');
    await c.settled();
    assert.equal(c.snapshot().state.status, 'partial');
    assert.equal(c.snapshot().state.cleanPasses, 0);
  }));
test('a native MCP pause clears persisted browser auto-resume intent', () =>
  fixture(async ({ dir, make }) => {
    const c = await make({
      inspector: {
        inspect: async () => ({ error: { code: 'quota_exceeded', retryAt: new Date(Date.now() + 200).toISOString() } }),
        close: async () => {},
      },
    });
    await c.action('start');
    await waitFor(() => c.snapshot().state.status === 'waiting_limit');
    await c.rpc(request(9, 'set_review_paused', { paused: true }), 'native');
    assert.equal(c.snapshot().state.status, 'paused');
    assert.equal(JSON.parse(await readFile(join(dir, 'state.json.control.json'), 'utf8')).armed, false);
    await new Promise(r => setTimeout(r, 220));
    assert.equal(c.snapshot().state.calls, 1);
  }));
test('standalone MCP and runner processes refuse a checkpoint owned by the live controller', () =>
  fixture(async ({ dir, make }) => {
    await make();
    const configPath = join(dir, 'scope.json');
    await writeFile(configPath, JSON.stringify(config));
    for (const entry of [['scripts/mcp-server.mjs'], ['scripts/chalko.mjs', 'mcp'], ['scripts/runner.mjs']]) {
      const child = spawnSync(
        process.execPath,
        [...entry, '--config', configPath, '--state', join(dir, 'state.json')],
        {
          input: '',
          encoding: 'utf8',
          windowsHide: true,
          timeout: 5000,
        },
      );
      assert.equal(child.status, 1, 'A second writer must fail before touching the live checkpoint.');
      assert.match(child.stderr, /already owned/);
    }
  }));
test('a released lock cannot remove a newer owner in the same process', () =>
  fixture(async ({ dir }) => {
    const path = join(dir, 'ownership.json'),
      releaseOld = await ownCheckpoint(path);
    await releaseOld();
    const releaseNew = await ownCheckpoint(path);
    await releaseOld();
    await assert.rejects(ownCheckpoint(path), /already owned/);
    await releaseNew();
  }));
test('explicit repair opt-in clears the authorization wait and hands repairs to the harness', () =>
  fixture(async ({ make }) => {
    const finding = {
      key: 'observed',
      title: 'Observed issue',
      severity: 'medium',
      expected: 'A',
      actual: 'B',
      evidence: ['Controlled observation'],
      reproduction: ['Open the controlled page'],
    };
    const first = await make({
      inspector: {
        inspect: async job =>
          job.kind === 'scan'
            ? { findings: job.category === 'functionality' ? [finding] : [] }
            : { confirmed: true, reason: 'Reproduced' },
        close: async () => {},
      },
    });
    await first.action('start');
    await first.settled();
    assert.equal(first.snapshot().state.status, 'awaiting_decision');
    await first.close();
    const next = await make({ config: { ...config, policy: { ...config.policy, autoRepair: true } } });
    assert.equal(next.snapshot().state.reasonKey, null);
    const work = value(await next.rpc(request(11, 'claim_review_job'), 'coding-harness'));
    assert.equal(work.job.kind, 'repair');
  }));

test('the shared controller persists user pause after its owner reports a late quota', () =>
  fixture(async ({ dir, make }) => {
    let clock = 100000;
    const c = await make({ now: () => clock }),
      job = value(await c.rpc(request(1, 'claim_review_job'), 'client')).job;
    await c.action('pause');
    await c.rpc(
      request(2, 'report_review_quota', { jobId: job.id, retryAt: new Date(160000).toISOString() }),
      'client',
    );
    clock = 170000;
    assert.equal(c.snapshot().state.status, 'paused');
    assert.equal(value(await c.rpc(request(3, 'claim_review_job'), 'client')).job, null);
    assert.equal(c.snapshot().state.calls, 1);
    assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).status, 'paused');
    assert.equal(JSON.parse(await readFile(join(dir, 'state.json.control.json'), 'utf8')).armed, false);
  }));
test('a failed save leaves no tentative claim behind, and a closed controller refuses every mutation', () =>
  fixture(async ({ dir, make }) => {
    const c = await make();
    const { mkdir: md, rename: mv } = await import('node:fs/promises');
    const checkpoint = join(dir, 'state.json');
    await mv(checkpoint, checkpoint + '.moved');
    await md(checkpoint);
    const failed = await c.rpc(request(1, 'claim_review_job'), 'client-a');
    assert.ok(failed.error || failed.result?.isError, 'save failure is reported');
    assert.ok(
      c.snapshot().state.jobs.every(j => j.status !== 'running'),
      'no tentative claim survives a failed save',
    );
    await rm(checkpoint, { recursive: true });
    await mv(checkpoint + '.moved', checkpoint);
    assert.equal(value(await c.rpc(request(2, 'claim_review_job'), 'client-a')).job.status, 'running');
    const first = c.close(),
      second = c.close();
    assert.equal(first, second);
    await first;
    assert.equal(c.snapshot().connected, false);
    const refused = await c.rpc(request(3, 'claim_review_job'), 'client-b');
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /closed/);
    await assert.rejects(c.action('start'), /closed/);
    await assert.rejects(c.release('client-a'), /closed/);
  }));
