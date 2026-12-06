import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createTask } from '../scripts/chalko/harness.mjs';
const supervisorUrl = new URL('../scripts/chalko/supervisor.mjs', import.meta.url).href;
const lockUrl = new URL('../scripts/lib/checkpoint-lock.mjs', import.meta.url).href;
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(read, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await delay(25);
  }
  throw Error('Fixture readiness timeout');
}

test(
  'a malformed stop control terminates the owned CLI and persists a failure instead of an unhandled timer rejection',
  { timeout: 45000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-supervisor-control-'));
    t.after(async () => {
      const rel = relative(resolve(tmpdir()), resolve(root));
      assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node slow.mjs' } }));
    await writeFile(
      join(root, 'slow.mjs'),
      "import{writeFileSync}from'node:fs';writeFileSync('started.txt',String(process.pid));setTimeout(()=>process.exit(0),20000);",
    );
    await createTask(root, 'audit', { checksOnly: true, trustChecks: true, timeoutMs: 60000, maxMinutes: 1 });
    const host = join(root, 'host.mjs');
    await writeFile(
      host,
      'import{runSupervisor}from' +
        JSON.stringify(supervisorUrl) +
        ';import{ownCheckpoint}from' +
        JSON.stringify(lockUrl) +
        ";try{await runSupervisor(process.cwd());console.log(JSON.stringify({caught:false}));}catch{const release=await ownCheckpoint('.chalko/supervisor/owner.json');await release();console.log(JSON.stringify({caught:true,ownershipReleased:true}));}",
    );
    const child = spawn(process.execPath, [host], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', s => (stdout += s));
    child.stderr.on('data', s => (stderr += s));
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    const closed = new Promise((done, bad) => {
      child.once('error', bad);
      child.once('close', (code, signal) => done({ code, signal }));
    });
    const validatorPid = Number(
      await until(async () => {
        if (child.exitCode !== null) throw Error('Host ended before validator: ' + stdout + ' ' + stderr.slice(0, 250));
        return readFile(join(root, 'started.txt'), 'utf8');
      }),
    );
    await writeFile(join(root, '.chalko/supervisor/stop.json'), '{malformed-control');
    const result = await closed;
    assert.equal(
      result.code,
      0,
      'Supervisor host crashed instead of propagating its control error: ' + stderr.slice(0, 250),
    );
    assert.deepEqual(JSON.parse(stdout.trim()), { caught: true, ownershipReleased: true });
    assert.equal(stderr, '');
    assert.ok(Number.isSafeInteger(validatorPid) && validatorPid > 0);
    await until(async () => {
      try {
        process.kill(validatorPid, 0);
        return false;
      } catch (e) {
        if (e.code === 'ESRCH') return true;
        throw e;
      }
    }, 2000);
    const journal = JSON.parse(await readFile(join(root, '.chalko/supervisor/state.json'), 'utf8'));
    assert.equal(journal.phase, 'failed');
    assert.equal(journal.failure.name, 'SyntaxError');
    assert.equal(journal.childPid, null);
    assert.ok(!JSON.stringify(journal).includes('malformed-control'));
  },
);
