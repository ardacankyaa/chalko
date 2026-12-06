import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const supported = process.platform === 'linux' || process.platform === 'darwin';
const entry = new URL('../scripts/chalko/process.mjs', import.meta.url);

async function live(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
  // A CI container's PID 1 may not reap adopted children. A zombie cannot run.
  if (process.platform === 'linux') {
    try {
      return (await readFile('/proc/' + pid + '/stat', 'utf8')).split(') ').at(-1)[0] !== 'Z';
    } catch (error) {
      // The process may exit between the probe and the read.
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
      throw error;
    }
  }
  return true;
}

test(
  'a forced owner exit kills its active POSIX validation process group',
  { skip: !supported, timeout: 15000 },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-posix-owner-'));
    const ready = join(root, 'ready.json'),
      fixture = join(root, 'fixture.mjs');
    await writeFile(
      fixture,
      [
        "import {spawn} from 'node:child_process';",
        "import {writeFileSync} from 'node:fs';",
        "const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});",
        'writeFileSync(process.argv[2],JSON.stringify({pid:process.pid,grandchild:child.pid}));',
        'setInterval(()=>{},1000);',
      ].join('\n'),
    );
    const script =
      'import {runCommand} from ' +
      JSON.stringify(entry.href) +
      ';await runCommand(' +
      JSON.stringify({ command: [process.execPath, fixture, ready], cwd: root, timeoutMs: 60000 }) +
      ');';
    const owner = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
    const exited = once(owner, 'exit');
    let target;
    t.after(async () => {
      if (await live(owner.pid)) owner.kill('SIGKILL');
      if (target && ((await live(target.pid)) || (await live(target.grandchild))))
        try {
          process.kill(-target.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      await rm(root, { recursive: true, force: true });
    });
    const startDeadline = Date.now() + 4000;
    while (!target && Date.now() < startDeadline) {
      try {
        target = JSON.parse(await readFile(ready, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      if (!target) await delay(20);
    }
    assert.ok(
      Number.isInteger(target?.pid) && Number.isInteger(target?.grandchild),
      'the local fixture started both processes',
    );
    assert.ok(await live(target.pid));
    assert.ok(await live(target.grandchild));
    owner.kill('SIGKILL');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
    const stopDeadline = Date.now() + 4000;
    while (((await live(target.pid)) || (await live(target.grandchild))) && Date.now() < stopDeadline) await delay(20);
    assert.equal(await live(target.pid), false, 'the guarded target stops before its normal deadline');
    assert.equal(await live(target.grandchild), false, 'a descendant in the process group also stops');
  },
);
