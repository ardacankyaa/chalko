import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectAntigravity, runAntigravity, parseAntigravityEvents } from '../scripts/chalko/antigravity.mjs';
import * as antigravity from '../scripts/chalko/antigravity.mjs';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
const root = process.cwd(),
  sid = '12345678-1234-4234-8234-123456789abc';
const line = x => JSON.stringify(x) + '\n';
const help = '--input-format --output-format --conversation --mode --sandbox --disable-slash-commands --settings';
const model = 'gemini-3.8-flash-low',
  build = {
    qualified: true,
    version: '1.5.3',
    size: 225159320,
    sha256: '47b1bec8c4a6d4afa1587177530e329cee4f5c6e76573a12ac9ab47b846e50e6',
  };
const request = { root, prompt: 'Review supplied tiny source', purpose: 'inline-review', readOnly: true, model };
const trusted = { platform: 'win32', arch: 'x64', verifyBuild: async () => ({ ...build }) };

test('qualified default Antigravity build dispatches only bounded ACP and preserves unknown usage', async () => {
  let verifications = 0,
    invocations = 0;
  const result = await runAntigravity(
    { ...request, sessionId: sid, timeoutMs: 5000 },
    {
      ...trusted,
      verifyBuild: async options => {
        verifications++;
        assert.ok(path.isAbsolute(options.executable));
        assert.ok(options.executable.endsWith(path.join('agy', 'bin', 'agy.exe')));
        assert.ok(options.deadline > Date.now());
        return { ...build };
      },
      execute: async () => assert.fail('Wrapper must not use global help or usage as an execution grant'),
      runAcp: async options => {
        invocations++;
        assert.equal(options.model, model);
        assert.equal(options.sessionId, sid);
        assert.equal(options.readOnly, true);
        assert.ok(options.timeoutMs <= 5000);
        return {
          status: 'completed',
          text: '{"findings":[]}',
          sessionId: sid,
          providerInvoked: true,
          usage: null,
          usageScope: 'unknown',
          quotaRecoveryVerified: false,
        };
      },
    },
  );
  assert.equal(verifications, 1);
  assert.equal(invocations, 1);
  assert.equal(result.status, 'completed');
  assert.equal(result.providerInvoked, true);
  assert.equal(result.sessionId, sid);
  assert.equal(result.usage, null);
  assert.equal(result.usageScope, 'unknown');
  assert.equal(result.quotaRecoveryVerified, false);
});

test('unqualified Antigravity requests never verify a build, probe metadata or invoke a provider', async () => {
  for (const extra of [
    { model: undefined },
    { model: 'gemini-3.8-flash-medium' },
    { model: 'claude-opus-5-5-low' },
    { readOnly: false },
    { purpose: 'visual-review' },
    { effort: 'low' },
    { maxTokens: 100 },
    { maxBudgetUsd: 1 },
    { imageInputs: [] },
    { executable: path.join(root, 'untrusted.exe') },
    { concurrency: 2 },
  ]) {
    let calls = 0;
    const forbidden = async () => {
      calls++;
      return { ...build };
    };
    const result = await runAntigravity(
      { ...request, ...extra },
      { ...trusted, verifyBuild: forbidden, execute: forbidden, runAcp: forbidden },
    );
    assert.equal(result.status, 'blocked');
    assert.equal(result.providerInvoked, false);
    assert.equal(calls, 0);
  }
});

test('platform, architecture, native version and exact signed-build digest are all required', async () => {
  for (const environment of [
    { platform: 'linux', arch: 'x64' },
    { platform: 'win32', arch: 'arm64' },
  ]) {
    let calls = 0;
    const result = await runAntigravity(
      { ...request, platform: 'win32', arch: 'x64' },
      {
        ...trusted,
        ...environment,
        verifyBuild: async () => {
          calls++;
          return { ...build };
        },
        runAcp: async () => assert.fail('Unqualified platform must not invoke ACP'),
      },
    );
    assert.equal(result.status, 'blocked');
    assert.equal(result.providerInvoked, false);
    assert.equal(calls, 0);
  }
  for (const changed of [
    { qualified: false },
    { version: '1.5.4' },
    { size: build.size + 1 },
    { sha256: '0'.repeat(64) },
  ]) {
    let calls = 0;
    const result = await runAntigravity(request, {
      ...trusted,
      verifyBuild: async () => ({ ...build, ...changed }),
      runAcp: async () => {
        calls++;
      },
    });
    assert.equal(result.status, 'blocked');
    assert.equal(result.providerInvoked, false);
    assert.equal(calls, 0);
  }
});

test('binary hashing validates actual bytes, exact size, deadline and cancellation without executing the file', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chalko-agy-build-'));
  t.after(async () => {
    const target = await realpath(directory),
      base = await realpath(tmpdir()),
      relative = path.relative(base, target);
    assert.ok(
      relative &&
        !relative.startsWith('..') &&
        !path.isAbsolute(relative) &&
        path.basename(target).startsWith('chalko-agy-build-'),
    );
    await rm(target, { recursive: true, force: true });
  });
  const executable = path.join(directory, 'owned-fixture.exe'),
    content = 'Harmless build-hash fixture; never executed.\n';
  await writeFile(executable, content);
  const expected = {
    version: '1.5.3',
    size: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  };
  assert.equal(typeof antigravity.verifyAntigravityBuild, 'function');
  const verified = await antigravity.verifyAntigravityBuild({ executable, deadline: Date.now() + 5000 }, { expected });
  assert.equal(verified.qualified, true);
  assert.equal(verified.sha256, expected.sha256);
  assert.equal(verified.size, expected.size);
  for (const mutation of [{ size: expected.size + 1 }, { sha256: '0'.repeat(64) }])
    assert.equal(
      (
        await antigravity.verifyAntigravityBuild(
          { executable, deadline: Date.now() + 5000 },
          { expected: { ...expected, ...mutation } },
        )
      ).qualified,
      false,
    );
  assert.equal(
    (await antigravity.verifyAntigravityBuild({ executable, deadline: Date.now() - 1 }, { expected })).qualified,
    false,
  );
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    (
      await antigravity.verifyAntigravityBuild(
        { executable, deadline: Date.now() + 5000, signal: controller.signal },
        { expected },
      )
    ).qualified,
    false,
  );
  // Even a matching small fixture cannot satisfy the production pinned build.
  assert.equal(
    (await antigravity.verifyAntigravityBuild({ executable, deadline: Date.now() + 5000 })).qualified,
    false,
  );
});

test('hash preflight consumes the caller deadline and expired or cancelled work cannot invoke ACP', async t => {
  const now = 1700000000000;
  t.mock.timers.enable({ apis: ['Date'], now });
  try {
    let calls = 0;
    const result = await runAntigravity(
      { ...request, timeoutMs: 100 },
      {
        ...trusted,
        verifyBuild: async options => {
          assert.equal(options.deadline, now + 100);
          t.mock.timers.setTime(now + 40);
          return { ...build };
        },
        runAcp: async options => {
          calls++;
          assert.equal(options.timeoutMs, 60);
          return { status: 'completed', text: 'ok', providerInvoked: true, usage: null };
        },
      },
    );
    assert.equal(result.status, 'completed');
    assert.equal(calls, 1);
    for (const abort of [false, true]) {
      t.mock.timers.setTime(now);
      const controller = new AbortController();
      let invoked = 0;
      const blocked = await runAntigravity(
        { ...request, timeoutMs: 100 },
        {
          ...trusted,
          signal: controller.signal,
          verifyBuild: async () => {
            if (abort) controller.abort();
            else t.mock.timers.setTime(now + 100);
            return { ...build };
          },
          runAcp: async () => {
            invoked++;
          },
        },
      );
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.reason, abort ? 'interrupted' : 'timeout');
      assert.equal(blocked.providerInvoked, false);
      assert.equal(invoked, 0);
    }
  } finally {
    t.mock.timers.reset();
  }
});
test('doctor bounds probes and does not execute models or user configuration', async () => {
  const calls = [];
  const report = await inspectAntigravity(
    { root, timeoutMs: 5000 },
    {
      execute: async options => {
        calls.push(options);
        return { status: 'passed', output: calls.length === 1 ? '1.2.5' : help };
      },
    },
  );
  assert.equal(report.installed, true);
  assert.equal(report.version, '1.2.5');
  assert.ok(calls.every(x => x.timeoutMs <= 5000 && x.maxOutputBytes <= 32768));
  assert.ok(report.blockers.some(x => /usage|quota/i.test(x)));
});
test('missing or malformed executable responses remain unavailable', async () => {
  assert.equal(
    (
      await inspectAntigravity(
        { root },
        {
          execute: async () => {
            throw Error('ENOENT');
          },
        },
      )
    ).installed,
    false,
  );
  assert.equal(
    (await inspectAntigravity({ root }, { execute: async () => ({ status: 'passed', output: 'unexpected' }) })).version,
    null,
  );
});
test('invalid invocation never launches a probe', async () => {
  for (const options of [
    { root: 'relative', prompt: 'hi' },
    { root, prompt: '' },
    { root, prompt: 'hi', sessionId: 'elsewhere' },
    { root, prompt: 'hi', readOnly: 'false' },
    { root, prompt: 'hi', timeoutMs: Infinity },
  ]) {
    const result = await runAntigravity(options, {
      execute: async () => {
        assert.fail('must not run');
      },
    });
    assert.equal(result.reason, 'invalid_options');
    assert.equal(result.providerInvoked, false);
  }
});
test('documented result uses cumulative cache-inclusive input and output totals', () => {
  const parsed = parseAntigravityEvents(
    line({ event: 'init', conversation_id: sid }) +
      line({
        event: 'result',
        result: {
          conversation_id: sid,
          status: 'SUCCESS',
          response: '{"findings":[]}',
          usage: {
            input_tokens: 10415,
            output_tokens: 657,
            thinking_tokens: 616,
            cache_read_tokens: 8113,
            total_tokens: 11072,
          },
        },
      }),
    { exitCode: 0 },
  );
  assert.equal(parsed.status, 'completed');
  assert.equal(parsed.sessionId, sid);
  assert.equal(parsed.usage.totalBudgetTokens, 11072);
  assert.equal(parsed.usage.cachedInputTokens, 8113);
  assert.equal(parsed.usage.scope, 'session_cumulative');
  assert.equal(parsed.usage.reasoningOutputTokens, 616);
});
test('generic ERROR and WAITING are never invented quota deadlines or completion', () => {
  for (const status of ['ERROR', 'WAITING', 'RUNNING', 'CANCELED']) {
    const result = parseAntigravityEvents(
      line({ event: 'result', result: { status, response: 'quota exceeded retry in 5 hours' } }),
      { exitCode: 0 },
    );
    assert.equal(result.status, 'blocked');
    assert.equal(result.notBefore, undefined);
  }
});
test('malformed counters and conflicting terminal envelopes fail closed', () => {
  const value = {
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: 'ok',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 11, thinking_tokens: 0, total_tokens: 15 },
    },
  };
  const result = parseAntigravityEvents(line(value), { exitCode: 0 });
  assert.equal(result.usage.accountingStatus, 'unknown');
  assert.equal(parseAntigravityEvents(line(value) + line(value), { exitCode: 0 }).status, 'blocked');
  assert.equal(parseAntigravityEvents(line(value), { exitCode: 1 }).status, 'blocked');
  assert.equal(parseAntigravityEvents('not json\n' + line(value), { exitCode: 0 }).status, 'blocked');
});
test('terminal session conflict and missing result cannot claim success', () => {
  assert.equal(
    parseAntigravityEvents(line({ event: 'init', conversation_id: sid }), { exitCode: 0 }).status,
    'blocked',
  );
  assert.equal(
    parseAntigravityEvents(
      line({ event: 'init', conversation_id: sid }) +
        line({
          event: 'result',
          result: { conversation_id: '22345678-1234-4234-8234-123456789abc', status: 'SUCCESS', response: 'ok' },
        }),
      { exitCode: 0 },
    ).status,
    'blocked',
  );
});
