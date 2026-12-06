import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
const runtime = new URL('../scripts/chalko/process.mjs', import.meta.url).href;
const guardian = fileURLToPath(new URL('../scripts/chalko/posix-guardian.mjs', import.meta.url));
for (const signal of ['SIGKILL', null])
  test(
    'POSIX guardian ' + (signal ?? 'normal exit') + ' alone does not prove its separate target group gone',
    async () => {
      const script = `Object.defineProperty(process,'platform',{value:'linux'});const{EventEmitter}=await import('node:events');const runtime=await import(${JSON.stringify(runtime)});const child=new EventEmitter();child.pid=99999999;child.exitCode=${signal ? 'null' : '0'};child.signalCode=${JSON.stringify(signal)};child.kill=()=>{throw Error('Already exited child must not be signalled');};const unregister=runtime.registerManagedProcess(child,[process.execPath,${JSON.stringify(guardian)}]);try{console.log(JSON.stringify(await runtime.terminateProcessTree(child)));}finally{unregister();}`;
      const output = await new Promise((ok, fail) =>
        execFile(
          process.execPath,
          ['--input-type=module', '-e', script],
          { windowsHide: true, timeout: 5000 },
          (error, stdout) => (error ? fail(error) : ok(stdout)),
        ),
      );
      const outcome = JSON.parse(output);
      assert.equal(outcome.scope, 'guardian');
      assert.equal(outcome.confirmed, false);
      assert.equal(outcome.reason, 'guardian_cleanup_unverified');
    },
  );
