import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTask, saveTask } from '../scripts/chalko/harness.mjs';
const exec = promisify(execFile),
  cli = new URL('../scripts/chalko.mjs', import.meta.url);
async function fixture(t, pid) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-cli-uncertain-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'check', command: ['node', '-e', "require('node:fs').writeFileSync('.chalko/resumed','yes')"] }],
    }),
  );
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  state.status = 'paused';
  state.stopReason = 'User interrupted';
  state.interruption = {
    executionId: 'prior-execution',
    stopRequestedAt: new Date().toISOString(),
    termination: 'unconfirmed',
    terminationUnconfirmed: [pid],
    processes: [{ pid, scope: 'process-tree', confirmed: false, reason: 'descendants_unverified' }],
  };
  await saveTask(state);
  return root;
}
async function invoke(root, flags = [], { command = 'resume', interactive = false } = {}) {
  const args = [command, root, '--json', '--checks-only', '--trust-checks', ...flags];
  const argv = interactive
    ? [
        '--input-type=module',
        '-e',
        'import{main}from' +
          JSON.stringify(cli.href) +
          ';process.exitCode=await main(' +
          JSON.stringify(args) +
          ',{stdin:{isTTY:true}});',
      ]
    : [fileURLToPath(cli), ...args];
  const result = await exec(process.execPath, argv, { windowsHide: true, timeout: 20000 }).catch(error => error);
  return {
    result,
    report: JSON.parse(result.stdout),
    state: JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8')),
  };
}
async function liveChild(t) {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((ok, fail) => {
    child.once('error', fail);
    child.stdout.once('data', ok);
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(ok => child.once('close', ok));
      child.kill('SIGKILL');
      await closed;
    }
  });
  return child;
}
test(
  'resume does not replace unconfirmed owned work even when --reconcile is requested and its recorded PID is still alive',
  { timeout: 30000 },
  async t => {
    const child = await liveChild(t);
    for (const flags of [[], ['--reconcile']]) {
      const root = await fixture(t, child.pid),
        { report, state } = await invoke(root, flags, { interactive: true });
      assert.equal(state.status, 'blocked');
      assert.match(report.stopReason, /termination|process/i);
      assert.equal(state.interruption.termination, 'unconfirmed');
      await assert.rejects(readFile(join(root, '.chalko/resumed')), { code: 'ENOENT' });
    }
  },
);
test(
  'a missing process PID is not proof of descendant cleanup: explicit reconciliation is required',
  { timeout: 30000 },
  async t => {
    const child = spawn(process.execPath, ['-e', '0'], { windowsHide: true, stdio: 'ignore' });
    await new Promise((ok, fail) => {
      child.once('error', fail);
      child.once('close', ok);
    });
    const root = await fixture(t, child.pid);
    const first = await invoke(root);
    assert.equal(first.state.status, 'blocked');
    await assert.rejects(readFile(join(root, '.chalko/resumed')), { code: 'ENOENT' });
    const noninteractive = await invoke(root, ['--reconcile']);
    assert.equal(noninteractive.state.status, 'blocked');
    assert.match(noninteractive.report.stopReason, /interactive terminal/i);
    const second = await invoke(root, ['--reconcile'], { interactive: true });
    assert.equal(await readFile(join(root, '.chalko/resumed'), 'utf8'), 'yes');
    assert.ok(
      second.state.interruptionHistory.some(
        r =>
          r.executionId === 'prior-execution' &&
          r.termination === 'unconfirmed' &&
          Number.isFinite(Date.parse(r.reconciledAt)),
      ),
    );
  },
);

test(
  'new audit and fix cannot archive an unresolved live stop, even with explicit reconciliation',
  { timeout: 30000 },
  async t => {
    const child = await liveChild(t);
    for (const command of ['audit', 'fix']) {
      const root = await fixture(t, child.pid),
        before = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
      const { state } = await invoke(root, ['--new', '--reconcile'], { command, interactive: true });
      assert.equal(state.id, before.id, 'An unresolved old task was replaced');
      assert.equal(state.status, 'blocked');
      assert.equal(state.interruption.termination, 'unconfirmed');
      await assert.rejects(readFile(join(root, '.chalko/resumed')), { code: 'ENOENT' });
    }
  },
);

test(
  'supervisor reconciliation cannot acknowledge process inspection from a noninteractive agent pipe',
  { timeout: 15000 },
  async t => {
    const root = await fixture(t, process.pid);
    const result = await exec(process.execPath, [fileURLToPath(cli), 'supervisor', 'reconcile', root, '--json'], {
      windowsHide: true,
      timeout: 10000,
    }).catch(error => error);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /trusted interactive terminal/i);
    await assert.rejects(readFile(join(root, '.chalko/supervisor/state.json')), { code: 'ENOENT' });
  },
);
