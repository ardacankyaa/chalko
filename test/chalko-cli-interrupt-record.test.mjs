import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = new URL('../scripts/chalko.mjs', import.meta.url).href;
const delay = ms => new Promise(done => setTimeout(done, ms));
const run = (args, cwd) =>
  new Promise(done =>
    execFile(process.execPath, args, { cwd, timeout: 25000, windowsHide: true }, (error, stdout, stderr) =>
      done({ code: error?.code ?? 0, signal: error?.signal ?? null, stdout, stderr }),
    ),
  );
async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-cli-interrupt-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  // The check blocks until a release file exists, so a later run can complete.
  // While alive it appends a heartbeat; unlike a PID probe, that cannot be
  // confused with an unrelated process that reused the PID under suite load.
  await writeFile(
    join(root, 'long-check.mjs'),
    "import{writeFileSync,appendFileSync,existsSync}from'node:fs';writeFileSync('.chalko/check-started',String(process.pid));if(!existsSync('release.txt'))setInterval(()=>appendFileSync('.chalko/check-beat','.'),50);",
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'long', command: ['node', 'long-check.mjs'] }] }),
  );
  return root;
}
// Call only after the CLI process has exited: a check that survived its owner keeps beating.
async function checkStopped(root, message) {
  const beats = async () => {
    try {
      return (await stat(join(root, '.chalko/check-beat'))).size;
    } catch (e) {
      if (e.code === 'ENOENT') return 0;
      throw e;
    }
  };
  await delay(500);
  const settled = await beats();
  await delay(1000);
  assert.equal(await beats(), settled, message);
}
// Windows does not deliver POSIX signals via process.kill, so drive the CLI's real handler with process.emit there.
// Repeated signals arrive back-to-back, while the first handler is still stopping processes.
function interrupted(root, signal, count) {
  const args = ['audit', root, '--checks-only', '--trust-checks'];
  const driver =
    'import{main}from' +
    JSON.stringify(cli) +
    ";import{existsSync}from'node:fs';import{setTimeout as delay}from'node:timers/promises';const started=" +
    JSON.stringify(join(root, '.chalko/check-started')) +
    ';const s=' +
    JSON.stringify(signal) +
    ";const send=()=>process.platform==='win32'?process.emit(s):process.kill(process.pid,s);let finished=false;const work=main(" +
    JSON.stringify(args) +
    ').finally(()=>{finished=true;});while(!finished&&!existsSync(started))await delay(10);if(!finished)for(let i=0;i<' +
    count +
    ';i++)send();process.exitCode=await work;';
  return run(['--input-type=module', '-e', driver], root);
}
for (const signal of ['SIGINT', 'SIGTERM'])
  test(
    'CLI ' +
      signal +
      ' records the stop request and the termination outcome separately, and a repeated signal keeps the record',
    { timeout: 30000 },
    async t => {
      const root = await project(t);
      const outcome = await interrupted(root, signal, 2);
      assert.equal(outcome.code, 130, 'Interrupted CLI must exit 130 after recording: ' + outcome.stderr.slice(0, 400));
      await assert.rejects(readFile(join(root, '.chalko/task.json.lock')), { code: 'ENOENT' });
      const state = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
      const record = state.interruption;
      assert.ok(
        record && typeof record === 'object',
        'The checkpoint must carry an interruption record: ' + outcome.stderr.slice(0, 600),
      );
      assert.equal(record.signal, signal);
      assert.equal(typeof record.executionId, 'string', 'The record names the execution it interrupted');
      assert.ok(Number.isFinite(Date.parse(record.stopRequestedAt)), 'Stop request time is recorded');
      assert.ok(Array.isArray(record.processes) && record.processes.length >= 1);
      if (process.platform === 'win32') {
        assert.ok(
          Number.isFinite(Date.parse(record.terminationConfirmedAt)),
          'Confirmed termination is recorded separately: ' + JSON.stringify(record),
        );
        assert.ok(Date.parse(record.terminationConfirmedAt) >= Date.parse(record.stopRequestedAt));
        assert.deepEqual(record.terminationUnconfirmed, []);
        assert.ok(record.processes.every(p => p.confirmed === true));
      } else {
        // The guardian's target is a separate process group, whose cleanup has no
        // independent receipt yet. Still verify below that this actual check stopped.
        assert.equal(record.termination, 'unconfirmed');
        assert.equal(record.terminationConfirmedAt, null);
        assert.deepEqual(
          record.terminationUnconfirmed,
          record.processes.map(p => p.pid),
        );
        assert.ok(record.processes.every(p => p.confirmed === false && p.reason === 'guardian_cleanup_unverified'));
      }
      assert.equal(record.repeatedSignals, 1, 'A second signal during the handler is recorded, not lost');
      assert.match(outcome.stderr, /already stopping/i);
      assert.equal(state.status, 'paused');
      await checkStopped(root, 'The interrupted check survived the CLI: ' + JSON.stringify(record).slice(0, 600));
    },
  );

test('a third signal during the interrupt handler forces an immediate exit', { timeout: 30000 }, async t => {
  const root = await project(t);
  const outcome = await interrupted(root, 'SIGINT', 3);
  assert.equal(outcome.code, 130, outcome.stderr.slice(0, 400));
  assert.match(outcome.stderr, /forcing exit/i);
  // A forced exit skips the record; contained checks still end with their owner.
  await checkStopped(root, 'A forced exit left the contained check running');
});

test(
  'a later run that completes without interruption clears the previous interruption record',
  { timeout: 45000 },
  async t => {
    const root = await project(t);
    assert.equal((await interrupted(root, 'SIGINT', 1)).code, 130);
    const before = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
    assert.equal(typeof before.interruption?.executionId, 'string');
    await writeFile(join(root, 'release.txt'), 'go');
    const resumed = await run([fileURLToPath(cli), 'resume', root, '--json'], root);
    assert.notEqual(resumed.code, 130, resumed.stderr.slice(0, 400));
    const after = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
    assert.equal(after.interruption, undefined, 'A stale interruption record survived a completed run');
  },
);
