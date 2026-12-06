import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { runLocalReadiness, assertLocalReadiness, LOCAL_CHECKS } from '../qa/bench/readiness.mjs';
import { digest } from '../qa/bench/fixture.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-readiness-spawn-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'source.mjs'), 'export const value=1;\n');
  return root;
}
const passed = async () => ({
  status: 'passed',
  exitCode: 0,
  output: 'controlled offline test result',
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
});
// A transient synchronous `spawn UNKNOWN` must not escape the runner: readiness still has to write a record.
const launchError = () => Object.assign(Error('spawn UNKNOWN'), { errno: -4094, code: 'UNKNOWN', syscall: 'spawn' });
for (const [name, fail] of [
  [
    'throws synchronously',
    () => {
      throw launchError();
    },
  ],
  [
    'rejects',
    async () => {
      throw launchError();
    },
  ],
])
  test(
    'a stage whose runner ' + name + ' is recorded as blocked and readiness still writes a failed record',
    async t => {
      const root = await fixture(t),
        seen = [];
      let n = 0;
      const r = await runLocalReadiness({
        root,
        executeCommand: o => {
          seen.push(o.command.join(' '));
          return ++n === 2 ? fail() : passed();
        },
      });
      assert.equal(r.passed, false);
      assert.equal(r.checks.length, 2, 'later stages do not run');
      assert.equal(seen.length, 2);
      assert.equal(r.checks[0].status, 'passed');
      const c = r.checks[1];
      assert.equal(c.id, LOCAL_CHECKS[1].id);
      assert.equal(c.status, 'blocked');
      assert.equal(c.exitCode, null);
      assert.ok(Date.parse(c.startedAt) <= Date.parse(c.finishedAt));
      const log = await readFile(join(root, '.chalko', 'bench-readiness-logs', c.logHash + '.txt'), 'utf8');
      assert.equal(digest(log), c.logHash);
      assert.match(log, /spawn UNKNOWN/);
      assert.match(log, /\n\s+at .*bench-readiness-spawn-error\.test\.mjs/, 'the stack stays in the log');
      const saved = JSON.parse(await readFile(join(root, '.chalko', 'bench-readiness.json'), 'utf8'));
      assert.equal(saved.passed, false);
      assert.deepEqual(saved.checks, r.checks);
      await assert.rejects(() => assertLocalReadiness({ root }), /failed|stale/);
    },
  );
test('a blocked runner result keeps its reason in the stage log', async t => {
  const root = await fixture(t);
  const r = await runLocalReadiness({
    root,
    executeCommand: async () => ({
      status: 'blocked',
      exitCode: null,
      output: '',
      reason: 'Process launch failed: UNKNOWN: spawn UNKNOWN',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    }),
  });
  assert.equal(r.passed, false);
  assert.equal(r.checks.length, 1);
  assert.equal(r.checks[0].status, 'blocked');
  assert.match(
    await readFile(join(root, '.chalko', 'bench-readiness-logs', r.checks[0].logHash + '.txt'), 'utf8'),
    /Process launch failed: UNKNOWN/,
  );
});
