import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { buildIntegration } from '../src/integration.mjs';
import { createRun, nextJob, claimJob, applyResult } from '../src/engine.mjs';
import {
  executableCommand,
  prepareProcessLaunch,
  registerManagedProcess,
  runCommand,
  stopAllProcesses,
  terminateProcessTree,
} from '../scripts/chalko/process.mjs';

/** Launches one stdio MCP server inside CHALKO process containment, verifies initialize, and guarantees full-tree cleanup on timeout, close hang or error. */
export async function connectMcpSession({
  command,
  cwd = process.cwd(),
  env = process.env,
  requestTimeoutMs = 5000,
  initializeTimeoutMs = requestTimeoutMs,
  lifetimeMs = 60000,
  closeTimeoutMs = 5000,
  spawnProcess = spawn,
}) {
  const launch = await prepareProcessLaunch(executableCommand(command, { env }), {
    deadline: Date.now() + lifetimeMs,
    cwd,
    env,
  });
  let child;
  try {
    child = spawnProcess(launch[0], launch.slice(1), {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    throw Error('MCP server could not launch: ' + [e?.code, e?.message ?? String(e)].filter(Boolean).join(': '));
  }
  const missing = ['stdin', 'stdout', 'stderr'].filter(name => !child?.[name]);
  if (missing.length) {
    child?.on?.('error', () => {});
    if (Number.isInteger(child?.pid) && child.pid > 0)
      try {
        child.kill('SIGKILL');
      } catch {}
    throw Error('MCP server could not launch: missing stdio (' + missing.join(', ') + ')');
  }
  const unregister = registerManagedProcess(child, launch);
  const requests = new Map();
  let sequence = 0,
    stderr = '',
    exited = null,
    closed = false;
  const failPending = error => {
    for (const p of requests.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    requests.clear();
  };
  const lines = createInterface({ input: child.stdout });
  child.stderr.on('data', c => {
    stderr += c;
  });
  child.stdin.on('error', () => {});
  const exit = new Promise(resolveExit => {
    const done = (code, signal) => {
      exited ??= { code, signal };
      lines.close();
      failPending(Error(stderr || 'Server exited'));
      resolveExit(exited);
    };
    child.once('exit', done);
    child.once('close', done);
    child.on('error', e => {
      const err = Error(stderr || 'MCP server error: ' + (e?.code || e?.message || 'error'));
      exited ??= { code: null, signal: null, error: err };
      lines.close();
      failPending(err);
      resolveExit(exited);
    });
  });
  lines.on('line', line => {
    let m;
    try {
      m = JSON.parse(line);
    } catch (e) {
      failPending(Error('MCP invalid JSON: ' + e.message));
      return;
    }
    const p = requests.get(m.id);
    if (p) {
      clearTimeout(p.timer);
      requests.delete(m.id);
      p.resolve(m);
    }
  });
  const terminate = async () => {
    closed = true;
    failPending(Error('MCP session terminated'));
    lines.close();
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    try {
      return await terminateProcessTree(child);
    } finally {
      unregister();
    }
  };
  const request = (method, params = {}, timeoutMs = requestTimeoutMs) =>
    new Promise((resolveRequest, reject) => {
      if (closed || exited) {
        reject(Error(stderr || 'Server exited'));
        return;
      }
      const id = ++sequence,
        timer = setTimeout(() => {
          requests.delete(id);
          void terminate().then(outcome => {
            const err = Error('MCP response timeout');
            err.termination = outcome;
            reject(err);
          });
        }, timeoutMs);
      requests.set(id, { resolve: resolveRequest, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        requests.delete(id);
        reject(e);
      }
    });
  const tool = async (name, args = {}) => {
    const m = await request('tools/call', { name, arguments: args });
    assert.ok(!m.error, JSON.stringify(m));
    assert.ok(!m.result.isError, JSON.stringify(m));
    return JSON.parse(m.result.content[0].text);
  };
  const close = async () => {
    if (closed) return;
    child.stdin.end();
    let timer;
    const timedOut = Symbol('close-timeout');
    const result = await Promise.race([
      exit,
      new Promise(r => {
        timer = setTimeout(() => r(timedOut), closeTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (result === timedOut) {
      const termination = await terminate();
      const err = Error('MCP server did not exit on close');
      err.termination = termination;
      throw err;
    }
    closed = true;
    lines.close();
    unregister();
    assert.equal(result.code, 0, stderr);
  };
  try {
    await request(
      'initialize',
      {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'CHALKO isolated test', version: '1' },
      },
      initializeTimeoutMs,
    );
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  } catch (error) {
    await terminate();
    throw error;
  }
  return { request, tool, close, terminate, child };
}

async function main() {
  const stop = () => stopAllProcesses({ final: true }).finally(() => process.exit(130));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const root = await mkdtemp(join(tmpdir(), 'chalko-connect-')),
    project = join(root, 'existing-app'),
    configPath = join(project, '.chalko/review.config.json'),
    statePath = join(project, '.chalko/review.state.json');
  const hub = process.cwd(),
    serverPath = join(hub, 'scripts/mcp-server.mjs'),
    checks = [];
  const connect = (state = statePath, extra = [], nativeServer) =>
    connectMcpSession({
      command: [
        nativeServer?.command ?? process.execPath,
        ...(nativeServer?.args ?? [serverPath, '--config', configPath, '--state', state, ...extra]),
      ],
      cwd: hub,
    });
  try {
    await mkdir(join(project, '.chalko'), { recursive: true });
    const source = join(project, 'app.js'),
      original = '// Existing application marker: do not modify.\nexport const title = "Example";\n';
    await writeFile(source, original);
    const setup = buildIntegration({
      harness: 'codex',
      hubRoot: hub,
      projectRoot: project,
      reviewUrl: 'http://localhost:3000',
      route: '/checkout',
      goal: 'Read-only checkout review.',
    });
    const config = JSON.parse(setup.files.find(f => f.id === 'review').content);
    config.areas[0].acceptance = ['The checkout heading is visible.'];
    await writeFile(configPath, JSON.stringify(config));
    await mkdir('artifacts', { recursive: true });
    await writeFile('artifacts/generated-codex.toml', setup.files.find(f => f.id === 'mcp').content);
    let session = await connect();
    const tools = await session.request('tools/list');
    assert.ok(tools.result.tools.some(t => t.name === 'claim_review_job'));
    for (const tool of tools.result.tools) {
      for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'])
        assert.equal(typeof tool.annotations?.[key], 'boolean', tool.name + ' missing ' + key);
    }
    const start = await session.tool('get_review_state');
    assert.equal(start.project.root, project.replaceAll('\\', '/'));
    assert.equal(start.policy.autoRepair, false);
    for (let i = 0; i < 6; i++) {
      const work = await session.tool('claim_review_job');
      assert.equal(work.job.kind, 'scan');
      assert.equal(work.context.area.path, '/checkout');
      assert.deepEqual(work.context.area.acceptance, ['The checkout heading is visible.']);
      await session.tool('report_review_result', { jobId: work.job.id, result: { findings: [] } });
    }
    assert.equal((await session.tool('get_review_state')).status, 'complete');
    await session.close();
    assert.equal(await readFile(source, 'utf8'), original);
    checks.push(
      'Generated configuration connects over actual stdio, returns the target context and completes the read-only ledger without changing application source.',
    );
    const antigravity = buildIntegration({
      harness: 'antigravity',
      hubRoot: hub,
      projectRoot: project,
      reviewUrl: 'http://localhost:3000',
      route: '/checkout',
      goal: 'Read-only checkout review.',
    });
    const nativeFile = antigravity.files.find(file => file.id === 'mcp');
    assert.equal(nativeFile.path, '.agents/mcp_config.json');
    assert.equal(antigravity.files.find(file => file.id === 'skill').path, '.agents/skills/harness-review/SKILL.md');
    const nativeServer = JSON.parse(nativeFile.content).mcpServers.chalko;
    session = await connect(statePath, [], nativeServer);
    const nativeState = await session.tool('get_review_state');
    assert.equal(nativeState.project.root, project.replaceAll('\\', '/'));
    assert.equal(nativeState.goal, 'Read-only checkout review.');
    assert.equal(nativeState.status, 'complete');
    assert.equal(nativeState.policy.autoRepair, false);
    assert.equal((await session.tool('claim_review_job')).job, null);
    await session.close();
    assert.equal(await readFile(source, 'utf8'), original);
    checks.push(
      'The Antigravity workspace MCP entry launches its generated stdio command and reconnects to the same read-only queue. No native Antigravity client or model was invoked.',
    );
    const checkpoint = await readFile(statePath, 'utf8');
    await writeFile(
      configPath,
      JSON.stringify({ ...config, project: { ...config.project, root: project + '-other' } }),
    );
    const mismatch = await runCommand({
      command: [process.execPath, serverPath, '--config', configPath, '--state', statePath],
      cwd: hub,
      timeoutMs: 15000,
      input: '',
    });
    assert.equal(mismatch.exitCode, 1);
    assert.match(mismatch.output, /scope.*checkpoint/i);
    assert.equal(await readFile(statePath, 'utf8'), checkpoint);
    checks.push('A different target is rejected before the checkpoint is overwritten.');
    await writeFile(configPath, JSON.stringify(config));
    const pending = createRun({ ...config, policy: { ...config.policy, autoRepair: true } });
    const finding = {
      key: 'fixture',
      title: 'Fixture issue',
      severity: 'low',
      expected: 'A',
      actual: 'B',
      evidence: ['Controlled fixture'],
      reproduction: ['Open fixture'],
    };
    for (let i = 0; i < 3; i++) {
      const j = nextJob(pending);
      claimJob(pending, j.id);
      applyResult(pending, j.id, { findings: i === 0 ? [finding] : [] });
    }
    const confirm = nextJob(pending);
    claimJob(pending, confirm.id);
    applyResult(pending, confirm.id, { confirmed: true });
    assert.equal(nextJob(pending).kind, 'repair');
    const repairState = join(project, '.chalko/repair.state.json');
    await writeFile(repairState, JSON.stringify(pending));
    session = await connect(repairState);
    assert.equal((await session.tool('claim_review_job')).job, null);
    await session.close();
    session = await connect(repairState, ['--allow-repair']);
    assert.equal((await session.tool('claim_review_job')).job.kind, 'repair');
    await session.close();
    assert.equal(await readFile(source, 'utf8'), original);
    checks.push(
      'No repair is dispatched without explicit operator opt-in; opt-in resumes only the repair-authorization wait. No repair was executed.',
    );
    session = await connect(repairState, ['--allow-repair']);
    const reconciliation = await session.tool('claim_review_job');
    assert.equal(reconciliation.job.kind, 'reconcile');
    const blocked = await session.tool('report_review_result', {
      jobId: reconciliation.job.id,
      result: { blocked: true, reason: 'Controlled missing application evidence' },
    });
    assert.equal(blocked.status, 'awaiting_decision');
    const stopped = await session.tool('get_review_state'),
      callsBefore = stopped.calls;
    assert.equal(stopped.jobs.find(j => j.id === reconciliation.job.originalJobId).status, 'uncertain');
    await session.close();
    session = await connect(repairState, ['--allow-repair']);
    const noReplay = await session.tool('claim_review_job');
    assert.equal(noReplay.status, 'awaiting_decision');
    assert.equal(noReplay.job, null);
    const reloaded = await session.tool('get_review_state');
    assert.equal(reloaded.calls, callsBefore);
    await session.close();
    const persisted = JSON.parse(await readFile(repairState, 'utf8'));
    assert.equal(persisted.status, 'awaiting_decision');
    assert.equal(persisted.calls, callsBefore);
    assert.equal(await readFile(source, 'utf8'), original);
    checks.push(
      'A blocked interrupted-repair reconciliation persists an explicit decision state across real MCP process restarts, without replaying the uncertain write or consuming another call.',
    );
    await writeFile(
      'artifacts/integration-report.json',
      JSON.stringify(
        { checks, nativeClientSessions: false, modelCalls: 0, existingUserProjectsTouched: false },
        null,
        2,
      ),
    );
    console.log(JSON.stringify({ passed: checks.length, checks }, null, 2));
  } finally {
    await stopAllProcesses();
    const verified = resolve(root);
    if (!verified.startsWith(resolve(tmpdir()) + sep) || !verified.split(sep).at(-1).startsWith('chalko-connect-'))
      throw Error('Unsafe cleanup target');
    await rm(verified, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
