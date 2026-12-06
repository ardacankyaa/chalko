import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createTask, readTaskSnapshot, saveTask } from '../scripts/chalko/harness.mjs';
import { runSupervisor } from '../scripts/chalko/supervisor.mjs';
const delay = ms => new Promise(ok => setTimeout(ok, ms));
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};
async function until(read, what, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(20);
  }
  throw Error('Timed out waiting for ' + what);
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-abnormal-'));
  let descendant = null;
  t.after(async () => {
    if (descendant) await until(() => !alive(descendant), 'bounded descendant self-exit', 10000);
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await writeFile(join(root, 'main.mjs'), 'export const value=1;');
  const state = await createTask(root, 'audit', { checksOnly: true });
  return {
    root,
    state,
    remember: pid => {
      descendant = pid;
    },
  };
}

for (const cause of ['exit-1', 'SIGKILL'])
  test(
    'a controller ' + cause + ' cannot restart over its separately grouped live descendant',
    { timeout: 20000 },
    async t => {
      const { root, state, remember } = await fixture(t),
        pidfile = join(root, 'descendant.pid');
      let calls = 0,
        observedAliveAtRedispatch = false,
        descendant;
      const task = await readTaskSnapshot(root);
      task.status = 'running';
      task.active = { kind: 'review' };
      await saveTask(task);
      const result = await runSupervisor(root, {
        maxRestarts: 1,
        sleep: async () => {},
        invoke: async (_root, _stop, onChild, onExit) => {
          calls++;
          if (calls > 1) {
            observedAliveAtRedispatch = alive(descendant);
            const next = await readTaskSnapshot(root);
            next.status = 'paused';
            next.active = null;
            await saveTask(next);
            return { code: 0 };
          }
          // The child self-exits after four seconds. Its controller exits before it,
          // and cannot prove its separate process group is gone. Never kill a saved PID.
          const payload =
            "require('node:fs').writeFileSync(" +
            JSON.stringify(pidfile) +
            ',String(process.pid));setTimeout(()=>process.exit(0),4000);';
          const controllerSource =
            "const c=require('node:child_process').spawn(process.execPath,['-e'," +
            JSON.stringify(payload) +
            "],{detached:true,stdio:'ignore',windowsHide:true});c.unref();const fs=require('node:fs');const wait=setInterval(()=>{if(fs.existsSync(" +
            JSON.stringify(pidfile) +
            ')){clearInterval(wait);' +
            (cause === 'exit-1' ? 'process.exit(1);' : 'setInterval(()=>{},1000);') +
            '}},10);';
          const controller = spawn(process.execPath, ['-e', controllerSource], { windowsHide: true, stdio: 'ignore' });
          const closed = new Promise((ok, fail) => {
            controller.once('error', fail);
            controller.once('close', (code, signal) =>
              Promise.resolve(onExit({ code, signal })).then(() => ok({ code, signal }), fail),
            );
          });
          closed.catch(() => {});
          await onChild(controller.pid);
          descendant = Number(await until(() => readFile(pidfile, 'utf8'), 'descendant start'));
          remember(descendant);
          assert.equal(alive(descendant), true, 'The controlled descendant must be alive before its controller exits');
          if (cause === 'SIGKILL') controller.kill('SIGKILL');
          return closed;
        },
      });
      assert.equal(calls, 1, 'Supervisor replaced an abnormally exited controller while its descendant was alive');
      assert.equal(observedAliveAtRedispatch, false);
      assert.equal(result.phase, 'blocked');
      assert.equal(result.childTermination.confirmed, false);
      assert.match(result.childTermination.reason, /abnormal.*descendant|descendant.*unverified/);
      assert.equal((await readTaskSnapshot(root)).id, state.id);
      const before = await readFile(join(root, '.chalko/supervisor/state.json'), 'utf8');
      let restarted = false;
      await assert.rejects(
        runSupervisor(root, {
          invoke: async () => {
            restarted = true;
            return { code: 0 };
          },
        }),
        /process tree.*unconfirmed|termination.*unconfirmed/i,
      );
      assert.equal(restarted, false);
      assert.equal(await readFile(join(root, '.chalko/supervisor/state.json'), 'utf8'), before);
    },
  );
