import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../scripts/chalko/process.mjs';
test('a command exiting before its inherited-pipe descendant cannot leave a background writer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-orphan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = join(root, 'orphan-write.txt');
  const warm = await runCommand({ command: ['node', '-e', 'process.exit(0)'], cwd: root, timeoutMs: 15000 });
  assert.equal(warm.status, 'passed');
  const descendant =
    "require('node:fs').writeFileSync('ready.txt','started');setTimeout(()=>require('node:fs').writeFileSync('orphan-write.txt','orphan mutation'),2000);";
  const parent =
    "require('node:child_process').spawn(process.execPath,['-e'," +
    JSON.stringify(descendant) +
    "],{stdio:'inherit',windowsHide:true}).unref();const timer=setInterval(()=>{if(require('node:fs').existsSync('ready.txt'))clearInterval(timer)},10);";
  const result = await runCommand({ command: ['node', '-e', parent], cwd: root, timeoutMs: 1500 });
  assert.ok(['failed', 'passed'].includes(result.status));
  await access(join(root, 'ready.txt'));
  await new Promise(done => setTimeout(done, 2200));
  await assert.rejects(access(marker), { code: 'ENOENT' }, 'An exited parent left an uncontained background mutation');
});
