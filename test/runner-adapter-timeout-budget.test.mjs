import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { callCommand } from '../scripts/runner.mjs';
import { prepareProcessLaunch } from '../scripts/chalko/process.mjs';
import { windowsJobLauncher } from '../scripts/chalko/windows-job.mjs';

const exec = promisify(execFile);

const runnerUrl = new URL('../scripts/runner.mjs', import.meta.url).href;

test.before(async () => {
  if (process.platform === 'win32') await windowsJobLauncher();
});

const node = script => ({ command: [process.execPath, '-e', script] });

function fakeChild({ pid = 999901, pipes = true, onKill } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  if (pipes) {
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
  }
  child.kill = signal => {
    child.kills.push(signal);
    if (onKill) return onKill(child, signal);
    return true;
  };
  return child;
}

// ---------------------------------------------------------------------------
// Adapter timeout budget excludes launcher setup
// ---------------------------------------------------------------------------
test(
  'cold Windows launcher compilation does not consume adapter timeoutMs budget',
  { skip: process.platform !== 'win32', timeout: 30000 },
  async t => {
    const coldDir = await mkdtemp(join(tmpdir(), 'chalko-cold-launcher-'));
    t.after(() => rm(coldDir, { recursive: true, force: true }));

    // Subprocess with cold LOCALAPPDATA: csc.exe takes ~700-2000 ms, exceeding timeoutMs (300 ms).
    // The fake child replies in 40 ms after spawn, so this fails deterministically if setup
    // eats into timeoutMs and passes once setup is separated from the adapter budget.
    const script = `
    const {EventEmitter} = await import('node:events');
    const {PassThrough} = await import('node:stream');
    const {callCommand} = await import(${JSON.stringify(runnerUrl)});
    const callStart = Date.now();
    let spawnAt = null;
    let launcherDeadline = null;
    const result = await callCommand(
      {command: [process.execPath, '-e', '0']},
      {protocol: 'chalko/v1'},
      {
        timeoutMs: 300,
        spawnProcess: (exe, args) => {
          spawnAt = Date.now();
          launcherDeadline = Number(args[0]);
          const child = new EventEmitter();
          child.pid = 999903;
          child.exitCode = null;
          child.signalCode = null;
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.kill = () => true;
          setTimeout(() => {
            child.stdout.write(JSON.stringify({ok: true}));
            child.exitCode = 0;
            child.emit('exit', 0, null);
            child.emit('close', 0, null);
          }, 40);
          return child;
        }
      }
    );
    console.log(JSON.stringify({
      result,
      setupMs: spawnAt - callStart,
      remainingBudgetAtSpawn: launcherDeadline - spawnAt
    }));
  `;
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, LOCALAPPDATA: coldDir },
      windowsHide: true,
      timeout: 25000,
    });
    const out = JSON.parse(stdout);
    assert.deepEqual(out.result, { ok: true });
    assert.ok(
      out.remainingBudgetAtSpawn >= 200 && out.remainingBudgetAtSpawn <= 400,
      'adapter must receive its full 300 ms budget after cold compilation; got ' + JSON.stringify(out),
    );
  },
);

test(
  'real cold Windows launcher launch preserves full adapter budget on the launcher deadline arg',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async t => {
    const coldDir = await mkdtemp(join(tmpdir(), 'chalko-cold-launcher-real-'));
    t.after(() => rm(coldDir, { recursive: true, force: true }));

    const script = `
    const {spawn} = await import('node:child_process');
    const {callCommand} = await import(${JSON.stringify(runnerUrl)});
    // The adapter here is a real node child, so the timeout leaves it start-up headroom under full-suite load;
    // the assertion measures the launcher deadline relative to spawn.
    const timeoutMs = 15000;
    const callStart = Date.now();
    let spawnAt = null;
    let launcherDeadline = null;
    let launcherExe = null;
    const result = await callCommand(
      {command: [process.execPath, '-e', "console.log(JSON.stringify({ok:true}))"]},
      {protocol: 'chalko/v1'},
      {
        timeoutMs,
        spawnProcess: (exe, args, opts) => {
          spawnAt = Date.now();
          launcherExe = exe;
          launcherDeadline = Number(args[0]);
          return spawn(exe, args, opts);
        }
      }
    );
    console.log(JSON.stringify({
      result,
      launcherExe,
      setupMs: spawnAt - callStart,
      remainingBudgetAtSpawn: launcherDeadline - spawnAt
    }));
  `;
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, LOCALAPPDATA: coldDir },
      windowsHide: true,
      timeout: 45000,
    });
    const out = JSON.parse(stdout);
    assert.deepEqual(out.result, { ok: true });
    await access(out.launcherExe);
    assert.ok(
      out.remainingBudgetAtSpawn >= 14800 && out.remainingBudgetAtSpawn <= 15150,
      'launcher deadline must reflect full timeoutMs after cold compile; got ' + JSON.stringify(out),
    );
  },
);

test('slow launcher preparation exceeding timeoutMs still grants the adapter its full budget and enforces timeout after launch', async () => {
  // 1. Setup delays 320 ms (> timeoutMs 250 ms), adapter responds in 40 ms -> must succeed
  let spawnAt = null;
  const ok = await callCommand(
    node('0'),
    { protocol: 'chalko/v1' },
    {
      timeoutMs: 250,
      prepareLaunch: async (cmd, opts) => {
        assert.equal(opts.timeoutMs, 250);
        assert.equal(opts.deadline, undefined);
        await new Promise(r => setTimeout(r, 320));
        return prepareProcessLaunch(cmd, opts);
      },
      spawnProcess: () => {
        spawnAt = Date.now();
        const child = fakeChild({ pid: 999907 });
        setTimeout(() => {
          child.stdout.write(JSON.stringify({ ok: true }));
          child.exitCode = 0;
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
        }, 40);
        return child;
      },
    },
  );
  assert.deepEqual(ok, { ok: true });
  assert.ok(spawnAt > 0);

  // 2. Setup delays 250 ms, adapter hangs -> must time out after ~200 ms of execution (not immediately)
  let hangSpawnAt = null;
  const hangErr = await callCommand(
    node('0'),
    { protocol: 'chalko/v1' },
    {
      timeoutMs: 200,
      prepareLaunch: async (cmd, opts) => {
        await new Promise(r => setTimeout(r, 250));
        return prepareProcessLaunch(cmd, opts);
      },
      spawnProcess: () => {
        hangSpawnAt = Date.now();
        return fakeChild({
          pid: 999908,
          onKill: c => {
            setTimeout(() => {
              c.exitCode = 1;
              c.emit('exit', 1, null);
              c.emit('close', 1, null);
            }, 10);
            return true;
          },
        });
      },
    },
  ).then(
    () => null,
    e => e,
  );
  const runElapsed = Date.now() - hangSpawnAt;
  assert.match(hangErr?.message ?? '', /^Adapter timeout: operation outcome may be unknown$/);
  assert.ok(hangErr?.termination, 'timeout after slow setup must still record termination');
  assert.ok(runElapsed >= 150, 'adapter must not time out before its execution budget; elapsed=' + runElapsed);

  // 3. prepareProcessLaunch still rejects expired legacy deadline and bounded setupTimeoutMs
  await assert.rejects(
    prepareProcessLaunch([process.execPath, '-e', '0'], { deadline: Date.now() - 10 }),
    /Process launch deadline exceeded/,
  );
  await assert.rejects(
    prepareProcessLaunch([process.execPath, '-e', '0'], { timeoutMs: 500, setupTimeoutMs: 0 }),
    /Invalid contained process launch/,
  );
});
