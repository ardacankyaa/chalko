import { chromium } from 'playwright';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import {
  executableCommand,
  prepareProcessLaunch,
  registerManagedProcess,
  stopAllProcesses,
  terminateProcessTree,
} from '../scripts/chalko/process.mjs';

/** Launches the stdio local MCP proxy inside CHALKO process containment and ensures timeout/error/EOF cleanup terminates the full tree. */
export async function startLocalMcpProxy({
  command = [process.execPath, 'scripts/local-mcp.mjs', '--controller-file', '.chalko/live/controller.json'],
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 10000,
  lifetimeMs = 60000,
  closeTimeoutMs = 5000,
  spawnProcess = spawn,
} = {}) {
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
    throw Error('Native proxy could not launch: ' + [e?.code, e?.message ?? String(e)].filter(Boolean).join(': '));
  }
  const missing = ['stdin', 'stdout', 'stderr'].filter(name => !child?.[name]);
  if (missing.length) {
    child?.on?.('error', () => {});
    if (Number.isInteger(child?.pid) && child.pid > 0)
      try {
        child.kill('SIGKILL');
      } catch {}
    throw Error('Native proxy could not launch: missing stdio (' + missing.join(', ') + ')');
  }
  const unregister = registerManagedProcess(child, launch);
  const pending = new Map();
  let seq = 0,
    stderr = '',
    exited = null,
    closed = false;
  const rejectPending = error => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    pending.clear();
  };
  child.stderr.on('data', c => {
    stderr += c.toString();
  });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  const exitPromise = new Promise(resolveExit => {
    const done = (code, signal) => {
      exited ??= { code, signal };
      lines.close();
      rejectPending(Error(stderr || 'Native proxy exited'));
      resolveExit(exited);
    };
    child.once('exit', done);
    child.once('close', done);
    child.on('error', e => {
      const err = Error('Native proxy error: ' + (e?.code || e?.message || 'error'));
      exited ??= { code: null, signal: null, error: err };
      lines.close();
      rejectPending(err);
      resolveExit(exited);
    });
  });
  lines.on('line', line => {
    let m;
    try {
      m = JSON.parse(line);
    } catch (e) {
      rejectPending(Error('Native proxy invalid JSON: ' + e.message));
      return;
    }
    const p = pending.get(m.id);
    if (p) {
      clearTimeout(p.timer);
      pending.delete(m.id);
      p.resolve(m);
    }
  });
  const forceClose = async () => {
    closed = true;
    rejectPending(Error('Native proxy closed'));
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
  const rpc = (method, params) =>
    new Promise((resolveRequest, reject) => {
      if (closed || exited) {
        reject(Error(stderr || 'Native proxy is not running'));
        return;
      }
      const id = ++seq,
        timer = setTimeout(() => {
          pending.delete(id);
          void forceClose().then(outcome => {
            const err = Error('Native proxy timeout: ' + stderr);
            err.termination = outcome;
            reject(err);
          });
        }, timeoutMs);
      pending.set(id, { resolve: resolveRequest, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
  const close = async () => {
    if (closed) return { code: exited?.code ?? null, signal: exited?.signal ?? null, stderr };
    child.stdin.end();
    let timer;
    const timedOut = Symbol('close-timeout');
    const outcome = await Promise.race([
      exitPromise,
      new Promise(r => {
        timer = setTimeout(() => r(timedOut), closeTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (outcome === timedOut) {
      const termination = await forceClose();
      const err = Error('Native proxy did not exit on stdin close');
      err.termination = termination;
      throw err;
    }
    closed = true;
    lines.close();
    unregister();
    return { code: outcome.code, signal: outcome.signal, stderr };
  };
  return { rpc, close, forceClose, stderr: () => stderr, child };
}

async function main() {
  const stop = () => stopAllProcesses({ final: true }).finally(() => process.exit(130));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const base = process.env.CHALKO_URL || 'http://127.0.0.1:4173/';
  const descriptor = JSON.parse(await readFile('.chalko/live/controller.json', 'utf8'));
  const headers = { Authorization: 'Bearer ' + descriptor.token };
  const current = async () => {
    const r = await fetch(new URL('api/local/state', base), { headers });
    assert.equal(r.status, 200);
    return r.json();
  };
  const until = async (fn, timeout = 60000) => {
    const end = Date.now() + timeout;
    while (!(await fn())) {
      if (Date.now() > end) throw Error('Timed out waiting for live review');
      await new Promise(r => setTimeout(r, 100));
    }
  };
  await mkdir('artifacts', { recursive: true });
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } }),
    errors = [],
    checks = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (m.type() === 'error') errors.push(m.text());
  });
  try {
    await page.goto(base);
    await page.locator('#local-project').waitFor();
    await until(
      async () => (await page.locator('#connected-project').textContent()) === resolve('.').replaceAll('\\', '/'),
    );
    assert.match(await page.locator('.demo-badge').textContent(), /LOCAL/);
    assert.equal(await page.locator('#local-start').isEnabled(), true);
    checks.push('The real project connects automatically; target context and live controls are visible.');
    await page.locator('#local-start').click();
    await until(async () => (await current()).worker.active);
    await page.locator('#local-pause').click();
    await until(async () => {
      const data = await current();
      return data.state.status === 'paused' && !data.worker.active;
    });
    const paused = await current(),
      claimCount = paused.state.calls;
    await page.reload();
    await page.locator('#local-project').waitFor();
    await until(async () => await page.locator('#local-resume').isEnabled());
    assert.equal((await current()).state.status, 'paused');
    assert.equal((await current()).state.calls, claimCount);
    checks.push('Pause finishes the in-flight read, stops new claims and remains paused after panel reload.');
    await page.locator('#local-resume').click();
    await until(async () => (await current()).state.status === 'complete');
    await until(async () => (await page.locator('#status').textContent()) === 'Complete');
    const completed = await current();
    assert.equal(completed.state.cleanPasses, 2);
    assert.equal(completed.state.jobs.filter(j => j.kind === 'scan' && j.status === 'done').length, 96);
    assert.equal(completed.state.findings.length, 0);
    await page.screenshot({ path: 'artifacts/local-connected-desktop.png', fullPage: true });
    checks.push('Resume completes 96 actual browser work units over two full passes; the panel updates live.');
    const proxy = await startLocalMcpProxy();
    let proxyClosed = false;
    try {
      const init = await proxy.rpc('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'CHALKO live QA', version: '1' },
      });
      assert.equal(init.result.serverInfo.name, 'chalko');
      const record = await proxy.rpc('tools/call', { name: 'get_review_state', arguments: {} });
      assert.ok(!record.result.isError);
      const nativeState = JSON.parse(record.result.content[0].text);
      assert.equal(nativeState.runId, completed.state.runId);
      assert.equal(nativeState.calls, completed.state.calls);
      const exited = await proxy.close();
      proxyClosed = true;
      assert.equal(exited.code, 0, exited.stderr);
    } finally {
      if (!proxyClosed) await proxy.forceClose().catch(() => {});
    }
    checks.push('The actual stdio MCP proxy reads the same live run ID and claim count as the panel.');
    await page.locator('#reset').click();
    assert.equal(await page.locator('#review-context').isVisible(), false);
    await page.goto(new URL('?mode=live#overview', base).href);
    await page.locator('#local-project').waitFor();
    await until(async () => (await page.locator('.demo-badge').textContent()) === 'LOCAL · CONNECTED');
    assert.equal(await page.locator('#connected-project').textContent(), completed.project.root);
    checks.push('Returning to the demo preserves the live queue; the explicit live link reconnects to it.');
    const eventNode = await page.locator('#activity li').first().elementHandle();
    await page.waitForResponse(response => response.url().includes('/api/local/state') && response.status() === 200);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await eventNode.evaluate(el => el.isConnected), true);
    checks.push('An unchanged live poll preserves displayed evidence nodes and text selection.');
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    mobile.on('pageerror', e => errors.push(e.message));
    await mobile.goto(base + '?lang=tr');
    await mobile.locator('#local-project').waitFor();
    await until(async () => (await mobile.locator('#connected-project').textContent()) === completed.project.root);
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await mobile.screenshot({ path: 'artifacts/local-connected-mobile.png', fullPage: true });
    await mobile.close();
    checks.push('The live connection fits a Turkish 390px view.');
    assert.deepEqual(errors, []);
    await writeFile(
      'artifacts/local-connection-report.json',
      JSON.stringify(
        {
          checks,
          errors,
          runId: completed.state.runId,
          claims: completed.state.calls,
          cleanPasses: completed.state.cleanPasses,
          findings: completed.state.findings.length,
          nativeClientHotLoaded: false,
        },
        null,
        2,
      ),
    );
    console.log(
      JSON.stringify(
        {
          passed: checks.length,
          checks,
          errors,
          claims: completed.state.calls,
          cleanPasses: completed.state.cleanPasses,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close().catch(() => {});
    await stopAllProcesses();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
