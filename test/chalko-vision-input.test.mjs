import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { reviewVisualImages } from '../scripts/chalko/visual-review.mjs';
const png = () =>
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfMcAAAAASUVORK5CYII=', 'base64');
const digest = b => createHash('sha256').update(b).digest('hex');
const image = (id = 'shot-a') => {
  const data = png();
  return { id, data, expectedHash: digest(data) };
};
const sid = '12345678-1234-4234-8234-123456789abc';
function provider(adapter) {
  const observed = { calls: 0, input: '', files: [], bytes: [] };
  const output =
    (adapter === 'codex'
      ? [
          { type: 'thread.started', thread_id: sid },
          {
            type: 'item.completed',
            item: { type: 'agent_message', text: '{"reviewedImages":["shot-a"],"findings":[]}' },
          },
          { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 10 } },
        ]
      : [
          { type: 'system', subtype: 'init', session_id: sid },
          {
            type: 'result',
            subtype: 'success',
            session_id: sid,
            result: '{"reviewedImages":["shot-a"],"findings":[]}',
            modelUsage: {
              model: { inputTokens: 4, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            },
          },
        ]
    )
      .map(v => JSON.stringify(v))
      .join('\n') + '\n';
  return {
    observed,
    prepareLaunch: async command => command,
    inspectMcp: async () => ({ status: 'passed', output: '[]' }),
    inspectLimits: async () => ({ classification: { kind: 'ready' } }),
    inspectVersion: async () => ({ status: 'passed', output: '2.1.302 (Claude Code)' }),
    spawn: (command, args, options) => {
      observed.calls++;
      observed.args = args;
      observed.options = options;
      for (let i = 0; i < args.length; i++)
        if (args[i] === '--image') {
          observed.files.push(args[i + 1]);
          observed.bytes.push(readFileSync(args[++i]));
        }
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      child.stdin = new Writable({
        write(chunk, encoding, done) {
          observed.input += chunk;
          done();
        },
      });
      child.stdin.once('finish', () =>
        queueMicrotask(() => {
          child.stdout.end(output);
          child.stderr.end();
          child.emit('close', 0, null);
        }),
      );
      return child;
    },
  };
}
test('Codex visual input passes exact image bytes through isolated argv files and removes only its temporary files', async () => {
  const input = image(),
    fixture = provider('codex');
  const result = await runAgent(
    {
      adapter: 'codex',
      root: process.cwd(),
      purpose: 'visual-review',
      readOnly: true,
      prompt: 'Inspect the attached UI.',
      imageInputs: [input],
    },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.equal(fixture.observed.files.length, 1);
  assert.deepEqual(fixture.observed.bytes[0], input.data);
  assert.ok(fixture.observed.args.includes('read-only'));
  assert.ok(fixture.observed.args.includes('shell_tool'));
  assert.equal(fixture.observed.options.shell, false);
  assert.equal(result.imageReceipts?.[0].sha256, input.expectedHash);
  assert.equal(result.imageReceipts[0].width, 1);
  assert.equal(result.imageReceipts[0].height, 1);
  assert.equal(result.imageCleanup?.complete, true);
  await assert.rejects(() => access(fixture.observed.files[0]), { code: 'ENOENT' });
  assert.ok(!JSON.stringify(result).includes(input.data.toString('base64')));
});
test('Claude visual input uses structured stream-json image blocks without file or shell tools', async () => {
  const input = image(),
    fixture = provider('claude');
  const result = await runAgent(
    {
      adapter: 'claude',
      root: process.cwd(),
      purpose: 'visual-review',
      readOnly: true,
      prompt: 'Inspect the attached UI.',
      imageInputs: [input],
    },
    fixture,
  );
  assert.equal(result.status, 'completed');
  assert.equal(fixture.observed.args[fixture.observed.args.indexOf('--input-format') + 1], 'stream-json');
  assert.equal(fixture.observed.args[fixture.observed.args.indexOf('--tools') + 1], '');
  const message = JSON.parse(fixture.observed.input);
  assert.equal(message.type, 'user');
  assert.equal(message.message.role, 'user');
  const block = message.message.content.find(b => b.type === 'image');
  assert.equal(block.source.type, 'base64');
  assert.equal(block.source.media_type, 'image/png');
  assert.deepEqual(Buffer.from(block.source.data, 'base64'), input.data);
  assert.equal(result.imageReceipts?.[0].sha256, input.expectedHash);
  assert.equal(fixture.observed.files.length, 0);
  assert.ok(!JSON.stringify(result).includes(input.data.toString('base64')));
});
test('malformed, changed or oversized visual inputs are rejected before provider invocation', async () => {
  const wrongSize = image();
  wrongSize.data.writeUInt32BE(9000, 16);
  wrongSize.expectedHash = digest(wrongSize.data);
  const invalid = [
    [],
    [image(), image()],
    [image('a'), image('b'), image('c'), image('d'), image('e')],
    [{ ...image(), expectedHash: '0'.repeat(64) }],
    [{ ...image(), data: 'file://secret.png' }],
    [wrongSize],
    [{ ...image(), id: '../secret' }],
    [{ ...image(), data: Buffer.from('not a PNG') }],
  ];
  for (const imageInputs of invalid) {
    const fixture = provider('codex'),
      result = await runAgent(
        { adapter: 'codex', root: process.cwd(), purpose: 'visual-review', prompt: 'Inspect.', imageInputs },
        fixture,
      );
    assert.equal(result.status, 'blocked');
    assert.equal(result.providerInvoked, false);
    assert.equal(fixture.observed.calls, 0);
  }
  for (const options of [
    { readOnly: false },
    { purpose: undefined },
    { adapter: 'antigravity' },
    { adapter: 'antigravity-sdk' },
  ]) {
    const fixture = provider('codex'),
      result = await runAgent(
        {
          adapter: 'codex',
          root: process.cwd(),
          purpose: 'visual-review',
          prompt: 'Inspect.',
          imageInputs: [image()],
          ...options,
        },
        fixture,
      );
    assert.equal(result.status, 'blocked');
    assert.equal(result.providerInvoked, false);
    assert.equal(fixture.observed.calls, 0);
  }
});
test('quota metadata preserves the typed wait and does not claim image review or lose cleanup', async () => {
  const fixture = provider('codex'),
    reset = '2099-01-01T00:00:00.000Z';
  fixture.inspectLimits = async () => ({
    classification: { kind: 'quota', retryAt: reset, reason: 'usage_limit_reached' },
  });
  const result = await runAgent(
    { adapter: 'codex', root: process.cwd(), purpose: 'visual-review', prompt: 'Inspect.', imageInputs: [image()] },
    fixture,
  );
  assert.equal(result.status, 'quota');
  assert.equal(result.retryAt, reset);
  assert.equal(result.providerInvoked, false);
  assert.equal(fixture.observed.calls, 0);
  assert.equal(result.usage, null);
  assert.equal(result.imageCleanup?.complete, true);
});
test('a completed provider response with missing visual coverage stays blocked and retains its real usage', async () => {
  const fixture = provider('codex'),
    result = await reviewVisualImages(
      { adapter: 'codex', root: process.cwd(), prompt: 'Inspect.', imageInputs: [image()] },
      fixture,
    );
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'invalid_visual_review');
  assert.equal(result.providerStatus, 'completed');
  assert.equal(result.providerInvoked, true);
  assert.equal(result.usage.totalBudgetTokens, 110);
  assert.equal(result.imageCleanup.complete, true);
  assert.equal(result.visualReview.status, 'incomplete');
});
test('image bytes are snapshotted before asynchronous preparation so caller mutation cannot alter the submitted image', async () => {
  const input = image(),
    expected = Buffer.from(input.data),
    fixture = provider('codex');
  const pending = runAgent(
    { adapter: 'codex', root: process.cwd(), purpose: 'visual-review', prompt: 'Inspect.', imageInputs: [input] },
    fixture,
  );
  input.data.fill(0);
  const result = await pending;
  assert.equal(result.status, 'completed');
  assert.deepEqual(fixture.observed.bytes[0], expected);
  assert.equal(result.imageReceipts[0].sha256, digest(expected));
});
