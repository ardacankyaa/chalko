import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAgentCommand } from '../scripts/chalko/agents.mjs';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import * as testRunsModule from '../scripts/chalko/test-runs.mjs';
test('Claude native repairs deny protected manifest writes while retaining read and source edit tools', () => {
  for (const sessionId of [undefined, '12345678-1234-1234-1234-123456789012']) {
    const c = buildAgentCommand({
      adapter: 'claude',
      root: process.cwd(),
      readOnly: false,
      sessionId,
      protectedPaths: ['package.json', 'checks/a[1].mjs'],
    });
    const settings = JSON.parse(c[c.indexOf('--settings') + 1]);
    assert.ok(settings.permissions.deny.includes('Edit(/package.json)'));
    assert.ok(settings.permissions.deny.includes('Edit(/checks/a\\[1\\].mjs)'));
    assert.ok(!settings.permissions.deny.includes('Read(/package.json)'));
    assert.equal(c[c.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
    assert.equal(c[c.indexOf('--disallowedTools') + 1], 'mcp__*');
  }
});
test('invalid protected paths fail before constructing a provider invocation', () => {
  for (const protectedPaths of ['package.json', ['../package.json'], ['/package.json'], ['x\\y'], ['a\nb'], ['a//b']])
    assert.throws(
      () => buildAgentCommand({ adapter: 'claude', root: process.cwd(), readOnly: false, protectedPaths }),
      /protected paths/i,
    );
});
test('native repair receives current protected files and additive-test instructions; bypass still blocks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-protected-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;');
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    repairStrategy: 'native',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
  });
  let observed;
  await runTask(state, {
    executeCheck: async () => ({ exitCode: 0, output: 'ok', durationMs: 1 }),
    invokeAgent: async o => {
      if (o.readOnly) {
        const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          text: JSON.stringify({
            reviewedFiles: files,
            reviewedCriteria: [],
            findings: files.includes('app.js')
              ? [
                  {
                    title: 'Wrong value',
                    severity: 'high',
                    path: 'app.js',
                    line: 1,
                    expected: '43',
                    actual: '42',
                    reproduction: ['Read app.js'],
                    evidence: ['42'],
                  },
                ]
              : [],
          }),
        };
      }
      observed = o;
      // Simulate a provider bypass; downstream integrity checks must remain strict.
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ scripts: { test: 'node -e "process.exit(0)" && node checks/added/new.test.mjs' } }),
      );
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'done' };
    },
  });
  assert.ok(observed.protectedPaths.includes('package.json'));
  assert.match(observed.prompt, /Protected paths \(read-only\):/);
  assert.match(observed.prompt, /automatically discovers.*checks\/added/);
  // The agent must know these tests cannot write files or start processes.
  assert.equal(typeof testRunsModule.ISOLATED_REGRESSION_LIMITS, 'string');
  assert.ok(observed.prompt.includes(testRunsModule.ISOLATED_REGRESSION_LIMITS));
  assert.equal(state.status, 'blocked');
  assert.equal(state.pendingMutation, true);
  assert.match(state.stopReason, /changed or removed tests/);
  assert.match(await readFile(join(root, 'package.json'), 'utf8'), /new.test/);
});
