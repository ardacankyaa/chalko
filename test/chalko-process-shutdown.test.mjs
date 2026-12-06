// A final shutdown is permanent for its process, so these tests live in their own file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import * as runtime from '../scripts/chalko/process.mjs';
const { runCommand, stopAllProcesses, registerProcess, prepareProcessLaunch } = runtime;

const delay = ms => new Promise(done => setTimeout(done, ms));
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};

test(
  'a command still preparing its launch when the final stop runs never starts afterwards',
  { timeout: 20000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-shutdown-'));
    t.after(async () => {
      const rel = relative(resolve(tmpdir()), resolve(root));
      assert.ok(rel && !isAbsolute(rel) && !rel.startsWith('..' + sep));
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    });
    const marker = join(root, 'ran-after-stop.txt');
    // runCommand awaits host program resolution and the job launcher before it spawns.
    const running = runCommand({
      command: [
        'node',
        '-e',
        "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'ran');setTimeout(()=>{},1500)",
      ],
      cwd: root,
      timeoutMs: 10000,
    });
    const outcome = await stopAllProcesses({ final: true });
    assert.ok(Array.isArray(outcome));
    const result = await running;
    assert.equal(result.status, 'blocked', 'A command launched after the final stop: ' + JSON.stringify(result));
    assert.match(result.reason, /shutdown/i);
    await delay(300);
    await assert.rejects(access(marker), { code: 'ENOENT' }, 'The command ran after the stop was recorded');
    await assert.rejects(
      prepareProcessLaunch(['node', '-e', '0'], { deadline: Date.now() + 5000, cwd: root }),
      /shutdown/i,
    );
  },
);

test('a provider prepared after the final stop is refused before it is invoked', async () => {
  await stopAllProcesses({ final: true });
  const { runAgent } = await import('../scripts/chalko/agents.mjs');
  let spawned = false;
  const result = await runAgent(
    { adapter: 'claude', root: process.cwd(), prompt: 'Review' },
    {
      inspectVersion: async () => ({ status: 'passed', output: '2.1.302 (Claude Code)' }),
      spawn: () => {
        spawned = true;
        throw Error('must not spawn');
      },
    },
  );
  assert.equal(spawned, false);
  assert.equal(result.providerInvoked, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'process_shutdown');
});

test(
  'a child registered after the final stop is terminated at once and reported as a late start',
  { timeout: 20000 },
  async t => {
    await stopAllProcesses({ final: true });
    const late = spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000);"], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => {
      try {
        late.kill('SIGKILL');
      } catch {}
      late.stdout.destroy();
    });
    await new Promise((ok, fail) => {
      late.once('error', fail);
      late.stdout.once('data', ok);
    });
    registerProcess(late);
    const entries = await runtime.lateProcessTerminations();
    const entry = entries.find(e => e.pid === late.pid);
    assert.ok(entry, 'Late start missing from the shutdown result: ' + JSON.stringify(entries));
    assert.equal(entry.lateStart, true);
    assert.equal(typeof entry.confirmed, 'boolean');
    const until = Date.now() + 2000;
    while (alive(late.pid) && Date.now() < until) await delay(20);
    assert.equal(alive(late.pid), false, 'A child registered during final shutdown kept running');
  },
);
