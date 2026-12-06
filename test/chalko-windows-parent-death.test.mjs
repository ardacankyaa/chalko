import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
const processUrl = new URL('../scripts/chalko/process.mjs', import.meta.url).href;
const winOnly = { skip: process.platform !== 'win32', timeout: 25000 };
const exec = promisify(execFile);
async function until(check, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  throw Error(description);
}
const readJson = async path => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}
async function fixture(t) {
  const temp = await realpath(tmpdir()),
    root = await mkdtemp(join(temp, 'chalko-forced-stop-'));
  t.after(async () => {
    const location = relative(temp, await realpath(root));
    assert.ok(location.startsWith('chalko-forced-stop-') && !location.includes(sep));
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const descendant =
    "import{renameSync,writeFileSync}from'node:fs';writeFileSync('.chalko/tree.tmp',JSON.stringify({checkPid:Number(process.argv[1]),childPid:process.pid}));renameSync('.chalko/tree.tmp','.chalko/tree.json');setTimeout(()=>writeFileSync('.chalko/late-write','survived'),3200);";
  await writeFile(
    join(root, 'check.mjs'),
    "import{spawn}from'node:child_process';import{existsSync}from'node:fs';if(!existsSync('.chalko/allow-check')){const child=spawn(process.execPath,['--input-type=module','-e'," +
      JSON.stringify(descendant) +
      ",String(process.pid)],{detached:true,windowsHide:true,stdio:'ignore'});child.unref();await new Promise(resolve=>setTimeout(resolve,6500));}",
  );
  return root;
}
function owner(root, args, stdin = 'ignore') {
  const child = spawn(process.execPath, args, { cwd: root, windowsHide: true, stdio: [stdin, 'ignore', 'ignore'] });
  const closed = once(child, 'close');
  return { child, closed };
}
async function stopOwner({ child, closed }) {
  const executable = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  await exec(
    executable,
    ['-NoProfile', '-NonInteractive', '-Command', 'Stop-Process -Id ' + child.pid + ' -Force -ErrorAction Stop'],
    { windowsHide: true, timeout: 5000 },
  );
  const [code] = await closed;
  assert.notEqual(code, 0, 'Windows force termination bypassed application cleanup');
}
async function verifyTree(root) {
  const { checkPid, childPid } = await until(
    () => readJson(join(root, '.chalko/tree.json')),
    'Controlled process tree did not start',
  );
  assert.ok(alive(checkPid) && alive(childPid), 'Both processes must be alive before stopping the owner');
  return [checkPid, childPid];
}
async function verifyStopped(root, pids) {
  await until(() => pids.every(pid => !alive(pid)), 'An owned process outlived its controller', 2000);
  await assert.rejects(access(join(root, '.chalko/late-write')), { code: 'ENOENT' });
}

test('the Windows launcher watches its controller even when the runtime creates no child job', winOnly, async t => {
  const root = await fixture(t);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(root, '.chalko'));
  const driver =
    "import{spawn}from'node:child_process';import{prepareProcessLaunch}from" +
    JSON.stringify(processUrl) +
    ";const [exe,...args]=await prepareProcessLaunch([process.execPath,'check.mjs'],{deadline:Date.now()+16000});await new Promise((resolve,reject)=>{const child=spawn(exe,args,{detached:true,windowsHide:true,stdio:'ignore'});child.once('error',reject);child.once('close',resolve);});";
  const controller = owner(root, ['--input-type=module', '-e', driver]);
  t.after(() => {
    if (controller.child.exitCode === null && controller.child.signalCode === null) controller.child.kill();
  });
  const pids = await verifyTree(root);
  await stopOwner(controller);
  await verifyStopped(root, pids);
});

test('force-terminated Stop CLI releases its active check tree and can reclaim the same task', winOnly, async t => {
  const root = await fixture(t);
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'fixture-check', command: ['node', 'check.mjs'] }] }),
  );
  const args = [
    cli,
    'gate',
    '--harness',
    'claude',
    '--root',
    root,
    '--checks-only',
    '--trust-checks',
    '--allow-untested',
  ];
  const event = JSON.stringify({ cwd: root, session_id: 'forced-stop-fixture' });
  const controller = owner(root, args, 'pipe');
  t.after(() => {
    if (controller.child.exitCode === null && controller.child.signalCode === null) controller.child.kill();
  });
  controller.child.stdin.end(event);
  const pids = await verifyTree(root);
  const taskPath = join(root, '.chalko/task.json'),
    checkpoint = await readJson(taskPath);
  assert.ok(checkpoint?.id);
  await stopOwner(controller);
  await verifyStopped(root, pids);
  assert.equal((await readJson(taskPath + '.lock')).pid, controller.child.pid);
  await writeFile(join(root, '.chalko/allow-check'), 'ready');
  const resumed = owner(root, args, 'pipe');
  resumed.child.stdin.end(event);
  const [code] = await resumed.closed;
  assert.equal(code, 0);
  const task = await readJson(taskPath);
  assert.equal(task.id, checkpoint.id);
  assert.equal(task.evidence.find(e => e.checkId === 'fixture-check')?.exitCode, 0);
  assert.equal(await readJson(taskPath + '.lock'), null);
});
