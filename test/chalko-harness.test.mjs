import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, loadTask, saveTask, statusReport, sourceBatches } from '../scripts/chalko/harness.mjs';
import { suppliedPriorFindings, withVerdicts } from './support/prior-verdicts.mjs';
import { hash } from '../scripts/chalko/evidence.mjs';
const fixture = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  return root;
};
test('quota preflight probes do not spend model-call budget or make token accounting unknown', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1, maxTokens: 1000 });
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async () => ({
      status: 'quota',
      providerInvoked: false,
      retryAt: new Date(Date.now() + 1000).toISOString(),
      reason: 'usage_limit_reached',
    }),
  });
  assert.equal(s.status, 'waiting_limit');
  assert.equal(s.calls, 0);
  assert.equal(s.usage.unknownCalls, 0);
  s.retryAt = new Date(0).toISOString();
  await runTask(s, { executeCheck: success, invokeAgent: review });
  assert.equal(s.status, 'verified');
  assert.equal(s.calls, 2);
  assert.equal(s.resumeAfterQuota, undefined);
  assert.equal(s.retryAt, undefined);
});
test('repair quota before model invocation remains automatically resumable without reconciliation', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'fix', {
      repairStrategy: 'native',
      adapter: 'codex',
      trustChecks: true,
      concurrency: 1,
    });
  const finding = {
    title: 'Wrong value',
    severity: 'high',
    path: 'app.js',
    line: 1,
    expected: '43',
    actual: '42',
    reproduction: ['Inspect answer'],
    evidence: ['app.js:1'],
  };
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      if (!o.readOnly)
        return {
          status: 'quota',
          providerInvoked: false,
          reason: 'usage_limit_reached',
          retryAt: new Date(Date.now() + 1000).toISOString(),
        };
      const r = await review(o),
        d = JSON.parse(r.text);
      d.findings = d.reviewedFiles.includes('app.js') ? [finding] : [];
      return { ...r, text: JSON.stringify(d) };
    },
  });
  assert.equal(s.status, 'waiting_limit');
  assert.equal(s.pendingMutation, false);
  assert.equal(s.iterations, 0);
  assert.equal(s.repairs.length, 0);
  assert.equal(s.calls, 2);
  assert.equal((await loadTask(root)).pendingMutation, false);
});
test('architecture source coverage retains runtime limitations without rejecting fully inspected assigned files', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        d = JSON.parse(r.text);
      d.unreviewed = ['Browser screenshots not taken', 'unassigned/other.md'];
      return { ...r, text: JSON.stringify(d) };
    },
  });
  assert.equal(s.status, 'verified');
  assert.deepEqual(s.reviews[0].coverageLimits, ['Browser screenshots not taken', 'unassigned/other.md']);
});
test('a contradictory unreviewed assigned path still blocks source coverage', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        d = JSON.parse(r.text);
      d.unreviewed = ['app.js'];
      return { ...r, text: JSON.stringify(d) };
    },
  });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /coverage/);
});
test('relative assigned-path aliases with reasons cannot bypass contradictory coverage rejection', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        d = JSON.parse(r.text);
      d.unreviewed = ['./app.js: unreadable'];
      return { ...r, text: JSON.stringify(d) };
    },
  });
  assert.equal(s.status, 'blocked');
});
test('crashed in-flight provider usage remains unknown and blocks strict capped redispatch', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, maxTokens: 1000 });
  s.calls = 1;
  s.active = { kind: 'review', ids: ['source-0'] };
  s.inFlight = { one: { jobId: 'source-0', adapter: 'codex', startedAt: new Date().toISOString() } };
  await saveTask(s);
  const restored = await loadTask(root);
  assert.equal(restored.usage.unknownCalls, 1);
  assert.deepEqual(restored.inFlight, {});
  let calls = 0;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async () => {
      calls++;
      return review({ prompt: '' });
    },
  });
  assert.equal(calls, 0);
  assert.match(restored.stopReason, /Token budget/);
  await saveTask(restored);
  assert.equal((await loadTask(root)).usage.unknownCalls, 1);
});
test('every real provider dispatch checkpoints uncertainty before invoking and clears it after telemetry', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const snapshot = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
      assert.equal(Object.keys(snapshot.inFlight).length, 1);
      return review(o);
    },
  });
  assert.equal(s.status, 'verified');
  assert.deepEqual(s.inFlight, {});
  assert.equal(s.usage.unknownCalls, 0);
});
const success = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'actual fixture check',
});
const review = async options => {
  const paths = JSON.parse(options.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'Fixture source inspection' }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
};
test('latest-revision command evidence and all source scopes are required; unchanged source reviews are cached', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let calls = 0,
    checks = 0;
  const deps = {
    executeCheck: async o => {
      checks++;
      return success(o);
    },
    invokeAgent: async o => {
      calls++;
      return review(o);
    },
  };
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(calls, 2);
  assert.equal(checks, 1);
  await runTask(s, deps);
  assert.equal(calls, 2);
  assert.equal(checks, 1);
  await writeFile(join(root, 'app.js'), 'export const answer=43;\n');
  assert.equal((await statusReport(s)).gate.status, 'Needs review');
  await runTask(s, deps);
  assert.equal(checks, 2);
  assert.equal(calls, 4);
  assert.equal(s.status, 'verified');
  assert.ok(s.evidence.every(e => e.exitCode === 0 && e.log));
});
test('checks-only is explicitly incomplete, even with passing tests', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  await runTask(s, { executeCheck: success });
  assert.equal(s.status, 'needs_review');
  assert.ok(s.gate.reasons.some(r => r.includes('unreviewed')));
});
test('quota session survives checkpoint reload and continues without another task prompt', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  const id = '12345678-1234-1234-1234-123456789012';
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      await o.onSession(id);
      return {
        status: 'quota',
        sessionId: id,
        reason: 'typed limit',
        retryAt: new Date(Date.now() + 60000).toISOString(),
      };
    },
  });
  assert.equal(s.status, 'waiting_limit');
  let restored = await loadTask(root);
  let received;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async () => assert.fail('must wait for the saved deadline'),
  });
  assert.equal(restored.status, 'waiting_limit');
  assert.equal(restored.retryAtSource, 'provider');
  restored.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(restored);
  restored = await loadTask(root);
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async o => {
      received ??= o.sessionId;
      return review(o);
    },
  });
  assert.equal(received, id);
  assert.equal(restored.status, 'verified');
});
test('incomplete agent coverage cannot satisfy the gate', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async () => ({ status: 'completed', text: '{"findings":[],"reviewedFiles":[]}' }),
  });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /coverage/);
});
test('concurrent checkpoints are serialized and keep valid persistent state', async t => {
  const root = await fixture(t),
    s = await createTask(root);
  await Promise.all(
    Array.from({ length: 12 }, (_, i) => {
      s.calls = i;
      return saveTask(s);
    }),
  );
  assert.equal((await loadTask(root)).calls, 11);
  assert.equal(await readFile(join(root, '.chalko/.gitignore'), 'utf8'), '*\n');
});
test('repair changing tests is blocked and checkpoint remains recoverable', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'app.test.js'), '// original tests\n');
  const s = await createTask(root, 'fix', { repairStrategy: 'native', adapter: 'codex', trustChecks: true });
  const finding = {
    title: 'Broken answer',
    severity: 'high',
    path: 'app.js',
    line: 1,
    expected: '43',
    actual: '42',
    reproduction: ['Read answer'],
    evidence: ['app.js:1'],
  };
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      if (o.readOnly) {
        const r = await review(o);
        const data = JSON.parse(r.text);
        r.text = JSON.stringify({ ...data, findings: data.reviewedFiles.includes('app.js') ? [finding] : [] });
        return r;
      }
      await writeFile(join(root, 'app.test.js'), '// tests removed\n');
      return { status: 'completed', text: '{}', exitCode: 0 };
    },
  });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /tests\/quality/);
  assert.ok(s.checkpoint);
  assert.equal((await loadTask(root)).pendingMutation, true);
});

test('deleted or modified execution logs cannot support Verified', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, { executeCheck: success, invokeAgent: review });
  assert.equal(s.status, 'verified');
  await writeFile(join(root, s.evidence[0].log), '{"forged":"passed"}');
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Needs review');
  assert.ok(report.gate.reasons.some(r => r.includes('altered')));
});
test('a manually fixed defect is resolved only by a fresh review of its path', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  const finding = {
    title: 'Broken answer',
    severity: 'medium',
    path: 'app.js',
    line: 1,
    expected: '43',
    actual: '42',
    reproduction: ['Read answer'],
    evidence: ['app.js:1'],
  };
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        data = JSON.parse(r.text);
      r.text = JSON.stringify({ ...data, findings: data.reviewedFiles.includes('app.js') ? [finding] : [] });
      return r;
    },
  });
  assert.equal(s.findings[0].status, 'open');
  await writeFile(join(root, 'app.js'), 'export const answer=43;\n');
  // A fresh review that omits the explicit verdict never resolves the finding, even though the file changed and nothing is reported.
  await runTask(s, { executeCheck: success, invokeAgent: review });
  assert.notEqual(s.findings[0].status, 'resolved');
  assert.notEqual(s.status, 'verified');
  assert.match(s.stopReason, /explicit verdict/);
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
  s.status = 'pending';
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const fixed = (await readFile(join(root, 'app.js'), 'utf8')).includes('43');
      return withVerdicts(o.prompt, await review(o), () => !fixed);
    },
  });
  assert.equal(s.findings[0].status, 'resolved');
  assert.equal(s.status, 'verified');
  assert.equal(s.findings[0].resolution.method, 'explicit-review-verdict');
  assert.equal((await statusReport(s)).metrics.verifiedResolvedFindings, 1);
  await writeFile(join(root, 'app.js'), 'export const answer=44;\n');
  assert.equal((await statusReport(s)).metrics.verifiedResolvedFindings, 0);
});
test('thrown repair failure persists an explicit blocker and uncertain mutation', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'fix', { repairStrategy: 'native', adapter: 'codex', trustChecks: true });
  const finding = {
    title: 'Broken answer',
    severity: 'medium',
    path: 'app.js',
    line: 1,
    expected: '43',
    actual: '42',
    reproduction: ['Read answer'],
    evidence: ['app.js:1'],
  };
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      if (!o.readOnly) throw Error('connection gone');
      const r = await review(o),
        data = JSON.parse(r.text);
      r.text = JSON.stringify({ ...data, findings: data.reviewedFiles.includes('app.js') ? [finding] : [] });
      return r;
    },
  });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /Repair process failed/);
  assert.equal((await loadTask(root)).pendingMutation, true);
});

test('repair cannot add a configuration override that weakens validation', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'fix', { repairStrategy: 'native', adapter: 'codex', trustChecks: true });
  const finding = {
    title: 'Broken answer',
    severity: 'medium',
    path: 'app.js',
    line: 1,
    expected: '43',
    actual: '42',
    reproduction: ['Read answer'],
    evidence: ['app.js:1'],
  };
  let repaired = false;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      if (!o.readOnly) {
        repaired = true;
        await writeFile(join(root, 'app.js'), 'export const answer=43;\n');
        await writeFile(
          join(root, 'chalko.config.json'),
          JSON.stringify({ checks: [{ id: 'test', command: ['node', '-e', 'process.exit(0)'] }] }),
        );
        return { status: 'completed', text: '{}' };
      }
      const r = await review(o),
        data = JSON.parse(r.text);
      r.text = JSON.stringify({
        ...data,
        findings: !repaired && data.reviewedFiles.includes('app.js') ? [finding] : [],
      });
      return r;
    },
  });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /quality/);
  assert.equal(s.pendingMutation, true);
});
test('active-work time budget survives a checkpoint and does not silently restart on resume', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, maxMinutes: 1 });
  s.activeMs = 60001;
  await saveTask(s);
  const resumed = await loadTask(root);
  let executed = 0;
  await runTask(resumed, {
    executeCheck: async o => {
      executed++;
      return success(o);
    },
    invokeAgent: review,
  });
  assert.equal(executed, 0);
  assert.equal(resumed.status, 'needs_review');
  assert.match(resumed.stopReason, /budget/);
});

async function splitFixture(t) {
  const root = await fixture(t);
  await import('node:fs/promises').then(fs => fs.mkdir(join(root, 'src')));
  for (let i = 0; i < 13; i++)
    await writeFile(join(root, 'src', String(i).padStart(2, '0') + '.js'), 'export const value=1;\n');
  await writeFile(join(root, 'src/z.js'), 'export const broken=true;\n');
  return root;
}
const zFinding = {
  title: 'Defect in caller',
  severity: 'high',
  path: 'src/z.js',
  line: 1,
  expected: 'working helper',
  actual: 'broken helper',
  reproduction: ['Read caller and helper'],
  evidence: ['src/z.js:1'],
};
test('a previously resolved defect is rediscovered when defective source is restored', async t => {
  const root = await splitFixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        data = JSON.parse(r.text),
        broken = (await readFile(join(root, 'src/z.js'), 'utf8')).includes('true');
      r.text = JSON.stringify({
        ...data,
        findings: broken && data.reviewedFiles.includes('src/z.js') ? [zFinding] : [],
      });
      return withVerdicts(o.prompt, r, () => broken);
    },
  };
  await runTask(s, deps);
  assert.equal(s.findings[0].status, 'open');
  await writeFile(join(root, 'src/z.js'), 'export const broken=false;\n');
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  await writeFile(join(root, 'src/z.js'), 'export const broken=true;\n');
  await runTask(s, deps);
  assert.notEqual(s.status, 'verified');
  assert.equal(s.findings[0].status, 'open');
  assert.equal((await statusReport(s)).metrics.recordedRegressions, 1);
});

test('a former source finding needs fresh behavior evidence at a related current path', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'app.js'), "export {answer} from './old.js';\n");
  await writeFile(join(root, 'old.js'), 'export const answer=41;\n');
  await writeFile(join(root, 'other.js'), 'export const unrelated=true;\n');
  const options = {
    adapter: 'codex',
    trustChecks: true,
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
    concurrency: 1,
  };
  let s = await createTask(root, 'audit', options),
    evidence = 'other.js:1 The old implementation was deleted.',
    expectedStatus = 'resolved';
  const finding = {
    title: 'Incorrect answer',
    severity: 'high',
    path: 'old.js',
    line: 1,
    expected: '42',
    actual: '41',
    reproduction: ['Read the exported answer'],
    evidence: ['old.js:1'],
  };
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        d = JSON.parse(r.text);
      d.reviewedObjectives = ['source', 'architecture', 'security'];
      if (d.reviewedFiles.includes('old.js')) d.findings.push(finding);
      d.priorFindings = suppliedPriorFindings(o.prompt).map(f => ({ id: f.id, status: expectedStatus, evidence }));
      return { ...r, text: JSON.stringify(d) };
    },
  };
  await runTask(s, deps);
  assert.equal(s.findings[0].status, 'open');
  const id = s.findings[0].id;
  await rename(join(root, 'old.js'), join(root, 'moved.js'));
  await writeFile(join(root, 'app.js'), "export {answer} from './moved.js';\n");
  await runTask(s, deps);
  assert.equal(s.status, 'needs_review');
  assert.equal(s.findings[0].status, 'open');
  assert.equal(s.reviews.at(-1).priorVerdicts[id], 'unresolved');
  evidence = 'moved.js:1 The old implementation is gone.';
  await writeFile(join(root, 'app.js'), "// Check moved source.\nexport {answer} from './moved.js';\n");
  await runTask(s, deps);
  assert.equal(s.reviews.at(-1).priorVerdicts[id], 'unresolved');
  assert.equal(s.findings[0].path, 'old.js', 'an unchanged move cannot settle or re-anchor a false resolved verdict');
  await rm(join(root, 'moved.js'));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  s = await loadTask(root);
  evidence = 'app.js:999 The public export still exists and now returns 42 rather than 41.';
  await runTask(s, deps);
  assert.equal(s.reviews.at(-1).priorVerdicts[id], 'unresolved');
  assert.equal(s.findings[0].path, 'old.js');
  await writeFile(join(root, 'app.js'), 'export const answer=42; // Current implementation.\n');
  evidence = 'app.js:1 The public export still exists and now returns 42 rather than 41.';
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(s.findings[0].id, id);
  assert.equal(s.findings[0].path, 'old.js');
  assert.equal(s.findings[0].resolution.currentPath, 'app.js');
  assert.equal((await statusReport(s)).metrics.verifiedResolvedFindings, 1);
  s.findings[0].resolution.currentLine = 999;
  const altered = await statusReport(s);
  assert.notEqual(altered.gate.status, 'Verified', 'saved summary cannot change the raw reviewer citation');
  assert.equal(altered.metrics.verifiedResolvedFindings, 0);
  s.findings[0].resolution.currentLine = 1;
  const settled = s.reviews.at(-1);
  delete settled.priorVerdicts[id];
  const lost = await statusReport(s);
  assert.notEqual(lost.gate.status, 'Verified');
  assert.match(lost.gate.reasons.join('; '), /Current source resolution needs fresh evidence/);
  assert.equal(lost.metrics.verifiedResolvedFindings, 0);
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  await writeFile(join(root, 'app.js'), 'export const answer=41;\n');
  expectedStatus = 'unresolved';
  evidence = 'app.js:1 The same public export returns 41 again.';
  await runTask(s, deps);
  assert.equal(s.status, 'needs_review');
  assert.equal(s.findings[0].path, 'app.js');
  assert.equal(s.findings[0].id, id);
});
test('archive overflow keeps a full review and reopens exact and corroborated recurring IDs after reload', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'other.js'), 'export const stable=true;\n');
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
    concurrency: 1,
  });
  const exact = {
    title: 'Wrong answer',
    severity: 'low',
    path: 'app.js',
    line: 1,
    expected: '42',
    actual: '41',
    reproduction: ['Read answer'],
    evidence: ['app.js:1'],
  };
  const prior = {
    title: 'Logout fails and keeps the stale session when the server call errors',
    severity: 'low',
    path: 'app.js',
    line: 2,
    expected: 'Session cleared on logout',
    actual: 'Session is retained',
    reproduction: ['Trigger logout during an outage'],
    evidence: ['app.js:2'],
  };
  const reworded = { ...prior, title: 'Logout fails and keeps the local session when the server call errors' };
  const id = f => hash([f.path, f.line, f.title]).slice(0, 20);
  const provider = async o => {
    const result = await review(o),
      data = JSON.parse(result.text),
      current = await readFile(join(root, 'app.js'), 'utf8');
    data.reviewedObjectives = ['source', 'architecture', 'security'];
    if (current.includes('answer=41')) data.findings.push(exact);
    if (current.includes('retainSession=true')) data.findings.push(reworded);
    return withVerdicts(o.prompt, { ...result, text: JSON.stringify(data) });
  };
  await runTask(state, { executeCheck: success, invokeAgent: provider });
  assert.equal(state.status, 'verified');
  assert.ok(state.reviewDeltaBase);
  const historical = {
    method: 'explicit-review-verdict',
    revision: state.revision,
    jobId: state.reviewJobs[0].id,
    evidence: 'Historical fixture receipt',
    log: state.reviews[0].log,
    logHash: state.reviews[0].logHash,
  };
  for (let i = 0; i < 120; i++)
    state.findings.push({
      id: 'old-' + i,
      status: 'resolved',
      severity: 'high',
      path: 'app.js',
      line: 3,
      title: 'Previously fixed ' + i,
      expected: 'x',
      actual: 'y',
      resolution: historical,
    });
  for (const finding of [exact, prior])
    state.findings.push({ ...finding, id: id(finding), status: 'resolved', resolution: historical });
  state.findings.push({
    id: 'active',
    status: 'open',
    severity: 'low',
    path: 'app.js',
    line: 3,
    title: 'Pending check',
    expected: 'x',
    actual: 'y',
  });
  await saveTask(state);
  await writeFile(
    join(root, 'app.js'),
    'export const answer=41;\nexport const retainSession=true;\nexport const activeCheck=true;\n',
  );
  const restored = await loadTask(root);
  let calls = 0;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      const supplied = suppliedPriorFindings(o.prompt).map(f => f.id);
      assert.ok(supplied.includes('active'));
      assert.ok(!supplied.includes(id(exact)) && !supplied.includes(id(prior)));
      assert.ok(JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]).includes('other.js'));
      return provider(o);
    },
  });
  assert.equal(calls, 1);
  const report = await statusReport(restored),
    record = restored.reviews.at(-1);
  assert.equal(report.gate.status, 'Needs review');
  assert.equal(record.transport.mode, 'inline');
  assert.equal(record.transport.deltaFallback, 'resolved-history-overflow');
  assert.equal(record.priorVerdicts.active, 'resolved');
  assert.ok(record.findings.includes(id(exact)) && record.findings.includes(id(prior)));
  for (const found of [exact, prior]) {
    const stored = restored.findings.find(f => f.id === id(found));
    assert.equal(stored.status, 'open');
    assert.equal(stored.resolution, undefined);
  }
  assert.ok(!restored.findings.some(f => f.id === id(reworded)));
  assert.equal(report.metrics.recordedRegressions, 2);
  const historicalOnly = restored.findings.filter(
    f => f.status === 'resolved' && !Object.hasOwn(record.priorVerdicts, f.id),
  );
  assert.ok(historicalOnly.length > 0);
  assert.ok(historicalOnly.every(f => f.resolution.revision === historical.revision));
  assert.equal(
    report.metrics.verifiedResolvedFindings,
    Object.values(record.priorVerdicts).filter(v => v === 'resolved').length,
  );
  await writeFile(
    join(root, 'app.js'),
    'export const answer=42;\nexport const retainSession=false;\nexport const activeCheck=true;\n',
  );
  await runTask(restored, { executeCheck: success, invokeAgent: provider });
  assert.equal((await statusReport(restored)).gate.status, 'Verified');
  assert.ok(restored.findings.every(f => f.status === 'resolved'));
  assert.equal(restored.reviews.at(-1).priorVerdicts[id(exact)], 'resolved');
  assert.equal(restored.reviews.at(-1).priorVerdicts[id(prior)], 'resolved');
  const spent = restored.calls;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async () => assert.fail('unchanged scope must keep its review'),
  });
  assert.equal(restored.calls, spent);
});
test('an external helper fix requeues an unchanged caller scope with pending findings', async t => {
  const root = await splitFixture(t);
  await writeFile(join(root, 'src/z.js'), "import {value} from './00.js';\nexport const broken=value===1;\n");
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let callerReviews = 0;
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        data = JSON.parse(r.text),
        broken = (await readFile(join(root, 'src/00.js'), 'utf8')).includes('=1');
      if (data.reviewedFiles.includes('src/z.js')) callerReviews++;
      r.text = JSON.stringify({
        ...data,
        findings: broken && data.reviewedFiles.includes('src/z.js') ? [zFinding] : [],
      });
      return withVerdicts(o.prompt, r, () => broken);
    },
  };
  await runTask(s, deps);
  await writeFile(join(root, 'src/00.js'), 'export const value=2;\n');
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.ok(callerReviews >= 2);
});
test('a changed command under a stable check ID must execute even when its config is Git-ignored', async t => {
  const root = await fixture(t),
    { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, '.gitignore'), 'chalko.config.json\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'custom', command: ['node', '-e', 'console.log(1)'] }] }),
  );
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let custom = 0;
  const deps = {
    executeCheck: async o => {
      if (o.command.includes('console.log(1)') || o.command.includes('console.log(2)')) custom++;
      return success(o);
    },
    invokeAgent: review,
  };
  await runTask(s, deps);
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'custom', command: ['node', '-e', 'console.log(2)'] }] }),
  );
  await runTask(s, deps);
  assert.equal(custom, 2);
  assert.equal(s.status, 'verified');
});
test('a passing cached command reconciles a previous failed finding after an interrupted checkpoint', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, { executeCheck: success, invokeAgent: review });
  s.findings.push({
    id: 'check:test',
    jobId: 'check:test',
    path: 'package.json',
    status: 'open',
    title: 'Previous failed command',
    severity: 'high',
  });
  await saveTask(s);
  const restored = await loadTask(root);
  await runTask(restored, { executeCheck: success, invokeAgent: review });
  assert.equal(restored.findings[0].status, 'resolved');
  assert.equal(restored.status, 'verified');
});

test('Skill Engine loads the bundled review skill instead of silently using generic fallback', async t => {
  const root = await fixture(t),
    s = await createTask(root);
  const { hash } = await import('../scripts/chalko/evidence.mjs');
  assert.equal(
    s.skillHash,
    hash(await readFile(new URL('../skills/harness-review/SKILL.md', import.meta.url), 'utf8')),
  );
});
test('corrupt checkpoint execution budgets fail closed before dispatch', async t => {
  const root = await fixture(t),
    s = await createTask(root);
  s.options.concurrency = 0;
  await saveTask(s);
  await assert.rejects(() => loadTask(root), /concurrency|options|budget/i);
});

test('status immediately rejects a newly required ignored policy check', async t => {
  const root = await fixture(t),
    { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, '.gitignore'), 'chalko.config.json\n');
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, { executeCheck: success, invokeAgent: review });
  assert.equal(s.status, 'verified');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'new-check', command: ['node', '-e', 'process.exit(1)'] }] }),
  );
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Needs review');
  assert.ok(report.checks.some(c => c.id === 'new-check'));
});

test('a previously clean caller is re-reviewed after a helper change introduces a new defect', async t => {
  const root = await splitFixture(t);
  await writeFile(join(root, 'src/z.js'), "import {value} from './00.js';\nexport const broken=value!==1;\n");
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let callerReviews = 0;
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        data = JSON.parse(r.text),
        broken = (await readFile(join(root, 'src/00.js'), 'utf8')).includes('=2');
      if (data.reviewedFiles.includes('src/z.js')) callerReviews++;
      r.text = JSON.stringify({
        ...data,
        findings: broken && data.reviewedFiles.includes('src/z.js') ? [zFinding] : [],
      });
      return r;
    },
  };
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  await writeFile(join(root, 'src/00.js'), 'export const value=2;\n');
  await runTask(s, deps);
  assert.notEqual(s.status, 'verified');
  assert.equal(s.findings[0].status, 'open');
  assert.ok(callerReviews >= 2);
});
test('an edit re-reviews only the scopes that contain or import it; unrelated scopes keep their review', async t => {
  const root = await splitFixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    reviewed = [];
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o);
      reviewed.push(...JSON.parse(r.text).reviewedFiles);
      return r;
    },
  };
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.ok(reviewed.includes('src/z.js'));
  reviewed.length = 0;
  await writeFile(join(root, 'src/00.js'), 'export const value=2;\n');
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.ok(reviewed.includes('src/00.js'));
  assert.ok(!reviewed.includes('src/z.js'), 'the scope holding only src/z.js neither changed nor imports src/00.js');
});
test('an abruptly interrupted execution reserves elapsed time during checkpoint recovery', async t => {
  const root = await fixture(t),
    s = await createTask(root);
  s.activeMs = 100;
  s.execution = {
    id: 'fixture',
    startedAt: new Date(Date.now() - 2000).toISOString(),
    initialActiveMs: 100,
    remainingMs: 5000,
  };
  s.active = { kind: 'review', ids: ['source-0'] };
  await saveTask(s);
  const restored = await loadTask(root);
  assert.ok(restored.activeMs >= 2100);
  assert.ok(restored.activeMs <= 5100);
  assert.equal(restored.execution, null);
});
/** A crashed run saved its last checkpoint 20 s after it started, then nothing ran for an hour. Resuming counts the recorded
 * active work and excludes the offline hour, so the wall-time budget is not exhausted. */
async function crashedCheckpoint(t, { inFlight } = {}) {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, maxMinutes: 60 });
  s.activeMs = 100;
  const started = Date.now() - 3600000;
  s.execution = {
    id: 'crashed',
    startedAt: new Date(started).toISOString(),
    initialActiveMs: 100,
    remainingMs: 3600000 - 100,
  };
  s.active = { kind: 'review', ids: ['source-0'] };
  if (inFlight)
    s.inFlight = {
      one: {
        jobId: 'source-0',
        adapter: 'codex',
        startedAt: new Date(started + 20000).toISOString(),
        stage: 'source-review',
        ...inFlight,
      },
    };
  await saveTask(s);
  const file = join(root, '.chalko/task.json'),
    saved = JSON.parse(await readFile(file, 'utf8'));
  saved.updatedAt = new Date(started + 20000).toISOString();
  await writeFile(file, JSON.stringify(saved, null, 2));
  return root;
}
test('crash recovery charges active time only up to the last checkpoint, not the time the process was dead', async t => {
  const restored = await loadTask(await crashedCheckpoint(t));
  assert.ok(restored.activeMs >= 20100 && restored.activeMs <= 21100, 'charged ' + restored.activeMs);
  assert.equal(restored.execution, null);
  const note = restored.events.findLast(e => e.type === 'execution-recovered');
  assert.ok(note, 'the uncharged gap is recorded, not hidden');
  assert.ok(note.detail.unaccountedMs >= 3570000);
  assert.equal(note.detail.bound, 'last-checkpoint');
});
test('crash recovery adds an in-flight call its own time limit, because the call may have run that long', async t => {
  const restored = await loadTask(await crashedCheckpoint(t, { inFlight: { timeoutMs: 300000 } }));
  assert.ok(restored.activeMs >= 320100 && restored.activeMs <= 321100, 'charged ' + restored.activeMs);
  assert.equal(restored.events.findLast(e => e.type === 'execution-recovered').detail.bound, 'in-flight-call-limit');
});
test('crash recovery keeps charging until now for an in-flight call without a recorded limit (older checkpoints)', async t => {
  const restored = await loadTask(await crashedCheckpoint(t, { inFlight: {} }));
  assert.ok(restored.activeMs >= 3599000, 'charged ' + restored.activeMs);
});
test('crash recovery adds a running check its process limit, because checkAll saves only before and after a check', async t => {
  const root = await crashedCheckpoint(t),
    file = join(root, '.chalko/task.json'),
    saved = JSON.parse(await readFile(file, 'utf8'));
  saved.active = { kind: 'check', ids: ['test'] };
  saved.options.timeoutMs = 180000;
  await writeFile(file, JSON.stringify(saved, null, 2));
  const restored = await loadTask(root);
  assert.ok(restored.activeMs >= 200100 && restored.activeMs <= 201100, 'charged ' + restored.activeMs);
  assert.equal(restored.events.findLast(e => e.type === 'execution-recovered').detail.bound, 'running-check-limit');
});
test('crash recovery records its bound even for a checkpoint without an events list', async t => {
  const root = await crashedCheckpoint(t),
    file = join(root, '.chalko/task.json'),
    saved = JSON.parse(await readFile(file, 'utf8'));
  delete saved.events;
  await writeFile(file, JSON.stringify(saved, null, 2));
  const restored = await loadTask(root);
  assert.ok(restored.activeMs <= 21100);
  assert.equal(restored.events.at(-1).type, 'execution-recovered');
});
test('crash recovery charges until now when any of several in-flight calls lacks a recorded limit', async t => {
  const root = await crashedCheckpoint(t, { inFlight: { timeoutMs: 300000 } }),
    file = join(root, '.chalko/task.json'),
    saved = JSON.parse(await readFile(file, 'utf8'));
  saved.inFlight.two = { ...saved.inFlight.one, jobId: 'source-1' };
  delete saved.inFlight.two.timeoutMs;
  await writeFile(file, JSON.stringify(saved, null, 2));
  const restored = await loadTask(root);
  assert.ok(restored.activeMs >= 3599000, 'charged ' + restored.activeMs);
});
test('a resumed run after a long crash still has its unspent wall-time budget', async t => {
  const restored = await loadTask(await crashedCheckpoint(t));
  let calls = 0;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      return review(o);
    },
  });
  assert.doesNotMatch(String(restored.stopReason), /Wall time/);
  assert.ok(calls > 0);
});
test('a dispatched call checkpoints its time limit with the in-flight record', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  const limits = [];
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const snapshot = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
      limits.push(...Object.values(snapshot.inFlight).map(f => f.timeoutMs));
      return review(o);
    },
  });
  assert.ok(limits.length > 0 && limits.every(ms => Number.isSafeInteger(ms) && ms > 0), JSON.stringify(limits));
});

test('repair cannot rewrite an arbitrary real validation entry script to manufacture success', async t => {
  const root = await fixture(t);
  await import('node:fs/promises').then(fs => fs.mkdir(join(root, 'scripts')));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node scripts/validate.mjs' } }),
  );
  await writeFile(
    join(root, 'scripts/validate.mjs'),
    "import {answer} from '../app.js'; if(answer!==43) process.exit(1);\n",
  );
  const s = await createTask(root, 'fix', { repairStrategy: 'native', adapter: 'codex', trustChecks: true });
  await runTask(s, {
    invokeAgent: async o => {
      if (o.readOnly) return review(o);
      await writeFile(join(root, 'scripts/validate.mjs'), 'process.exit(0);\n');
      return { status: 'completed', text: '{}' };
    },
  });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /quality/);
  assert.ok(s.evidence.some(e => e.exitCode === 1));
  assert.match(await readFile(join(root, 'app.js'), 'utf8'), /42/);
});
test('blocked source scope does not skip independent later scopes', async t => {
  const root = await fixture(t);
  await import('node:fs/promises').then(fs => fs.mkdir(join(root, 'src')));
  for (let i = 0; i < 31; i++) await writeFile(join(root, 'src', i + '.js'), 'export const answer=1;\n');
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let calls = 0;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      return calls === 1 ? { status: 'completed', text: '{}' } : review(o);
    },
  });
  assert.equal(s.status, 'blocked');
  assert.equal(calls, s.reviewJobs.length);
  assert.ok(s.reviews.some(r => r.jobId === 'architecture-security'));
});
test('typed quota wins over a simultaneous scope-report failure and preserves its deadline', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 2 });
  let calls = 0;
  const retryAt = new Date(Date.now() + 3600000).toISOString();
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async () =>
      ++calls === 1 ? { status: 'quota', retryAt, reason: 'typed rate limit' } : { status: 'completed', text: '{}' },
  });
  assert.equal(s.status, 'waiting_limit');
  assert.equal(s.retryAt, retryAt);
});
test('cached Claude input consumes the strict post-call budget before another worker dispatch', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'claude', trustChecks: true, maxTokens: 100, concurrency: 3 });
  let calls = 0;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      const r = await review(o);
      r.usage = {
        scope: 'call',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 1000,
        cacheWriteInputTokens: 100,
      };
      return r;
    },
  });
  assert.equal(calls, 1);
  assert.equal(s.usage.totalBudgetTokens, 1115);
  assert.notEqual(s.status, 'verified');
});

test('a shell cwd change cannot hide a validator rewrite from the final gate', async t => {
  const root = await fixture(t);
  await import('node:fs/promises').then(fs => fs.mkdir(join(root, 'scripts')));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'cd scripts && node validate.mjs' } }),
  );
  await writeFile(
    join(root, 'scripts/validate.mjs'),
    "import {answer} from '../app.js'; if(answer!==43) process.exit(1);\n",
  );
  const s = await createTask(root, 'fix', { repairStrategy: 'native', adapter: 'codex', trustChecks: true });
  await runTask(s, {
    invokeAgent: async o => {
      if (o.readOnly) return review(o);
      await writeFile(join(root, 'scripts/validate.mjs'), 'process.exit(0);\n');
      return { status: 'completed', text: '{}' };
    },
  });
  assert.equal(s.status, 'blocked');
  assert.equal(s.pendingMutation, true);
  assert.match(s.stopReason, /quality/);
  assert.ok(s.evidence.some(e => e.exitCode === 1));
  assert.match(await readFile(join(root, 'app.js'), 'utf8'), /42/);
  assert.equal((await statusReport(s)).metrics.verifiedResolvedFindings, 0);
});
test('legacy Claude usage is migrated before a capped task can dispatch another worker', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'claude', trustChecks: true, maxTokens: 100 });
  s.usage = { inputTokens: 10, outputTokens: 5, unknownCalls: 0 };
  let calls = 0;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      return review(o);
    },
  });
  assert.equal(calls, 0);
  assert.equal(s.status, 'needs_review');
  assert.equal(s.usage.unknownCalls, 1);
});
test('unchanged findings-bearing audit observations are reused without pretending they are clean', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  let calls = 0;
  const finding = {
    title: 'Known wrong answer',
    severity: 'high',
    path: 'app.js',
    line: 1,
    expected: '43',
    actual: '42',
    reproduction: ['Read app.js'],
    evidence: ['app.js:1'],
  };
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      const r = await review(o),
        data = JSON.parse(r.text);
      r.text = JSON.stringify({ ...data, findings: o.prompt.includes('source review:') ? [finding] : [] });
      return r;
    },
  };
  await runTask(s, deps);
  const before = calls;
  assert.equal(s.status, 'needs_review');
  await runTask(s, deps);
  assert.equal(calls, before);
  assert.equal(s.status, 'needs_review');
  assert.equal(s.findings[0].status, 'open');
  assert.ok(s.gate.reasons.some(r => r.includes('findings')));
});
test('provider sessions are not replayed into a different adapter', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  const id = '12345678-1234-4234-8234-123456789abc';
  let calls = 0;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      if (calls++ === 0) {
        await o.onSession(id);
        return { status: 'blocked', reason: 'timeout', sessionId: id };
      }
      return review(o);
    },
  });
  const restored = await loadTask(root);
  restored.options.adapter = 'claude';
  let foreign = false;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async o => {
      foreign ||= o.sessionId === id;
      return review(o);
    },
  });
  assert.equal(foreign, false);
  assert.equal(restored.status, 'verified');
});
test('legacy sessions without an adapter binding are discarded instead of guessed', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  s.reviewJobs[0].sessionId = '12345678-1234-4234-8234-123456789abc';
  let observed;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      observed ??= o.sessionId;
      return review(o);
    },
  });
  assert.equal(observed, undefined);
});
test('pause during an in-flight review preserves its completed observation and stops later dispatch', async t => {
  const root = await splitFixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  let calls = 0;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      s.status = 'paused';
      s.stopReason = 'User paused while a review was running';
      await saveTask(s);
      return review(o);
    },
  });
  assert.equal(calls, 1);
  assert.equal(s.status, 'paused');
  assert.equal(s.reviews.length, 1);
  assert.equal((await loadTask(root)).status, 'paused');
});

test('status counts current review coverage and downgrades old verified state after source edits', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, { executeCheck: success, invokeAgent: review });
  assert.equal((await statusReport(s)).reviewedScopes, 2);
  await writeFile(join(root, 'app.js'), 'export const answer=43;\n');
  const r = await statusReport(s);
  assert.equal(r.status, 'needs_review');
  assert.equal(r.reviewedScopes, 0);
  assert.ok(r.checks.every(c => c.current === false));
});
test('missing review logs and changed ignored command policy cannot retain current progress', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, { executeCheck: success, invokeAgent: review });
  await rm(join(root, s.reviews[0].log));
  assert.equal((await statusReport(s)).reviewedScopes, 1);
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'test', command: ['node', '-e', 'process.exit(1)'] }] }),
  );
  assert.ok((await statusReport(s)).checks.every(c => c.current === false));
});
test('explicit resume clears a previous interrupt reason instead of silently refusing new work', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  s.status = 'paused';
  s.stopReason = 'User interrupted the CLI';
  await saveTask(s);
  const restored = await loadTask(root);
  restored.status = 'pending';
  let calls = 0;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      return review(o);
    },
  });
  assert.equal(restored.status, 'verified');
  assert.equal(calls, restored.reviewJobs.length);
});

test('quota reported by an in-flight worker remains recorded even when the user pauses first', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  const retryAt = new Date(Date.now() + 3600000).toISOString();
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async () => {
      s.status = 'paused';
      s.stopReason = 'User interrupted the CLI';
      return { status: 'quota', reason: 'typed rate limit', retryAt };
    },
  });
  assert.equal(s.status, 'paused');
  assert.equal(s.retryAt, retryAt);
  assert.equal(s.resumeAfterQuota, true);
  const restored = await loadTask(root);
  restored.status = 'waiting_limit';
  let calls = 0;
  await runTask(restored, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      return review(o);
    },
  });
  assert.equal(calls, 0);
});
test('a saved quota wait without a valid reset deadline blocks instead of retrying, and a future one waits without dispatch', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let calls = 0;
  const agent = async () => {
    calls++;
    return { status: 'completed', text: '{}' };
  };
  Object.assign(s, { status: 'waiting_limit', resumeAfterQuota: true, retryAt: 'not a date' });
  await runTask(s, { executeCheck: success, invokeAgent: agent });
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /no valid reset deadline/);
  assert.equal(calls, 0);
  Object.assign(s, {
    status: 'pending',
    resumeAfterQuota: true,
    retryAt: new Date(Date.now() + 3600000).toISOString(),
    stopReason: null,
  });
  await runTask(s, { executeCheck: success, invokeAgent: agent });
  assert.equal(s.status, 'waiting_limit');
  assert.equal(calls, 0);
});
test('no provider dispatch happens once the wall-time budget has been spent', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, maxMinutes: 1 });
  let calls = 0;
  s.activeMs = 60000;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async () => {
      calls++;
      return { status: 'completed', text: '{}' };
    },
  });
  assert.equal(calls, 0);
  assert.equal(s.calls, 0);
  assert.notEqual(s.status, 'verified');
});
test('source scopes are grouped by directory, so an edit or an added file moves boundaries only inside its own group', () => {
  const files = [
    ...Array.from({ length: 14 }, (_, i) => 'src/domain/d' + String(i).padStart(2, '0') + '.ts'),
    ...Array.from({ length: 5 }, (_, i) => 'src/screens/s' + i + '.tsx'),
    'src/theme.ts',
    'scripts/build.mjs',
    'package.json',
    ...Array.from({ length: 4 }, (_, i) => 'docs/doc' + i + '.md'),
  ];
  const sizes = Object.fromEntries(files.map(f => [f, 1000])),
    view = b => Object.fromEntries(b.map(x => [x.id, x.files.join(',')]));
  const before = view(sourceBatches(files, sizes));
  assert.deepEqual(Object.keys(before), [
    'source-src-domain',
    'source-src-domain-2',
    'source-src-screens',
    'source-src',
    'source-other',
    'source-docs',
  ]);
  assert.equal(before['source-src'], 'src/theme.ts', 'a loose file folds into its top directory');
  assert.equal(
    before['source-other'],
    'scripts/build.mjs,package.json',
    'groups under three files fold into one shared scope',
  );
  const grown = view(sourceBatches(files, { ...sizes, 'src/domain/d03.ts': 70000 }));
  for (const id of ['source-src-screens', 'source-src', 'source-other', 'source-docs'])
    assert.equal(grown[id], before[id], id + ' keeps its files when a domain file grows');
  const added = view(
    sourceBatches([...files.slice(0, 14), 'src/domain/d99.ts', ...files.slice(14)], {
      ...sizes,
      'src/domain/d99.ts': 1000,
    }),
  );
  for (const id of ['source-src-screens', 'source-src', 'source-other', 'source-docs'])
    assert.equal(added[id], before[id], id + ' keeps its files when a domain file is added');
  assert.deepEqual(
    sourceBatches(['src/a.mjs', 'checks/t.mjs', 'package.json'], {
      'src/a.mjs': 10,
      'checks/t.mjs': 10,
      'package.json': 10,
    }),
    [{ id: 'source-0', files: ['src/a.mjs', 'checks/t.mjs', 'package.json'] }],
    'an inventory that fits one scope stays one job',
  );
});
test('an unrelated edit keeps the review and open finding of an unchanged scope; the edited scope is re-reviewed', async t => {
  const root = await splitFixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    reviewed = [];
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const r = await review(o),
        data = JSON.parse(r.text);
      reviewed.push(...data.reviewedFiles);
      r.text = JSON.stringify({ ...data, findings: data.reviewedFiles.includes('src/z.js') ? [zFinding] : [] });
      return withVerdicts(o.prompt, r, () => true);
    },
  };
  await runTask(s, deps);
  const finding = s.findings.find(f => f.path === 'src/z.js');
  assert.equal(finding.status, 'open');
  reviewed.length = 0;
  await writeFile(join(root, 'src/05.js'), 'export const value=5;\n');
  await runTask(s, deps);
  assert.ok(reviewed.includes('src/05.js'), 'the edited scope is re-reviewed');
  assert.ok(!reviewed.includes('src/z.js'), 'the scope holding only the open finding is not');
  assert.equal(s.findings.find(f => f.path === 'src/z.js').status, 'open');
  assert.notEqual(s.status, 'verified');
});
test('a completed review that runs again after its evidence went stale starts a fresh provider session', async t => {
  const root = await splitFixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    dispatched = [];
  let n = 0;
  const helperFinding = { ...zFinding, title: 'Defect in helper', path: 'src/00.js' };
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        own = paths.includes('src/z.js');
      dispatched.push({ own, session: o.sessionId });
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(++n).padStart(12, '0');
      await o.onSession(id);
      // The scope holding src/z.js reads the helper and reports the helper's defect, so the finding is that scope's to re-verify.
      const broken = (await readFile(join(root, 'src/00.js'), 'utf8')).includes('=1'),
        reviewedFiles = own ? [...paths, 'src/00.js'] : paths;
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          sessionId: id,
          usage: { inputTokens: 10, outputTokens: 5 },
          exitCode: 0,
          text: JSON.stringify({ findings: broken && own ? [helperFinding] : [], reviewedFiles, summary: 'fixture' }),
        },
        () => broken,
      );
    },
  };
  await runTask(s, deps);
  assert.ok(dispatched.some(d => d.own));
  dispatched.length = 0;
  await writeFile(join(root, 'src/00.js'), 'export const value=2;\n');
  await runTask(s, deps);
  const again = dispatched.filter(d => d.own);
  assert.equal(again.length, 1, 'the scope that reported the helper finding is re-reviewed');
  assert.equal(again[0].session, undefined);
});
test('a scope that only read a file with a finding pending verification keeps its review', async t => {
  // After an edit to src/screens/categories.tsx, source-src must not be re-reviewed only because its reviewer had read
  // src/screens/account.tsx, whose low finding belongs to the edited scope. The edited scope owns that finding's verification;
  // the other scope's re-review is not asked for its verdict.
  const root = await splitFixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    dispatched = [];
  const helperFinding = { ...zFinding, title: 'Defect in helper', path: 'src/00.js' };
  const deps = {
    executeCheck: success,
    invokeAgent: async o => {
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        own = paths.includes('src/z.js'),
        helper = paths.includes('src/00.js'),
        source = o.prompt.includes('source review:');
      dispatched.push({ own, helper, source });
      const broken = (await readFile(join(root, 'src/00.js'), 'utf8')).includes('=1'),
        reviewedFiles = own ? [...paths, 'src/00.js'] : paths;
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          usage: { inputTokens: 10, outputTokens: 5 },
          exitCode: 0,
          text: JSON.stringify({
            findings: broken && helper && source ? [helperFinding] : [],
            reviewedFiles,
            summary: 'fixture',
          }),
        },
        () => broken,
      );
    },
  };
  await runTask(s, deps);
  assert.equal(s.findings.find(f => f.path === 'src/00.js').status, 'open');
  assert.ok(dispatched.some(d => d.own));
  dispatched.length = 0;
  await writeFile(join(root, 'src/00.js'), 'export const value=2;\n');
  await runTask(s, deps);
  assert.ok(
    dispatched.some(d => d.helper && d.source && !d.own),
    "the scope holding the finding's file is re-reviewed and gives its verdict",
  );
  assert.ok(!dispatched.some(d => d.own), 'the scope that only read the helper keeps its review');
  assert.equal(s.findings.find(f => f.path === 'src/00.js').status, 'resolved');
  assert.equal(s.status, 'verified', s.stopReason);
});
test('the architecture pass takes package.json, server files and the most imported modules, not the first paths alphabetically', async () => {
  const { architectureFiles } = await import('../scripts/chalko/harness.mjs');
  const files = [
    'package.json',
    ...Array.from({ length: 12 }, (_, i) => 'scripts/build-' + i + '.mjs'),
    'server/auth.mjs',
    'src/theme.ts',
    'src/ui.tsx',
    'src/app/_layout.tsx',
    'src/app/index.tsx',
    'tests/a.test.ts',
  ];
  const fileImports = {
    'src/ui.tsx': ['src/theme.ts'],
    'src/app/index.tsx': ['src/ui.tsx', 'src/theme.ts'],
    'src/app/_layout.tsx': ['src/theme.ts'],
    'tests/a.test.ts': ['src/ui.tsx'],
  };
  const picked = architectureFiles({ files, fileImports });
  assert.deepEqual(picked.slice(0, 4), ['package.json', 'server/auth.mjs', 'src/theme.ts', 'src/ui.tsx']);
  assert.ok(!picked.some(f => f.startsWith('scripts/') || f.startsWith('tests/')));
  assert.deepEqual(
    architectureFiles({ files, fileImports: {} }).slice(0, 2),
    ['package.json', 'scripts/build-0.mjs'],
    'without an import graph the old path rule applies',
  );
});
test('the architecture pass gets its files inline like source scopes, not a 24 KB excerpt', async () => {
  const { buildReviewJobs } = await import('../scripts/chalko/harness.mjs');
  const files = Array.from({ length: 30 }, (_, i) => 'src/f' + i + '.js'),
    manifest = {
      root: '/r',
      files,
      fileHashes: Object.fromEntries(files.map(f => [f, 'h'])),
      fileSizes: Object.fromEntries(files.map(f => [f, 30000])),
      fileContextBytes: Object.fromEntries(files.map(f => [f, 30100])),
      stack: ['JavaScript'],
      checks: [],
      criteriaFiles: [],
      policyHash: 'p',
    };
  assert.equal(buildReviewJobs(manifest, 's').find(j => j.kind === 'architecture').contextBytes, 80000);
});
test('a project of standalone pages gets no empty architecture pass; its source scopes cover every file', async () => {
  // Native A/B 2026-12-05: a one-page sales report got an architecture scope with no files that explored the whole folder and never
  // completed in the delta round, so the gate could not verify.
  const { buildReviewJobs } = await import('../scripts/chalko/harness.mjs');
  const files = ['rapor.html', 'satislar.csv'],
    manifest = {
      root: '/r',
      files,
      fileHashes: Object.fromEntries(files.map(f => [f, 'h'])),
      fileSizes: { 'rapor.html': 80000, 'satislar.csv': 60000 },
      fileContextBytes: { 'rapor.html': 80100, 'satislar.csv': 60100 },
      stack: ['HTML'],
      checks: [],
      criteriaFiles: [],
      policyHash: 'p',
    };
  const jobs = buildReviewJobs(manifest, 's');
  assert.ok(!jobs.some(j => j.kind === 'architecture'));
  assert.deepEqual(jobs.flatMap(j => j.files).sort(), files);
  const withSrc = {
    ...manifest,
    files: [...files, 'src/a.js'],
    fileHashes: { ...manifest.fileHashes, 'src/a.js': 'h' },
  };
  withSrc.fileSizes = { ...manifest.fileSizes, 'src/a.js': 100 };
  withSrc.fileContextBytes = { ...manifest.fileContextBytes, 'src/a.js': 100 };
  assert.ok(
    buildReviewJobs(withSrc, 's').some(j => j.kind === 'architecture'),
    'other projects keep the architecture pass',
  );
});
test('a pending failed check reruns without repeating a current source review', async t => {
  const root = await fixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  let checkRuns = 0,
    sourceCalls = 0;
  const deps = {
    executeCheck: async o => {
      const result = await success(o);
      return ++checkRuns <= 2 ? { ...result, status: 'failed', exitCode: 1 } : result;
    },
    invokeAgent: async o => {
      sourceCalls++;
      return review(o);
    },
  };
  await runTask(s, deps);
  assert.equal(s.status, 'needs_review');
  assert.equal(sourceCalls, 2);
  const finding = s.findings.find(f => f.id === 'check:test');
  assert.equal(finding.path, 'package.json');
  finding.status = 'pending_verification';
  await saveTask(s);
  const restored = await loadTask(root);
  await runTask(restored, deps);
  assert.equal(checkRuns, 3);
  assert.equal(sourceCalls, 2);
  assert.equal(restored.findings[0].status, 'resolved');
  assert.equal(restored.status, 'verified');
});
for (const origin of ['visual', 'uiux'])
  test('pending ' + origin + ' findings do not repeat current source reviews', async t => {
    const root = await fixture(t),
      s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
    await runTask(s, { executeCheck: success, invokeAgent: review });
    assert.equal(s.status, 'verified');
    const ids = s.reviews.map(r => r.log);
    s.findings.push({
      id: origin + ':fixture',
      origin,
      jobId: 'visual-diagnosis',
      path: 'app.js',
      line: 1,
      status: 'pending_verification',
      title: 'Separate rendered evidence needed',
      severity: 'medium',
    });
    await saveTask(s);
    const restored = await loadTask(root);
    await runTask(restored, {
      executeCheck: success,
      invokeAgent: () => assert.fail('Current source reviews should be retained'),
    });
    assert.deepEqual(
      restored.reviews.map(r => r.log),
      ids,
    );
    assert.equal(restored.findings[0].status, 'pending_verification');
    assert.equal((await statusReport(restored)).gate.status, 'Needs review');
  });
