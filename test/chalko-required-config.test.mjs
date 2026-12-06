import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
test('normal CLI discovery requires and actually executes a custom check even when config marks it optional', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-required-config-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'app.mjs'), 'export const value=1;');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        {
          id: 'custom',
          required: false,
          command: [process.execPath, '-e', 'process.stdout.write("required-check-ran")'],
        },
      ],
    }),
  );
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  assert.equal(state.manifest.checks[0].required, true);
  await runTask(state, {
    invokeAgent: async options => {
      const paths = JSON.parse(options.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1 },
        text: JSON.stringify({ findings: [], reviewedFiles: paths }),
      };
    },
  });
  const report = await statusReport(state);
  assert.equal(report.gate.status, 'Verified');
  const evidence = state.evidence.find(e => e.checkId === 'custom');
  assert.equal(evidence.exitCode, 0);
  const log = JSON.parse(await readFile(join(root, evidence.log), 'utf8'));
  assert.equal(log.output, 'required-check-ran');
});
