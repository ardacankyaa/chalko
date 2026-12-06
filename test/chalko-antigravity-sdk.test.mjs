import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import path from 'node:path';
import { runAntigravitySdk } from '../scripts/chalko/antigravity-sdk.mjs';
const root = process.cwd(),
  sid = '12345678-1234-4234-8234-123456789abc';
function fake(events, { hang = false } = {}) {
  const observed = {};
  return {
    observed,
    resolveProgram: async value => value,
    prepareLaunch: async command => command,
    discover: async () => ({ root, files: ['app.py', 'test.py', '.env'] }),
    protect: async () => ['test.py', '.env'],
    spawn: (command, args, options) => {
      Object.assign(observed, { command, args, options, input: '' });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(chunk, enc, done) {
          observed.input += chunk;
          done();
        },
      });
      child.kill = () => {
        observed.killed = true;
        queueMicrotask(() => child.emit('close', null));
      };
      child.stdin.on('finish', () =>
        queueMicrotask(() => {
          child.stdout.end(events.map(x => JSON.stringify(x)).join('\n') + '\n');
          if (!hang) child.emit('close', 0);
        }),
      );
      return child;
    },
  };
}
test('SDK compatibility stops do not consume a model call, while completed or uncertain execution does', async () => {
  const completed = await runAntigravitySdk(
    { root, prompt: 'Inspect' },
    fake([
      { event: 'session', sessionId: sid },
      { event: 'result', status: 'completed', sessionId: sid },
    ]),
  );
  assert.equal(completed.providerInvoked, true);
  const unsupported = await runAntigravitySdk(
    { root, prompt: 'Inspect' },
    fake([{ event: 'result', status: 'blocked', reason: 'antigravity_sdk_version_unsupported' }]),
  );
  assert.equal(unsupported.providerInvoked, false);
  const attempted = await runAntigravitySdk(
    { root, prompt: 'Inspect' },
    fake([{ event: 'invocation' }, { event: 'result', status: 'blocked', reason: 'antigravity_sdk_failed' }]),
  );
  assert.equal(attempted.providerInvoked, true);
});
test('SDK adapter sends prompt on stdin and excludes protected validation from repairs', async () => {
  const fixture = fake([
    { event: 'session', sessionId: sid },
    { event: 'result', status: 'completed', text: '{}', sessionId: sid, usage: null },
  ]);
  const result = await runAntigravitySdk({ root, prompt: 'Fix supplied findings', readOnly: false }, fixture);
  assert.equal(result.status, 'completed');
  assert.equal(fixture.observed.options.shell, false);
  const input = JSON.parse(fixture.observed.input);
  assert.equal(input.root, root);
  assert.deepEqual(input.files, ['app.py', 'test.py', '.env']);
  assert.equal(input.readOnly, false);
  assert.deepEqual(input.writableFiles, ['app.py']);
  assert.ok(!fixture.observed.args.includes('Fix supplied findings'));
  assert.ok(fixture.observed.args.includes('-I'));
  assert.equal(fixture.observed.options.env.PYTHONPATH, undefined);
});
test('SDK checkpoints typed quota and resumes same conversation without guessing deadline', async () => {
  const fixture = fake([
    { event: 'session', sessionId: sid },
    { event: 'result', status: 'quota', reason: 'rate_limit', sessionId: sid },
  ]);
  const saved = [];
  const result = await runAntigravitySdk({ root, prompt: 'Inspect', onSession: async id => saved.push(id) }, fixture);
  assert.equal(result.status, 'quota');
  assert.deepEqual(saved, [sid]);
  assert.equal(result.notBefore, undefined);
  const resume = fake([
    { event: 'session', sessionId: sid },
    { event: 'result', status: 'completed', sessionId: sid },
  ]);
  await runAntigravitySdk({ root, prompt: 'Continue', sessionId: sid }, resume);
  assert.equal(JSON.parse(resume.observed.input).sessionId, sid);
});
test('SDK checkpoint failure cannot become successful completion', async () => {
  const fixture = fake([
    { event: 'session', sessionId: sid },
    { event: 'result', status: 'completed', sessionId: sid },
  ]);
  const result = await runAntigravitySdk(
    {
      root,
      prompt: 'Inspect',
      onSession: async () => {
        throw Error('disk full');
      },
    },
    fixture,
  );
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'checkpoint_failed');
});
test('SDK forbids unsupported models and effort before process launch', async () => {
  for (const options of [{ model: 'claude-opus-5.5' }, { effort: 'high' }, { pythonExecutable: '../python' }]) {
    const result = await runAntigravitySdk(
      { root, prompt: 'Inspect', ...options },
      { spawn: () => assert.fail('no spawn') },
    );
    assert.equal(result.status, 'blocked');
  }
});
test('SDK rejects a resumed conversation switching identity', async () => {
  const fixture = fake([{ event: 'result', status: 'completed', sessionId: '22345678-1234-4234-8234-123456789abc' }]);
  const result = await runAntigravitySdk({ root, prompt: 'Inspect', sessionId: sid }, fixture);
  assert.equal(result.status, 'blocked');
});
test('optional Python bridge offline permissions and protocol contracts', t => {
  const python = process.env.CHALKO_PYTHON ?? (process.platform === 'win32' ? 'py' : 'python3');
  const args = [...(python === 'py' ? ['-3'] : []), '-I', path.join(root, 'adapters/antigravity/test_bridge.py')];
  const result = spawnSync(python, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 45000,
    windowsHide: true,
    shell: false,
  });
  if (result.error?.code === 'ENOENT') {
    t.skip('Optional Python runtime is not installed');
    return;
  }
  assert.equal(
    result.status,
    0,
    [result.error?.message, result.signal, result.stdout, result.stderr].filter(Boolean).join('\n'),
  );
  assert.match(result.stderr, /Ran 12 tests/);
});
