import test from 'node:test';
import assert from 'node:assert/strict';
import { runCommand } from '../scripts/chalko/process.mjs';
test('bounded private command input reaches stdin without appearing in execution evidence', async () => {
  const input = Buffer.from('chalko-private-test-value');
  const r = await runCommand({
    command: [
      'node',
      '-e',
      "let n=0;process.stdin.on('data',b=>n+=b.length);process.stdin.on('end',()=>console.log(n));",
    ],
    cwd: process.cwd(),
    input,
  });
  assert.equal(r.status, 'passed', r.reason);
  assert.equal(r.output.trim(), String(input.length));
  assert.ok(!JSON.stringify(r).includes(input.toString()));
});
test('oversized or unsupported command input blocks before execution', async () => {
  for (const input of [Buffer.alloc(65537), {}, 'x'.repeat(65537)]) {
    const r = await runCommand({
      command: ['node', '-e', "console.log('should-not-start')"],
      cwd: process.cwd(),
      input,
    });
    assert.equal(r.status, 'blocked');
    assert.ok(!r.output.includes('should-not-start'));
  }
});
test('early input-pipe close is a settled command result', async () => {
  const r = await runCommand({
    command: ['node', '-e', 'process.exit(0)'],
    cwd: process.cwd(),
    input: Buffer.alloc(65536),
    timeoutMs: 5000,
  });
  assert.equal(r.status, 'passed');
  assert.equal(r.exitCode, 0);
});
