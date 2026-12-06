import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
const exec = promisify(execFile),
  ui = new URL('../scripts/chalko/ui-check.mjs', import.meta.url),
  runtime = new URL('../scripts/chalko/process.mjs', import.meta.url);

test('standalone UI-check interruption latches final shutdown before its exit', { timeout: 25000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-ui-final-stop-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  // Retain the CLI exit to observe the small interval between shutdown and host
  // exit. Any work still preparing during that interval must not launch.
  const driver = `import {runCommand} from ${JSON.stringify(runtime.href)};
 process.argv=[process.execPath,${JSON.stringify(fileURLToPath(ui))},'--root',${JSON.stringify(root)}];
 let exitCode;process.exit=code=>{exitCode=code;};
 await import(${JSON.stringify(ui.href)});
 const exited=new Promise(resolve=>{const oldExit=process.exit;process.exit=code=>{oldExit(code);resolve();};});
 process.emit('SIGTERM');await exited;
 const result=await runCommand({command:['node','-e','0'],cwd:${JSON.stringify(root)},timeoutMs:10000});
 console.log('FINAL '+JSON.stringify({exitCode,result}));process.exitCode=0;`;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', driver], {
    cwd: root,
    timeout: 20000,
    windowsHide: true,
  });
  const data = JSON.parse(
    stdout
      .split(/\r?\n/)
      .find(line => line.startsWith('FINAL '))
      .slice(6),
  );
  assert.equal(data.exitCode, 130);
  assert.equal(data.result.status, 'blocked', 'UI-check allowed a post-stop launch: ' + JSON.stringify(data.result));
  assert.match(data.result.reason, /shutdown/i);
});
