import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = new URL('../scripts/chalko.mjs', import.meta.url).href;
for (const signal of ['SIGTERM', 'SIGINT'])
  test('Stop CLI ' + signal + ' drains the active check and skips the next check', async t => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-gate-signal-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
    await writeFile(
      join(root, 'long-check.mjs'),
      "import{writeFileSync}from'node:fs';writeFileSync('.chalko/check-started',String(process.pid));await new Promise(done=>setTimeout(done,900));",
    );
    await writeFile(
      join(root, 'next-check.mjs'),
      "import{writeFileSync}from'node:fs';writeFileSync('.chalko/next-check-started','unexpected');",
    );
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({
        checks: [
          { id: 'first', command: ['node', 'long-check.mjs'] },
          { id: 'second', command: ['node', 'next-check.mjs'] },
        ],
      }),
    );
    const args = ['gate', '--harness', 'claude', '--root', root, '--checks-only', '--trust-checks', '--allow-untested'];
    // Windows does not deliver POSIX signals via child.kill, so exercise the CLI's real handler with process.emit there.
    const driver =
      'import{main}from' +
      JSON.stringify(cli) +
      ";import{existsSync}from'node:fs';import{setTimeout as delay}from'node:timers/promises';const started=" +
      JSON.stringify(join(root, '.chalko/check-started')) +
      ';let finished=false;const work=main(' +
      JSON.stringify(args) +
      ').finally(()=>{finished=true;});while(!finished&&!existsSync(started))await delay(10);if(!finished){const s=' +
      JSON.stringify(signal) +
      ";if(process.platform==='win32')process.emit(s);else process.kill(process.pid,s);}process.exitCode=await work;";
    const child = exec(process.execPath, ['--input-type=module', '-e', driver], { cwd: root, timeout: 15000 });
    child.child.stdin.end(JSON.stringify({ cwd: root, session_id: 'signal-test' }));
    const { stdout } = await child;
    const pid = Number(await readFile(join(root, '.chalko/check-started'), 'utf8'));
    assert.match(JSON.parse(stdout).systemMessage, /interrupted/i);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    await assert.rejects(readFile(join(root, '.chalko/next-check-started')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(root, '.chalko/task.json.lock')), { code: 'ENOENT' });
    const state = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
    assert.equal(state.status, 'paused');
    assert.match(await readFile(join(root, '.chalko/gate-report.md'), 'utf8'), /interrupted/i);
  });
