import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { priorVerdicts } from './support/prior-verdicts.mjs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { apiEndpoint } from '../scripts/chalko/api-agent.mjs';
import { createTask, loadTask, runTask, saveTask } from '../scripts/chalko/harness.mjs';
import { stopSupervisor, supervisorStatus } from '../scripts/chalko/supervisor.mjs';

const cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
const json = (payload, options) => new Response(JSON.stringify(payload), options);
test('API transport keeps credentials scoped to the configured HTTPS endpoint and fails closed on billing or unknown retry times', async () => {
  const options = { adapter: 'api', model: 'provider/model', prompt: 'Review only the supplied files', readOnly: true };
  const env = {
    CHALKO_API_BASE_URL: 'https://example.invalid/v1',
    CHALKO_API_KEY: 'dummy-test-key',
    DEEPSEEK_API_KEY: 'not-for-this-host',
  };
  let requests = 0;
  const response = async (url, request) => {
    requests++;
    assert.equal(url, 'https://example.invalid/v1/chat/completions');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, 'Bearer dummy-test-key');
    assert.equal(JSON.parse(request.body).model, options.model);
    assert.equal(JSON.parse(request.body).tools, undefined);
    return json(
      { error: { code: 429, type: 'insufficient_quota' } },
      { status: 429, headers: { 'Retry-After': '30' } },
    );
  };
  const billing = await runAgent(options, { fetchApi: response, env });
  assert.equal(billing.reason, 'api_billing_or_credit_limit');
  assert.equal(billing.providerInvoked, false);
  assert.equal(requests, 1);
  const dated = await runAgent(options, {
    env,
    now: () => 100000,
    fetchApi: async () =>
      json({ error: { type: 'rate_limit_error' } }, { status: 429, headers: { 'Retry-After': '30' } }),
  });
  assert.equal(dated.status, 'quota');
  assert.equal(dated.reason, 'api_rate_limit');
  assert.equal(dated.retryAt, new Date(130000).toISOString());
  assert.equal(dated.providerInvoked, false);
  const unknown = await runAgent(options, { fetchApi: async () => json({ error: {} }, { status: 429 }), env });
  assert.equal(unknown.status, 'blocked');
  assert.equal(unknown.reason, 'api_rate_limit_without_retry_deadline');
  const denied = await runAgent({ ...options, readOnly: false }, { fetchApi: response, env });
  assert.equal(denied.providerInvoked, false);
  const changed = await runAgent(
    { ...options, apiEndpoint: 'https://previous.invalid/v1' },
    { fetchApi: response, env },
  );
  assert.equal(changed.reason, 'api_endpoint_changed_start_new_task');
  const savedEndpoint = 'https://previous.invalid/v1';
  for (const live of [
    { CHALKO_API_KEY: 'dummy-test-key' },
    { CHALKO_API_BASE_URL: '', CHALKO_API_KEY: 'dummy-test-key' },
  ]) {
    const detached = await runAgent({ ...options, apiEndpoint: savedEndpoint }, { fetchApi: response, env: live });
    assert.equal(detached.reason, 'api_endpoint_changed_start_new_task');
    assert.equal(detached.providerInvoked, false);
  }
  const defaultEndpoint = await runAgent(
    { ...options, apiEndpoint: 'https://api.deepseek.com/chat/completions' },
    {
      env: { DEEPSEEK_API_KEY: 'default-test-key' },
      fetchApi: async (url, request) => {
        assert.equal(url, 'https://api.deepseek.com/chat/completions');
        assert.equal(request.headers.Authorization, 'Bearer default-test-key');
        return json({ error: { code: 'insufficient_balance' } }, { status: 402 });
      },
    },
  );
  assert.equal(defaultEndpoint.reason, 'api_billing_or_credit_limit');
  assert.equal(requests, 1);
  assert.throws(() => apiEndpoint('https://user:secret@example.invalid/v1'));
  assert.throws(() => apiEndpoint('http://example.invalid/v1'));
});

test('known headerless throttles persist a bounded backoff across task reloads', async t => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-api-test-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    if (!isAbsolute(rel) && rel.startsWith('chalko-api-test-') && !rel.includes(sep))
      await rm(actual, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  const endpoint = 'https://api.deepseek.com/chat/completions';
  let state = await createTask(root, 'audit', {
    adapter: 'api',
    apiEndpoint: endpoint,
    models: { standard: { model: 'fixture-model' } },
    concurrency: 1,
  });
  const id = state.id,
    delays = [5000, 15000, 45000];
  let requests = 0;
  const dependencies = {
    invokeAgent: options =>
      runAgent(options, {
        env: { CHALKO_API_KEY: 'local-test-only' },
        fetchApi: async url => {
          assert.equal(url, endpoint);
          requests++;
          return json({ error: { type: 'throttle' } }, { status: 429 });
        },
      }),
  };
  for (const [index, delay] of delays.entries()) {
    const before = Date.now();
    await runTask(state, dependencies);
    state = await loadTask(root);
    assert.equal(state.status, 'waiting_limit');
    assert.equal(state.id, id);
    assert.equal(state.apiThrottleRetries, index + 1);
    assert.ok(Date.parse(state.retryAt) >= before + delay);
    await runTask(state, dependencies);
    assert.equal(requests, index + 1, 'no dispatch before the saved deadline');
    state.retryAt = new Date(0).toISOString();
    await saveTask(state);
    state = await loadTask(root);
  }
  await runTask(state, dependencies);
  state = await loadTask(root);
  assert.equal(state.status, 'blocked');
  assert.equal(state.stopReason, 'api_throttle_retry_budget_reached');
  assert.equal(requests, 4);
  assert.equal(state.calls, 0);
  assert.equal(state.usage.unknownCalls, 0);
});
test('dated API Retry-After waits have a bounded recovery episode across task reloads', async t => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-api-test-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    if (!isAbsolute(rel) && rel.startsWith('chalko-api-test-') && !rel.includes(sep))
      await rm(actual, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  const endpoint = 'https://api.deepseek.com/chat/completions';
  let state = await createTask(root, 'audit', {
    adapter: 'api',
    apiEndpoint: endpoint,
    models: { standard: { model: 'fixture-model' } },
    concurrency: 1,
  });
  const id = state.id;
  let requests = 0;
  const dependencies = {
    invokeAgent: options =>
      runAgent(options, {
        env: { CHALKO_API_KEY: 'local-test-only' },
        fetchApi: async url => {
          assert.equal(url, endpoint);
          requests++;
          return json({ error: { type: 'rate_limit_error' } }, { status: 429, headers: { 'Retry-After': '30' } });
        },
      }),
  };
  for (const attempt of [1, 2, 3]) {
    const before = Date.now();
    await runTask(state, dependencies);
    state = await loadTask(root);
    assert.equal(state.status, 'waiting_limit');
    assert.equal(state.id, id);
    assert.equal(state.apiThrottleRetries, attempt);
    assert.ok(Date.parse(state.retryAt) >= before + 30000, 'the provider Retry-After deadline remains authoritative');
    await runTask(state, dependencies);
    assert.equal(requests, attempt, 'no dispatch before the saved provider deadline');
    state.retryAt = new Date(0).toISOString();
    await saveTask(state);
    state = await loadTask(root);
  }
  await runTask(state, dependencies);
  state = await loadTask(root);
  assert.equal(state.status, 'blocked');
  assert.equal(state.stopReason, 'api_throttle_retry_budget_reached');
  assert.equal(requests, 4);
  assert.equal(state.calls, 0);
  assert.equal(state.usage.unknownCalls, 0);
});

test('a completed API call resets the throttle budget, so later throttles in the same task still wait', async t => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-api-test-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    if (!isAbsolute(rel) && rel.startsWith('chalko-api-test-') && !rel.includes(sep))
      await rm(actual, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  const endpoint = 'https://api.deepseek.com/chat/completions';
  let state = await createTask(root, 'audit', {
      adapter: 'api',
      apiEndpoint: endpoint,
      models: { standard: { model: 'fixture-model' } },
      concurrency: 1,
    }),
    requests = 0;
  const dependencies = {
    invokeAgent: options =>
      runAgent(options, {
        env: { CHALKO_API_KEY: 'local-test-only' },
        fetchApi: async (url, request) => {
          requests++;
          if (requests === 1) return json({ error: { type: 'throttle' } }, { status: 429 });
          const prompt = JSON.parse(request.body).messages[0].content,
            assigned = JSON.parse(prompt.split('Assigned paths: ')[1].split('\n')[0]);
          const review = {
            findings: [],
            reviewedFiles: assigned,
            reviewedCriteria: [],
            reviewedObjectives: ['source', 'architecture', 'security'],
            summary: 'Synthetic fixture',
          };
          return json({
            choices: [
              {
                finish_reason: 'stop',
                message: { content: JSON.stringify({ ...review, priorFindings: priorVerdicts(prompt, review) }) },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        },
      }),
  };
  await runTask(state, dependencies);
  state = await loadTask(root);
  assert.equal(state.apiThrottleRetries, 1, 'the first throttle waits');
  state.retryAt = new Date(0).toISOString();
  await saveTask(state);
  state = await loadTask(root);
  await runTask(state, dependencies);
  state = await loadTask(root);
  assert.equal(requests, 2);
  assert.notEqual(state.status, 'blocked', state.stopReason);
  assert.equal(state.apiThrottleRetries, undefined, 'the completed review ends the run of throttles');
});

test('parallel headerless API throttles consume one backoff per episode and preserve each route', async t => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-api-test-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    if (!isAbsolute(rel) && rel.startsWith('chalko-api-test-') && !rel.includes(sep))
      await rm(actual, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  let state = await createTask(root, 'audit', {
    adapter: 'api',
    apiEndpoint: 'https://api.deepseek.com/chat/completions',
    models: { standard: { model: 'fixture-model' } },
    reviewStrategy: 'independent',
    concurrency: 2,
  });
  let requests = 0;
  let releaseEpisode = null;
  let episodeArrived = 0;
  let episodeReady = null;
  const resetEpisodeBarrier = () => {
    episodeArrived = 0;
    episodeReady = new Promise(resolve => {
      releaseEpisode = resolve;
    });
  };
  resetEpisodeBarrier();
  const deps = {
    invokeAgent: options =>
      runAgent(options, {
        env: { CHALKO_API_KEY: 'fixture-only' },
        fetchApi: async () => {
          requests++;
          episodeArrived++;
          if (episodeArrived >= 2) releaseEpisode();
          else
            await Promise.race([
              episodeReady,
              new Promise((_, reject) => {
                const timer = setTimeout(() => reject(Error('Expected two concurrent API requests per episode')), 2000);
                timer.unref();
              }),
            ]);
          return json({ error: { type: 'throttle' } }, { status: 429 });
        },
      }),
  };
  for (const [index, delay] of [5000, 15000, 45000].entries()) {
    const before = Date.now();
    resetEpisodeBarrier();
    await runTask(state, deps);
    state = await loadTask(root);
    assert.equal(state.status, 'waiting_limit', state.stopReason);
    assert.equal(state.apiThrottleRetries, index + 1);
    assert.equal(requests, (index + 1) * 2);
    assert.equal(state.events.filter(event => event.type === 'api-throttle-backoff').length, index + 1);
    assert.ok(Date.parse(state.retryAt) >= before + delay);
    const routes = state.reviewJobs.map(job => job.quotaRoute);
    assert.equal(routes.length, 2);
    assert.ok(routes.every(route => route?.model === 'fixture-model'));
    state.retryAt = new Date(0).toISOString();
    await saveTask(state);
    state = await loadTask(root);
  }
  resetEpisodeBarrier();
  await runTask(state, deps);
  assert.equal(requests, 8);
  assert.equal(state.status, 'blocked');
  assert.equal(state.stopReason, 'api_throttle_retry_budget_reached');
  assert.equal(state.calls, 0);
  assert.equal(state.usage.unknownCalls, 0);
});
test('a late queued API job after a throttle wait does not dispatch a new request', async t => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-api-test-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    if (!isAbsolute(rel) && rel.startsWith('chalko-api-test-') && !rel.includes(sep))
      await rm(actual, { recursive: true, force: true });
  });
  for (let i = 0; i < 13; i++) await writeFile(join(root, 'f' + i + '.mjs'), 'export const v' + i + ' = ' + i + ';\n');
  const state = await createTask(root, 'audit', {
    adapter: 'api',
    apiEndpoint: 'https://api.deepseek.com/chat/completions',
    models: { standard: { model: 'fixture-model' } },
    reviewStrategy: 'independent',
    concurrency: 2,
    maxTokens: 100000,
  });
  assert.ok(
    state.reviewJobs.length >= 3,
    'needs at least 3 queued scopes so a late job stays queued behind concurrency 2',
  );
  let requests = 0;
  await runTask(state, {
    invokeAgent: options =>
      runAgent(options, {
        env: { CHALKO_API_KEY: 'fixture-only' },
        fetchApi: async () => {
          requests++;
          return json({ error: { type: 'throttle' } }, { status: 429 });
        },
      }),
  });
  const saved = await loadTask(root);
  assert.equal(saved.status, 'waiting_limit');
  assert.equal(saved.apiThrottleRetries, 1);
  assert.ok(requests <= 2, 'queued scopes beyond concurrency 2 must not dispatch after waiting_limit: ' + requests);
});
test('a parallel successful API call preserves a newer throttle wait', async t => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-api-test-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    if (!isAbsolute(rel) && rel.startsWith('chalko-api-test-') && !rel.includes(sep))
      await rm(actual, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'api',
    apiEndpoint: 'https://api.deepseek.com/chat/completions',
    models: { standard: { model: 'fixture-model' } },
    reviewStrategy: 'independent',
    concurrency: 2,
  });
  let calls = 0,
    ready;
  const bothStarted = new Promise(resolve => {
    ready = resolve;
  });
  const next = () => new Promise(resolve => setTimeout(resolve, 5));
  await runTask(state, {
    invokeAgent: async () => {
      const call = ++calls;
      if (call === 2) ready();
      if (call === 1) {
        await Promise.race([
          bothStarted,
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(Error('Expected two concurrent API jobs')), 2000);
            timer.unref();
          }),
        ]);
        return { status: 'quota', reason: 'api_throttle_backoff', providerInvoked: false };
      }
      const deadline = Date.now() + 2000;
      while (!state.retryAt && Date.now() < deadline) await next();
      assert.ok(state.retryAt, 'the first job scheduled its retry before the second finished');
      return { status: 'completed', text: '{}', providerInvoked: true, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  const saved = await loadTask(root);
  assert.equal(calls, 2);
  assert.equal(saved.status, 'waiting_limit');
  assert.equal(saved.apiThrottleRetries, 1);
});
test('the detached API supervisor resumes a loopback rate limit and the CLI verifies a bounded local repair', async t => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-api-test-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    await stopSupervisor(root).catch(() => {});
    if (!isAbsolute(rel) && rel.startsWith('chalko-api-test-') && !rel.includes(sep))
      await rm(actual, { recursive: true, force: true });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'checks/validate.mjs'),
    'import {value} from "../main.mjs"; process.exitCode=value===42?0:1;\n',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'validate', command: [process.execPath, 'checks/validate.mjs'] }] }),
  );
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ url: request.url, authorization: request.headers.authorization, body });
      response.setHeader('Content-Type', 'application/json');
      if (requests.length === 1) {
        response.writeHead(429, { 'Retry-After': '1' });
        response.end(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }));
        return;
      }
      const prompt = body.messages[0].content,
        source = await readFile(join(root, 'main.mjs'), 'utf8');
      let content;
      if (prompt.includes('Allowed edit paths: ')) {
        content = JSON.stringify({
          edits: [
            {
              path: 'main.mjs',
              expectedHash: createHash('sha256').update(source).digest('hex'),
              content: 'export const value=42;\n',
            },
          ],
          summary: 'Restore the required result',
        });
      } else {
        const assigned = JSON.parse(prompt.split('Assigned paths: ')[1].split('\n')[0]);
        const findings = source.includes('value=42')
          ? []
          : [
              {
                title: 'Wrong result',
                path: 'main.mjs',
                line: 1,
                severity: 'high',
                expected: '42',
                actual: '1',
                reproduction: ['Run validate.mjs'],
                evidence: ['main.mjs:1'],
              },
            ];
        const review = {
          findings,
          reviewedFiles: assigned,
          reviewedCriteria: [],
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'Synthetic loopback fixture',
        };
        content = JSON.stringify({ ...review, priorFindings: priorVerdicts(prompt, review) });
      }
      response.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content } }],
          usage: { prompt_tokens: 36, completion_tokens: 9, total_tokens: 45, prompt_cache_hit_tokens: 12 },
        }),
      );
    } catch {
      response.writeHead(500);
      response.end('{}');
    }
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  t.after(
    () =>
      new Promise(done => {
        server.closeAllConnections();
        server.close(done);
      }),
  );
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const env = { ...process.env, CHALKO_API_BASE_URL: base, CHALKO_API_KEY: '', DEEPSEEK_API_KEY: '' };
  const launch = await promisify(execFile)(
    process.execPath,
    [
      cli,
      'audit',
      root,
      '--agent',
      'api',
      '--model',
      'fixture-model',
      '--background',
      '--trust-checks',
      '--json',
      '--max-tokens',
      '1000',
    ],
    { env, timeout: 45000, windowsHide: true },
  ).catch(error => {
    if (error.code === 2) return error;
    throw error;
  });
  const initial = JSON.parse(launch.stdout),
    deadline = Date.now() + 15000;
  let supervisor;
  do {
    supervisor = await supervisorStatus(root);
    if (supervisor.phase === 'complete') break;
    assert.ok(
      !['failed', 'blocked', 'interrupted', 'needs_review'].includes(supervisor.phase),
      JSON.stringify(supervisor),
    );
    await new Promise(done => setTimeout(done, 50));
  } while (Date.now() < deadline);
  assert.equal(supervisor.phase, 'complete', JSON.stringify(supervisor));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'status', root, '--json'], {
    env,
    timeout: 10000,
    windowsHide: true,
  });
  const report = JSON.parse(stdout),
    state = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(report.taskId, initial.taskId);
  assert.equal(supervisor.taskId, initial.taskId);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.authorization, undefined);
    assert.equal(request.body.model, 'fixture-model');
    assert.match(request.body.messages[0].content, /export const value=42/);
  }
  assert.equal(report.usage.totalBudgetTokens, 45);
  assert.equal(report.usage.unknownCalls, 0);
  assert.equal(state.calls, 1);
  assert.equal(state.options.apiEndpoint, base + '/chat/completions');
  assert.ok(state.events.some(event => event.type === 'quota-wait-elapsed'));
  assert.equal(state.resumeAfterQuota, undefined);
  await writeFile(join(root, 'main.mjs'), 'export const value=1;\n');
  const repaired = await promisify(execFile)(
    process.execPath,
    [cli, 'fix', root, '--new', '--agent', 'api', '--model', 'fixture-model', '--trust-checks', '--json'],
    { env, timeout: 45000, windowsHide: true },
  );
  assert.equal(JSON.parse(repaired.stdout).gate.status, 'Verified');
  assert.equal(JSON.parse(repaired.stdout).repairs, 1);
  assert.equal(await readFile(join(root, 'main.mjs'), 'utf8'), 'export const value=42;\n');
  assert.equal(requests.filter(request => request.body.messages[0].content.includes('Allowed edit paths: ')).length, 1);
});
