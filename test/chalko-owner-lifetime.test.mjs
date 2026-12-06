import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { spawn } from 'node:child_process';
async function ready(file) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    try {
      await readFile(file);
      return;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await new Promise(r => setTimeout(r, 20));
  }
  throw Error('Silent payload did not become ready');
}
test(
  'silent Windows payloads cannot outlive a killed harness until their deadline',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-owner-lifetime-'));
    let host;
    t.after(async () => {
      if (host?.exitCode === null && host?.signalCode === null) host.kill('SIGKILL');
      const r = relative(resolve(tmpdir()), resolve(root));
      assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
      await rm(root, { recursive: true, force: true });
    });
    const descendant =
      "import{writeFileSync}from'node:fs';writeFileSync('child-ready.txt','ready');setTimeout(()=>writeFileSync('late-child.txt','silent orphan child'),2600);";
    const payload =
      "import{spawn}from'node:child_process';import{writeFileSync,existsSync}from'node:fs';const child=spawn(process.execPath,['--input-type=module','-e'," +
      JSON.stringify(descendant) +
      "],{stdio:'ignore',detached:true,windowsHide:true});child.unref();const poll=setInterval(()=>{if(!existsSync('child-ready.txt'))return;clearInterval(poll);writeFileSync('payload-ready.txt','ready');setTimeout(()=>{writeFileSync('late-payload.txt','silent orphan payload');process.exit(0);},2800);},10);";
    const module = new URL('../scripts/chalko/process.mjs', import.meta.url).href;
    await writeFile(
      join(root, 'host.mjs'),
      'import{runCommand}from' +
        JSON.stringify(module) +
        ";await runCommand({command:[process.execPath,'--input-type=module','-e'," +
        JSON.stringify(payload) +
        '],cwd:' +
        JSON.stringify(root) +
        ',timeoutMs:15000});',
    );
    host = spawn(process.execPath, [join(root, 'host.mjs')], { cwd: root, windowsHide: true, stdio: 'ignore' });
    await ready(join(root, 'payload-ready.txt'));
    const exited = new Promise((ok, fail) => {
      host.once('error', fail);
      host.once('exit', ok);
    });
    host.kill('SIGKILL');
    await exited;
    await new Promise(r => setTimeout(r, 3300));
    await assert.rejects(
      access(join(root, 'late-payload.txt')),
      { code: 'ENOENT' },
      'Silent payload kept mutating after its harness died',
    );
    await assert.rejects(
      access(join(root, 'late-child.txt')),
      { code: 'ENOENT' },
      'Silent descendant kept mutating after its harness died',
    );
  },
);
