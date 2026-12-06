import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTask } from '../scripts/chalko/harness.mjs';
import { stopSupervisor, startSupervisor } from '../scripts/chalko/supervisor.mjs';
import { ownCheckpoint } from '../scripts/lib/checkpoint-lock.mjs';
import { inspectProcessIdentity, verifyProcessOwnership } from '../scripts/lib/process-identity.mjs';
const lockUrl = new URL('../scripts/lib/checkpoint-lock.mjs', import.meta.url).href;
const delay = ms => new Promise(r => setTimeout(r, ms));
for (const operation of ['stop', 'start', 'stop-timeout'])
  test(
    operation === 'stop-timeout'
      ? 'CLI stop reports unfinished process exit with a nonzero code'
      : operation + ' waits for a terminal supervisor process and owner lock to actually exit',
    { timeout: 30000 },
    async t => {
      const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-exit-'));
      await writeFile(join(root, 'app.mjs'), 'export const value=1;');
      const state = await createTask(root, 'audit', { checksOnly: true }),
        folder = join(root, '.chalko/supervisor');
      await mkdir(folder, { recursive: true });
      const script =
        'import{ownCheckpoint}from' +
        JSON.stringify(lockUrl) +
        ";import{writeFile,access}from'node:fs/promises';const release=await ownCheckpoint('.chalko/supervisor/owner.json');await writeFile('.chalko/supervisor/state.json',JSON.stringify({schema:1,root:" +
        JSON.stringify(state.root) +
        ',taskId:' +
        JSON.stringify(state.id) +
        ",pid:process.pid,nonce:'owned-exit-fixture',phase:'stopped',processLifetimeOwned:true}));for(;;){try{await access('release.txt');break;}catch{}await new Promise(r=>setTimeout(r,10));}await release();";
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: root,
        windowsHide: true,
        stdio: 'ignore',
      });
      const closed = new Promise((done, bad) => {
        child.once('error', bad);
        child.once('close', done);
      });
      t.after(async () => {
        await writeFile(join(root, 'release.txt'), 'close');
        await closed;
        try {
          await stopSupervisor(root);
        } catch {}
        const rel = relative(resolve(tmpdir()), resolve(root));
        assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
        await rm(root, { recursive: true, force: true });
      });
      let ready = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          const j = JSON.parse(await readFile(join(folder, 'state.json'), 'utf8'));
          if (j.pid === child.pid) {
            ready = true;
            break;
          }
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
        await delay(20);
      }
      assert.equal(ready, true);
      assert.equal(child.exitCode, null);
      const inspectedChild = await inspectProcessIdentity(child.pid);
      assert.equal(
        inspectedChild.state,
        'identified',
        `Child process identity must be readable (${inspectedChild.reason ?? inspectedChild.state})`,
      );
      const childIdentity = inspectedChild.identity;
      if (operation === 'stop-timeout') {
        const result = await new Promise(done =>
          execFile(
            process.execPath,
            [fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url)), 'supervisor', 'stop', root, '--json'],
            { windowsHide: true, timeout: 12000, maxBuffer: 200000 },
            (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }),
          ),
        );
        assert.equal(result.code, 2, 'A pending process exit must not report successful stop');
        const report = JSON.parse(result.stdout);
        assert.equal(report.processExitPending, true);
        assert.equal(report.pidAlive, true);
        assert.equal(report.running, false);
        assert.equal(child.exitCode, null);
        return;
      }
      const timer = setTimeout(() => {
        void writeFile(join(root, 'release.txt'), 'close');
      }, 500);
      try {
        const result = await (operation === 'stop' ? stopSupervisor(root) : startSupervisor(root));
        const ownership = await verifyProcessOwnership(child.pid, childIdentity);
        assert.ok(
          ownership.status === 'dead' || ownership.status === 'pid_reused',
          `Logical terminal phase returned while process still held cwd/owner (${ownership.status}: ${ownership.reason ?? 'none'})`,
        );
        await closed;
        if (operation === 'stop') assert.equal(result.running, false);
        else {
          assert.notEqual(result.nonce, 'owned-exit-fixture');
          if (result.pid === child.pid) {
            assert.ok(
              result.processIdentity && result.processIdentity.startTime !== childIdentity.startTime,
              'New supervisor reused PID without a distinct OS start time',
            );
          }
          await stopSupervisor(root);
        }
        const unlock = await ownCheckpoint(join(folder, 'owner.json'));
        await unlock();
      } finally {
        clearTimeout(timer);
      }
    },
  );
