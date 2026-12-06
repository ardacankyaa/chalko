import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { runAntigravitySdk } from '../scripts/chalko/antigravity-sdk.mjs';
import { prepareProcessLaunch } from '../scripts/chalko/process.mjs';
const sid = '12345678-1234-4234-8234-123456789abc';
const launch = provider => async (command, options) =>
  prepareProcessLaunch([process.execPath, provider, ...command.slice(1)], options);
const spawnFixture = provider => (program, args, options) =>
  nodeSpawn(program, program === process.execPath ? [provider, ...args] : args, options);
async function fixture(t, stay = false) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-sdk-contained-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  const provider = join(root, 'provider.mjs'),
    descendant =
      "import{writeFileSync}from'node:fs';writeFileSync('child-ready.txt','ready');setTimeout(()=>writeFileSync('late.txt','outlived SDK bridge'),2300);";
  await writeFile(
    provider,
    `import{spawn}from'node:child_process';import{existsSync,writeFileSync}from'node:fs';let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{writeFileSync('request.json',input);const child=spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(descendant)}],{stdio:'inherit',detached:true,windowsHide:true});child.unref();const poll=setInterval(()=>{if(!existsSync('child-ready.txt'))return;clearInterval(poll);writeFileSync('ready.txt','ready');console.log(JSON.stringify({event:'session',sessionId:${JSON.stringify(sid)}}));${stay ? 'setTimeout(()=>process.exit(0),8000);' : "console.log(JSON.stringify({event:'result',status:'completed',sessionId:" + JSON.stringify(sid) + ",text:'{}'}));process.exit(0);"}},10);});`,
  );
  return {
    root,
    provider,
    deps: {
      discover: async () => ({ root, files: [] }),
      protect: async () => [],
      resolveProgram: async () => process.execPath,
      prepareLaunch: launch(provider),
      spawn: spawnFixture(provider),
    },
  };
}
async function ready(root) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    try {
      await access(join(root, 'ready.txt'));
      return;
    } catch {}
    await new Promise(r => setTimeout(r, 20));
  }
  throw Error('SDK fixture did not start');
}
test(
  'a completed optional SDK bridge cannot leave detached local descendants running',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async t => {
    const { root, deps } = await fixture(t);
    const result = await runAntigravitySdk({ root, prompt: 'Controlled offline SDK test', timeoutMs: 10000 }, deps);
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(JSON.parse(await readFile(join(root, 'request.json'))).prompt, 'Controlled offline SDK test');
    await ready(root);
    await new Promise(r => setTimeout(r, 2500));
    await assert.rejects(access(join(root, 'late.txt')), { code: 'ENOENT' });
  },
);
test(
  'SDK process deadline remains effective while the host event loop is stalled',
  { skip: process.platform !== 'win32', timeout: 15000 },
  async t => {
    const { root, deps } = await fixture(t, true);
    const running = runAntigravitySdk({ root, prompt: 'Controlled SDK watchdog', timeoutMs: 1800 }, deps);
    await ready(root);
    const end = Date.now() + 3000;
    while (Date.now() < end) {}
    const r = await running;
    assert.equal(r.status, 'blocked');
    assert.equal(r.reason, 'timeout');
    await assert.rejects(access(join(root, 'late.txt')), { code: 'ENOENT' });
  },
);
