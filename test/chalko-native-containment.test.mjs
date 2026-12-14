import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn as nodeSpawn } from 'node:child_process';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { prepareProcessLaunch } from '../scripts/chalko/process.mjs';

const adapterUrl = new URL('../scripts/chalko/agents.mjs', import.meta.url).href;
const processUrl = new URL('../scripts/chalko/process.mjs', import.meta.url).href;
const sid = '12345678-1234-4234-8234-123456789abc';
// Substitute an absolute controlled provider before normal containment setup.
// The real launcher, stdio, exact native flags and descendants remain exercised.
function providerLaunch(provider, { onLaunch } = {}) {
  return async (command, options) => {
    if (onLaunch) await onLaunch(options);
    return prepareProcessLaunch([process.execPath, provider, ...command.slice(1)], options);
  };
}
async function poll(path, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try {
      return await readFile(path, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await new Promise(r => setTimeout(r, 20));
  }
  throw Error('Provider readiness deadline exceeded');
}
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
}
async function waitForPidExit(pid, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (!pidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return !pidAlive(pid);
}
async function assertContainedStopped(root, pids, lateMessage) {
  const exited = await Promise.all(pids.map(pid => waitForPidExit(pid, 5000)));
  await writeFile(join(root, 'trigger-late-write.txt'), 'go');
  if (!exited.every(Boolean)) await poll(join(root, 'late-write.txt'), 500).catch(() => {});
  await assert.rejects(() => access(join(root, 'late-write.txt')), { code: 'ENOENT' }, lateMessage);
  for (const pid of pids) assert.equal(pidAlive(pid), false, 'An owned provider process survived containment');
}
async function fixture(t, { stay = false, writeAtDeadline = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-native-job-'));
  const trackedPids = new Set();
  const trackPids = (...pids) => {
    for (const pid of pids) if (Number.isInteger(pid) && pid > 0) trackedPids.add(pid);
  };
  t.after(async () => {
    for (const pid of trackedPids) {
      if (pidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
    for (const pid of trackedPids) await waitForPidExit(pid, 1000).catch(() => {});
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    // Windows can briefly hold the fixture directory after the last tracked process exits.
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const provider = join(root, 'provider.mjs');
  const descendant = writeAtDeadline
    ? "import{writeFileSync,readFileSync,renameSync}from'node:fs';writeFileSync('child-ready.txt.tmp','ready');renameSync('child-ready.txt.tmp','child-ready.txt');const{deadline}=JSON.parse(readFileSync('deadline.json','utf8'));setTimeout(()=>{writeFileSync('late-write.txt','uncontained mutation');process.exit(0);},Math.max(0,deadline+250-Date.now()));"
    : "import{writeFileSync,renameSync,existsSync}from'node:fs';writeFileSync('child-ready.txt.tmp','ready');renameSync('child-ready.txt.tmp','child-ready.txt');const w=setInterval(()=>{if(!existsSync('trigger-late-write.txt'))return;clearInterval(w);writeFileSync('late-write.txt','uncontained mutation');process.exit(0);},20);setTimeout(()=>{clearInterval(w);writeFileSync('late-write.txt','uncontained mutation');process.exit(0);},20000);";
  const result = {
    type: 'result',
    subtype: 'success',
    session_id: sid,
    result: '{"findings":[]}',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: { fixture: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  };
  await writeFile(
    provider,
    `import{spawn}from'node:child_process';import{writeFileSync,renameSync,existsSync}from'node:fs';let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{writeFileSync('prompt.txt',input);writeFileSync('argv.json',JSON.stringify(process.argv.slice(2)));const child=spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(descendant)}],{stdio:'inherit',windowsHide:true,detached:true});child.unref();const ready=setInterval(()=>{if(!existsSync('child-ready.txt'))return;clearInterval(ready);writeFileSync('ready.json.tmp',JSON.stringify({providerPid:process.pid,childPid:child.pid}));renameSync('ready.json.tmp','ready.json');console.log(JSON.stringify({type:'system',subtype:'init',session_id:${JSON.stringify(sid)}}));${stay ? 'setTimeout(()=>process.exit(0),30000);' : 'console.log(' + JSON.stringify(JSON.stringify(result)) + ');process.exit(0);'}},10);});`,
  );
  return { root, provider, trackPids };
}
const version = async () => ({ status: 'passed', output: '2.1.302 (Claude Code)' });

test(
  'a successful native provider cannot leave its inherited-pipe descendant running',
  { skip: process.platform !== 'win32', timeout: 15000 },
  async t => {
    const { root, provider, trackPids } = await fixture(t),
      prompt = 'Literal Türkçe & $(not-a-command) "quoted" C:\\path\\';
    const r = await runAgent(
      { adapter: 'claude', root, prompt, purpose: 'edit-proposal', timeoutMs: 10000 },
      { inspectVersion: version, prepareLaunch: providerLaunch(provider) },
    );
    assert.equal(r.status, 'completed', r.reason);
    assert.equal(r.exitCode, 0);
    assert.equal(r.usage.totalBudgetTokens, 2);
    assert.ok((await readFile(join(root, 'prompt.txt'), 'utf8')).includes(prompt));
    const args = JSON.parse(await readFile(join(root, 'argv.json'), 'utf8'));
    assert.deepEqual(args, r.command.slice(1));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    await access(join(root, 'child-ready.txt'));
    const ready = JSON.parse(await readFile(join(root, 'ready.json'), 'utf8'));
    trackPids(ready.providerPid, ready.childPid);
    await assertContainedStopped(
      root,
      [ready.providerPid, ready.childPid],
      'A completed native call left a background mutation',
    );
  },
);

test(
  'abrupt harness termination kills a live native provider and its child before their deadline',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async t => {
    const { root, provider, trackPids } = await fixture(t, { stay: true }),
      host = join(root, 'host.mjs');
    await writeFile(
      host,
      `import{runAgent}from${JSON.stringify(adapterUrl)};import{prepareProcessLaunch}from${JSON.stringify(processUrl)};const provider=${JSON.stringify(provider)};const prepareLaunch=(${providerLaunch.toString()})(provider);await runAgent({adapter:'claude',root:${JSON.stringify(root)},prompt:'Read-only controlled provider',timeoutMs:15000},{inspectVersion:async()=>({status:'passed',output:'2.1.302 (Claude Code)'}),prepareLaunch});`,
    );
    const child = nodeSpawn(process.execPath, [host], { cwd: root, windowsHide: true, stdio: 'ignore' });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    const ready = JSON.parse(await poll(join(root, 'ready.json'), 10000));
    trackPids(ready.providerPid, ready.childPid);
    const closed = new Promise((ok, bad) => {
      child.once('error', bad);
      child.once('exit', ok);
    });
    child.kill('SIGKILL');
    await closed;
    await assertContainedStopped(
      root,
      [ready.providerPid, ready.childPid],
      'Native work outlived its harness and mutated the fixture',
    );
  },
);

test(
  'native deadline stops detached writes while the harness event loop cannot process timers',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async t => {
    const { root, provider, trackPids } = await fixture(t, { stay: true, writeAtDeadline: true });
    let launchDeadline = null;
    const running = runAgent(
      { adapter: 'claude', root, prompt: 'Controlled read-only native timeout', timeoutMs: 5000 },
      {
        inspectVersion: version,
        prepareLaunch: providerLaunch(provider, {
          onLaunch: async ({ deadline }) => {
            launchDeadline = deadline;
            await writeFile(join(root, 'deadline.json'), JSON.stringify({ deadline }));
          },
        }),
      },
    );
    const ready = JSON.parse(await poll(join(root, 'ready.json'), 4500));
    trackPids(ready.providerPid, ready.childPid);
    assert.ok(launchDeadline !== null, 'Expected launcher deadline');
    assert.ok(Date.now() < launchDeadline, 'Provider became ready only after the native deadline elapsed');
    // Yield until shortly before the native deadline, then block the harness event
    // loop strictly across the deadline and the descendant's post-deadline write.
    const leadMs = launchDeadline - Date.now() - 1200;
    if (leadMs > 0) await new Promise(r => setTimeout(r, leadMs));
    assert.ok(Date.now() < launchDeadline, 'Harness event loop was not blocked before the native deadline');
    const unblockAt = launchDeadline + 800;
    while (Date.now() < unblockAt) {}
    const result = await running;
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'timeout');
    for (const pid of [ready.providerPid, ready.childPid])
      assert.equal(await waitForPidExit(pid, 5000), true, 'An owned provider process survived the native deadline');
    await assert.rejects(
      () => access(join(root, 'late-write.txt')),
      { code: 'ENOENT' },
      'A blocked harness event loop disabled the native process deadline',
    );
  },
);
