import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTask, runTask, loadTask, readTaskSnapshot, statusReport } from '../scripts/chalko/harness.mjs';
import { readProductJourneys, productJourney } from '../scripts/chalko/product-journeys.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
const bad = () => ({
  schema: 1,
  id: 'visibility',
  criterion: 'The status is visible.',
  steps: [{ action: 'assertVisible', target: { selector: '#status' } }],
});
const usage = { inputTokens: 2, outputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, scope: 'call' };
async function fixture(t, answer = 42) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-invalid-journey-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks/added'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(join(root, 'app.js'), 'export const answer=' + answer + ';\n');
  await writeFile(
    join(root, 'checks/test.mjs'),
    "import assert from 'node:assert/strict';import {answer} from '../app.js';assert.equal(answer,43);",
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'unit', command: [process.execPath, 'checks/test.mjs'], journeys: true }] }),
  );
  return root;
}
async function review(o) {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
    broken = (await readFile(join(o.root, 'app.js'), 'utf8')).includes('42');
  // A scope that also holds app.js (the architecture pass picks it as an imported module) must give a verdict on the prior finding.
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      usage,
      text: JSON.stringify({
        reviewedFiles: files,
        reviewedCriteria: [],
        findings:
          broken && files.includes('app.js')
            ? [
                {
                  title: 'Wrong answer',
                  severity: 'high',
                  path: 'app.js',
                  line: 1,
                  expected: '43',
                  actual: '42',
                  reproduction: ['Run checks/test.mjs'],
                  evidence: ['The exported answer is 42.'],
                },
              ]
            : [],
      }),
    },
    () => broken,
  );
}
test('completed native mutation with an invalid journey is durably blocked without losing known usage or its repair round', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'fix', {
      adapter: 'codex',
      repairStrategy: 'native',
      trustChecks: true,
      concurrency: 1,
      maxIterations: 1,
    });
  let native = 0,
    prompt;
  await assert.doesNotReject(() =>
    runTask(state, {
      invokeAgent: async o => {
        if (o.readOnly) return review(o);
        native++;
        prompt = o.prompt;
        await writeFile(join(root, 'app.js'), 'export const answer=43;\n');
        await writeFile(join(root, 'checks/added/visibility.journey.json'), JSON.stringify(bad()));
        return { status: 'completed', usage, text: 'Synthetic mutation complete, validation not run.' };
      },
    }),
  );
  assert.equal(native, 1);
  assert.equal(state.status, 'blocked');
  assert.equal(state.pendingMutation, true);
  assert.equal(state.active, null);
  assert.equal(state.iterations, 1);
  assert.equal(state.repairs.length, 1);
  assert.equal(state.repairs[0].status, 'interrupted');
  assert.equal(state.usage.unknownCalls, 0);
  assert.ok(state.usage.totalBudgetTokens > 0);
  assert.match(state.stopReason, /journey/i);
  assert.match(state.stopReason, /visibility\.journey\.json/);
  assert.match(prompt, /assertVisible.*expected.*boolean/);
  const saved = await readTaskSnapshot(root);
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.pendingMutation, true);
  assert.equal(saved.iterations, 1);
  assert.equal(saved.calls, state.calls);
  const bytes = await readFile(join(root, '.chalko/task.json'), 'utf8'),
    report = await statusReport(saved);
  assert.equal(report.gate.status, 'Blocked');
  assert.equal(report.reviewedScopes, 0);
  assert.ok(report.checks.every(c => !c.current));
  assert.equal(report.timing.verifiedAt, null);
  assert.equal(report.metrics.verifiedResolvedFindings, 0);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), bytes, 'status is read-only');
  const resumed = await loadTask(root);
  await runTask(resumed, { invokeAgent: async () => assert.fail('pending mutation must not dispatch another call') });
  assert.equal(resumed.iterations, 1);
  assert.equal(resumed.repairs.length, 1);
  assert.equal(resumed.calls, saved.calls);
  assert.equal(
    JSON.parse(await readFile(join(root, 'checks/added/visibility.journey.json'), 'utf8')).steps[0].expected,
    undefined,
  );
});
test('read-only status and CLI reject newly invalid journeys instead of throwing or trusting prior Verified evidence', async t => {
  const root = await fixture(t, 43),
    state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(state, { invokeAgent: review });
  assert.equal(state.status, 'verified');
  await writeFile(join(root, 'checks/added/visibility.journey.json'), JSON.stringify(bad()));
  const bytes = await readFile(join(root, '.chalko/task.json'), 'utf8'),
    report = await statusReport(await readTaskSnapshot(root));
  assert.equal(report.gate.status, 'Blocked');
  assert.equal(report.discoveryFailure.path, 'checks/added/visibility.journey.json');
  assert.ok(report.checks.every(c => !c.current));
  assert.equal(report.timing.timeToVerifiedMs, null);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), bytes);
  const cli = await runCommand({
    command: [process.execPath, 'scripts/chalko.mjs', 'status', root, '--json'],
    cwd: process.cwd(),
    timeoutMs: 10000,
    maxOutputBytes: 32000,
  });
  assert.equal(cli.exitCode, 3, cli.output);
  assert.equal(JSON.parse(cli.output).gate.status, 'Blocked');
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), bytes);
});
test('unsupported consumers, too many plans, unsafe names and oversized plans block before any model dispatch', async t => {
  for (const kind of ['consumer', 'count', 'name', 'size']) {
    const root = await fixture(t, 43),
      state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
    const plan = bad();
    plan.steps[0].expected = true;
    if (kind === 'consumer') {
      const path = join(root, 'chalko.config.json'),
        config = JSON.parse(await readFile(path, 'utf8'));
      config.checks[0].journeys = false;
      await writeFile(path, JSON.stringify(config));
    }
    const paths = [];
    for (let i = 0; i < (kind === 'count' ? 9 : 1); i++) {
      const id = kind === 'count' ? 'visibility' + i : 'visibility',
        name = kind === 'name' ? 'unsafe name' : id,
        p = join(root, 'checks/added', name + '.journey.json'),
        text = JSON.stringify({ ...plan, id }) + (kind === 'size' ? ' '.repeat(17000) : '');
      await writeFile(p, text);
      paths.push([p, text]);
    }
    await assert.doesNotReject(() =>
      runTask(state, { invokeAgent: async () => assert.fail('invalid discovery must not dispatch') }),
    );
    assert.equal(state.status, 'blocked', kind);
    assert.equal(state.calls, 0, kind);
    assert.equal(state.pendingMutation, false, kind);
    const report = await statusReport(state);
    assert.equal(report.gate.status, 'Blocked', kind);
    assert.equal(report.discoveryFailure.code, 'invalid_product_journey', kind);
    for (const [p, text] of paths) assert.equal(await readFile(p, 'utf8'), text);
  }
});
test('journey file errors identify their input path and required assertion type without inventing a default', async t => {
  const root = await fixture(t),
    p = join(root, 'checks/added/visibility.journey.json');
  await writeFile(p, JSON.stringify(bad()));
  await assert.rejects(
    () => readProductJourneys(root),
    e =>
      e.code === 'invalid_product_journey' &&
      e.path === 'checks/added/visibility.journey.json' &&
      /assertVisible.*boolean/.test(e.message),
  );
  const valid = bad();
  valid.steps[0].expected = false;
  assert.equal(productJourney(valid).steps[0].expected, false);
  await writeFile(p, '{broken');
  await assert.rejects(
    () => readProductJourneys(root),
    e => e.code === 'invalid_product_journey' && e.path === 'checks/added/visibility.journey.json',
  );
});
