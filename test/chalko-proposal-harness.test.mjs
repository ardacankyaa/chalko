import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { applyRepairPlan } from '../scripts/chalko/repair-plan.mjs';
import {
  createTask,
  runTask,
  loadTask,
  saveTask,
  statusReport,
  selectRepairBatch,
} from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
const digest = s => createHash('sha256').update(s).digest('hex'),
  sid = '12345678-1234-4234-8234-123456789abc';
async function fixture(t, strategy = 'auto') {
  const root = await mkdtemp(join(tmpdir(), 'chalko-proposal-harness-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/test.mjs' } }),
  );
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'checks/test.mjs'),
    "import assert from 'node:assert/strict';import {answer}from'../app.js';assert.equal(answer,43);",
  );
  return {
    root,
    state: await createTask(root, 'fix', {
      adapter: 'codex',
      trustChecks: true,
      concurrency: 1,
      repairStrategy: strategy,
    }),
  };
}
async function review(o) {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
    source = await readFile(join(o.root, 'app.js'), 'utf8');
  const findings =
    files.includes('app.js') && source.includes('42')
      ? [
          {
            title: 'Wrong answer',
            severity: 'high',
            path: 'app.js',
            line: 1,
            expected: '43',
            actual: '42',
            reproduction: ['node checks/test.mjs'],
            evidence: ['app.js:1 exports 42'],
          },
        ]
      : [];
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      text: JSON.stringify({ findings, reviewedFiles: files }),
      usage: { inputTokens: 10, outputTokens: 5 },
      exitCode: 0,
    },
    () => source.includes('42'),
  );
}
async function proposal(o) {
  const source = await readFile(join(o.root, 'app.js'), 'utf8');
  return {
    status: 'completed',
    text: JSON.stringify({
      edits: [{ path: 'app.js', expectedHash: digest(source), content: source.replace('42', '43') }],
    }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
}
test('duplicate reports cannot crowd independent target files out of a bounded repair batch', () => {
  const records = [
    ...Array.from({ length: 5 }, (_, i) => ({ id: 'a' + i, path: 'a.js', line: 1, severity: 'high', status: 'open' })),
    { id: 'b', path: 'b.js', line: 2, severity: 'high', status: 'open' },
    { id: 'c', path: 'c.js', line: 3, severity: 'medium', status: 'open' },
    { id: 'done', path: 'd.js', line: 4, severity: 'critical', status: 'resolved' },
    { id: 'later', path: 'e.js', line: 5, severity: 'low', status: 'open' },
  ];
  const batch = selectRepairBatch(records);
  assert.deepEqual([...new Set(batch.map(f => f.path))], ['a.js', 'b.js', 'c.js', 'e.js']);
  assert.equal(
    batch.some(f => f.id === 'done'),
    false,
  );
  assert.ok(batch.length <= 12);
  assert.equal(records.length, 9);
});
test('auto repair plans stay read-only; host applies one edit and final real checks/reviews qualify', async t => {
  const { root, state } = await fixture(t);
  let plans = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        plans++;
        assert.equal(o.readOnly, true);
        return proposal(o);
      }
      assert.equal(o.readOnly, true, 'no native writable provider needed');
      return review(o);
    },
  });
  assert.equal(state.status, 'verified');
  assert.equal(plans, 1);
  assert.equal(state.pendingMutation, false);
  assert.equal(state.repairs[0].method, 'proposal');
  assert.equal(state.repairs[0].application.written[0].toHash, digest(await readFile(join(root, 'app.js'), 'utf8')));
  const report = await statusReport(state);
  assert.ok(report.checks.every(c => c.current && c.evidence.exitCode === 0));
  assert.equal(report.metrics.verifiedResolutionRate, 1);
});
test('quota during a read-only plan retains exact session and safely resumes without reconciliation', async t => {
  const { root, state } = await fixture(t);
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        await o.onSession(sid);
        return {
          status: 'quota',
          providerInvoked: true,
          sessionId: sid,
          reason: 'typed quota',
          retryAt: new Date(Date.now() + 60000).toISOString(),
          usage: { inputTokens: 2, outputTokens: 1 },
        };
      }
      return review(o);
    },
  });
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.pendingMutation, false);
  assert.equal(state.iterations, 0);
  assert.equal(state.repairs.length, 0);
  const restored = await loadTask(root);
  let resumed = false;
  const before = restored.calls;
  await runTask(restored, {
    executeCheck: () => {
      throw Error('No early check');
    },
    invokeAgent: () => {
      throw Error('No early proposal dispatch');
    },
  });
  assert.equal(restored.calls, before);
  assert.equal(restored.status, 'waiting_limit');
  restored.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(restored);
  await runTask(restored, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        assert.equal(o.sessionId, sid);
        resumed = true;
        return proposal(o);
      }
      return review(o);
    },
  });
  assert.equal(resumed, true);
  assert.equal(restored.status, 'verified');
});
test('malformed plans and attempts to edit checks stop before any write intent', async t => {
  for (const response of [
    'not json',
    JSON.stringify({ edits: [{ path: 'checks/test.mjs', expectedHash: '0'.repeat(64), content: 'process.exit(0)' }] }),
  ]) {
    const { root, state } = await fixture(t);
    await runTask(state, {
      invokeAgent: async o =>
        o.purpose === 'edit-proposal'
          ? { status: 'completed', text: response, usage: { inputTokens: 1, outputTokens: 1 } }
          : review(o),
    });
    assert.equal(state.status, 'blocked');
    assert.equal(state.pendingMutation, false);
    assert.equal(state.repairs.length, 0);
    assert.match(await readFile(join(root, 'app.js'), 'utf8'), /42/);
  }
});
test('an external edit during planning is preserved and cannot receive an obsolete proposed replacement', async t => {
  const { root, state } = await fixture(t);
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        const result = await proposal(o);
        await writeFile(join(root, 'app.js'), 'export const answer=44;\n');
        return result;
      }
      return review(o);
    },
  });
  assert.equal(state.status, 'blocked');
  assert.equal(state.pendingMutation, false);
  assert.match(await readFile(join(root, 'app.js'), 'utf8'), /44/);
});
test('pause during a completed plan prevents host writes', async t => {
  const { root, state } = await fixture(t);
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        state.status = 'paused';
        return proposal(o);
      }
      return review(o);
    },
  });
  assert.equal(state.status, 'paused');
  assert.equal(state.pendingMutation, false);
  assert.match(await readFile(join(root, 'app.js'), 'utf8'), /42/);
});
test('partial host application persists completed file receipts and requires reconciliation', async t => {
  const { root, state } = await fixture(t);
  await writeFile(join(root, 'helper.js'), 'export const value=1;\n');
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        const text = JSON.parse((await proposal(o)).text);
        text.edits.push({
          path: 'helper.js',
          expectedHash: digest('export const value=1;\n'),
          content: 'export const value=2;\n',
        });
        return { status: 'completed', text: JSON.stringify(text), usage: { inputTokens: 1, outputTokens: 1 } };
      }
      const r = await review(o),
        data = JSON.parse(r.text);
      if (data.reviewedFiles.includes('helper.js'))
        data.findings.push({
          title: 'Wrong helper',
          severity: 'high',
          path: 'helper.js',
          line: 1,
          expected: '2',
          actual: '1',
          reproduction: ['Read helper export'],
          evidence: ['helper.js:1'],
        });
      return { ...r, text: JSON.stringify(data) };
    },
    applyEdits: (scope, plan, options) =>
      applyRepairPlan(scope, plan, {
        ...options,
        onWrite: async receipt => {
          await options.onWrite(receipt);
          throw Error('Simulated interruption after first durable write');
        },
      }),
  });
  assert.equal(state.status, 'blocked');
  assert.equal(state.pendingMutation, true);
  assert.equal(state.repairApplication.written.length, 1);
  assert.equal(state.iterations, 1, 'interrupted writes still consume a repair round');
  assert.equal(state.repairs[0].status, 'interrupted');
  const restored = await loadTask(root);
  assert.equal(restored.pendingMutation, true);
  assert.equal(restored.repairApplication.written.length, 1);
  assert.match(await readFile(join(root, 'app.js'), 'utf8'), /43/);
  assert.match(await readFile(join(root, 'helper.js'), 'utf8'), /1/);
  assert.equal((await statusReport(restored)).gate.status, 'Blocked');
  await saveTask(restored);
  const again = await loadTask(root);
  assert.equal(again.iterations, 1);
  assert.equal(again.repairs.length, 1, 'recovery must not charge the same attempt twice');
});
test('auto native fallback uses saved permission and budget while proposal-only policy refuses it', async t => {
  for (const strategy of ['auto', 'proposal']) {
    const { root, state } = await fixture(t, strategy);
    let native = 0;
    await runTask(state, {
      invokeAgent: async o => {
        if (o.purpose === 'edit-proposal')
          return {
            status: 'completed',
            text: '{"needsNative":true,"reason":"Requires additional supporting edits"}',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        if (o.readOnly) return review(o);
        assert.equal(o.registeredProductChecks, false, 'host validation must not be duplicated in a native mutation');
        native++;
        await writeFile(join(root, 'app.js'), 'export const answer=43;\n');
        return { status: 'completed', text: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    });
    assert.equal(native, strategy === 'auto' ? 1 : 0);
    assert.equal(state.status, strategy === 'auto' ? 'verified' : 'blocked');
    if (strategy === 'proposal') assert.equal(state.pendingMutation, false);
  }
});
