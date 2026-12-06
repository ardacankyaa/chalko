import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAcceptArguments, acceptCommand, readAccepted } from '../scripts/chalko/accept.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
// Synthetic fixtures only: fake reviewers and checks, never provider or participant evidence.
async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-accept-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/app.mjs'), 'export const value=1;\n');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node src/app.mjs' } }),
  );
  return root;
}
const success = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'fixture',
});
const old = {
  title: 'Old helper edge case',
  severity: 'low',
  path: 'src/app.mjs',
  line: 1,
  expected: 'a',
  actual: 'b',
  reproduction: ['read'],
  evidence: ['src/app.mjs:1'],
};
const reviewer = async o => {
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    usage: { inputTokens: 1, outputTokens: 1 },
    exitCode: 0,
    text: JSON.stringify({
      findings: [old],
      reviewedFiles: paths,
      reviewedObjectives: ['source', 'architecture', 'security'],
      summary: 'fixture',
    }),
  };
};
const sink = () => {
  const s = {
    text: '',
    write(x) {
      s.text += x;
    },
  };
  return s;
};
async function reviewed(t) {
  const root = await project(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(s, { executeCheck: success, invokeAgent: reviewer });
  return { root, s };
}

test('accept arguments default to listing and reject conflicting choices', () => {
  assert.equal(parseAcceptArguments([]).list, true);
  assert.equal(parseAcceptArguments(['--all']).all, true);
  assert.deepEqual(parseAcceptArguments(['--id', 'a', '--id', 'b']).ids, ['a', 'b']);
  assert.throws(() => parseAcceptArguments(['--all', '--clear']), /Choose one/);
  assert.throws(() => parseAcceptArguments(['--id']), /Missing/);
  assert.throws(() => parseAcceptArguments(['--yes']), /Unknown/);
});
test('accepting needs an interactive terminal; listing does not', async t => {
  const { root, s } = await reviewed(t),
    out = sink(),
    err = sink(),
    id = s.findings[0].id;
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root]), root },
      { stdin: { isTTY: false }, stdout: out, stderr: err },
    ),
    0,
  );
  assert.match(out.text, new RegExp(id));
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--all']), root },
      { stdin: { isTTY: false }, stdout: sink(), stderr: err },
    ),
    2,
  );
  assert.match(err.text, /interactive terminal/);
  assert.deepEqual(await readAccepted(root), []);
});
test('a person accepts all, one or none; unknown ids are refused and the file stays valid', async t => {
  const { root, s } = await reviewed(t),
    tty = { isTTY: true },
    id = s.findings[0].id;
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--id', 'nope']), root },
      { stdin: tty, stdout: sink(), stderr: sink() },
    ),
    1,
  );
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--all']), root },
      { stdin: tty, stdout: sink(), stderr: sink() },
    ),
    0,
  );
  const saved = await readAccepted(root);
  assert.deepEqual(
    saved.map(a => [a.id, a.path, a.severity]),
    [[id, 'src/app.mjs', 'low']],
  );
  assert.ok(saved[0].acceptedAt);
  await acceptCommand(
    { ...parseAcceptArguments([root, '--all']), root },
    { stdin: tty, stdout: sink(), stderr: sink() },
  );
  assert.equal((await readAccepted(root)).length, 1, 'accepting twice does not duplicate');
  await acceptCommand(
    { ...parseAcceptArguments([root, '--clear']), root },
    { stdin: tty, stdout: sink(), stderr: sink() },
  );
  assert.deepEqual(await readAccepted(root), []);
  await writeFile(join(root, '.chalko/accepted.json'), 'not json');
  assert.deepEqual(await readAccepted(root), []);
});
test('an accepted open finding stays listed but no longer blocks Verified; a new finding still does', async t => {
  const { s } = await reviewed(t);
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
  s.accepted = [{ id: s.findings[0].id }];
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Verified', report.gate.reasons.join('; '));
  assert.deepEqual(report.accepted, [s.findings[0].id]);
  assert.equal(report.findings[0].status, 'open');
  s.accepted = [{ id: 'something-else' }];
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
});
test("the gate pins acceptances at a session's first stop; a change during the session waits for the next session", async t => {
  const root = await project(t);
  let accepted = [{ id: 'a' }];
  const r = {
    gate: { status: 'Needs review', revision: 'r1', reasons: [], scope: 's' },
    checks: [],
    findings: [],
    visualReview: { configured: false, findings: [], opportunities: [], views: [] },
    reviewedScopes: 1,
    totalScopes: 1,
    coverageLimits: [],
    pendingMutation: false,
    stopReason: null,
  };
  const deps = () => ({
    env: {},
    readAccepted: async () => accepted,
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    runTask: async st => {
      seen.push((st.accepted ?? []).map(a => a.id));
      st.status = 'needs_review';
      return st;
    },
    statusReport: async () => r,
  });
  const seen = [],
    stop = (session, active) => ({
      session_id: session,
      transcript_path: 't',
      cwd: root,
      hook_event_name: 'Stop',
      stop_hook_active: active,
    });
  await runGate({ harness: 'claude', input: stop('s1', false), root, deps: deps() });
  accepted = [{ id: 'a' }, { id: 'b' }];
  await runGate({ harness: 'claude', input: stop('s1', true), root, deps: deps() });
  await runGate({ harness: 'claude', input: stop('s2', false), root, deps: deps() });
  assert.deepEqual(seen, [['a'], ['a'], ['a', 'b']]);
});
test('the gate report lists accepted findings separately and tells the person how to accept the rest', async t => {
  const root = await project(t);
  let accepted = [];
  const stop = session => ({
    session_id: session,
    transcript_path: 't',
    cwd: root,
    hook_event_name: 'Stop',
    stop_hook_active: false,
  });
  const deps = () => ({
    env: {},
    taskDeps: { executeCheck: success, invokeAgent: reviewer },
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    readAccepted: async () => accepted,
  });
  const run = await runGate({
    harness: 'claude',
    input: stop('s1'),
    root,
    options: { trustChecks: true },
    deps: deps(),
  });
  assert.equal(run.kind, 'low_only');
  let md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, /accept ".*" --list, then --all or --id ID/);
  const id = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8')).findings[0].id;
  accepted = [{ id }];
  const next = await runGate({
    harness: 'claude',
    input: stop('s2'),
    root,
    options: { trustChecks: true },
    deps: deps(),
  });
  assert.equal(next.kind, 'verified', next.message);
  md = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
  assert.match(md, /## Accepted by you\n- \[low\] src\/app\.mjs:1 Old helper edge case/);
});

test('CLI repair honors operator-accepted ambiguous findings without repairing them, while fix --new starts unlinked and does not establish verified truth for ambiguous closures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-accept-cli-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'src/verified.mjs'), 'export const buggy=true;\n');
  await writeFile(join(root, 'src/ambiguous.mjs'), 'export const port=8093;\n');

  const trueDef = {
    title: 'Real bug',
    severity: 'medium',
    path: 'src/verified.mjs',
    line: 1,
    expected: 'false',
    actual: 'true',
    reproduction: ['read'],
    evidence: ['src/verified.mjs:1'],
  };
  const ambDef = {
    title: 'Ambiguous launcher port',
    severity: 'medium',
    path: 'src/ambiguous.mjs',
    line: 1,
    expected: 'env',
    actual: '8093',
    reproduction: ['read'],
    evidence: ['src/ambiguous.mjs:1'],
  };
  const auditTask = await createTask(root, 'audit', { adapter: 'claude', trustChecks: true, concurrency: 1 });
  await runTask(auditTask, {
    executeCheck: success,
    invokeAgent: async o => {
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      const findings = [];
      if (files.includes('src/verified.mjs')) findings.push(trueDef);
      if (files.includes('src/ambiguous.mjs')) findings.push(ambDef);
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        exitCode: 0,
        text: JSON.stringify({
          findings,
          reviewedFiles: files,
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'audit',
        }),
      };
    },
  });
  assert.equal(auditTask.findings.length, 2);
  const ambId = auditTask.findings.find(f => f.path === 'src/ambiguous.mjs').id;
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--id', ambId]), root },
      { stdin: { isTTY: true }, stdout: sink(), stderr: sink() },
    ),
    0,
  );

  // Transitioning/resuming same findings with CLI fix (without --new) MUST load accepted.json and skip src/ambiguous.mjs from repair batches.
  auditTask.mode = 'fix';
  auditTask.status = 'pending';
  const repairPrompts = [];
  await runTask(auditTask, {
    executeCheck: success,
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        repairPrompts.push(o.prompt);
        const src = await readFile(join(root, 'src/verified.mjs'), 'utf8');
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          text: JSON.stringify({
            edits: [
              {
                path: 'src/verified.mjs',
                expectedHash: (await import('node:crypto')).createHash('sha256').update(src).digest('hex'),
                content: 'export const buggy=false;\n',
              },
            ],
          }),
        };
      }
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      const cur = await readFile(join(root, 'src/verified.mjs'), 'utf8');
      const prior = o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)
        ? JSON.parse(o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)[1])
        : [];
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        exitCode: 0,
        text: JSON.stringify({
          findings: [],
          reviewedFiles: files,
          reviewedObjectives: o.prompt.includes('architecture/security')
            ? ['source', 'architecture', 'security']
            : undefined,
          priorFindings: prior.map(p => ({
            id: p.id,
            status: p.path === 'src/verified.mjs' && cur.includes('false') ? 'resolved' : 'unresolved',
            evidence: p.path + ':1 inspected; verified current behavior',
          })),
        }),
      };
    },
  });
  assert.equal(repairPrompts.length, 1);
  const header = repairPrompts[0].split('Hash-checked source snapshots')[0];
  assert.doesNotMatch(
    header,
    /src\/ambiguous\.mjs/,
    'accepted ambiguous finding must not be sent into repair findings or Allowed edit paths',
  );
  assert.match(header, /Allowed edit paths: \["src\/verified\.mjs"\]/);
  assert.equal(await readFile(join(root, 'src/ambiguous.mjs'), 'utf8'), 'export const port=8093;\n');
  assert.equal(
    auditTask.accepted.some(a => a.id === ambId),
    true,
    'CLI task run must load accepted findings from owner record',
  );
  const rpt = await statusReport(auditTask);
  assert.equal(rpt.gate.status, 'Verified');
  assert.match(rpt.metrics.scope, /model-re-reviewed closure of model-reported findings; independent defect validity/i);

  // Unlinked `fix --new` (new task with replace=true / createTask) starts fresh without verified audit transfer and still carries owner acceptance + honest metrics scope.
  const freshFix = await createTask(root, 'fix', { adapter: 'claude', trustChecks: true, concurrency: 1 });
  assert.equal(freshFix.findings.length, 0, 'unlinked fix --new does not carry prior audit findings');
  assert.equal(
    freshFix.accepted.some(a => a.id === ambId),
    true,
  );
  const freshReport = await statusReport(freshFix);
  assert.match(
    freshReport.metrics.scope,
    /model-re-reviewed closure of model-reported findings; independent defect validity/i,
  );

  // Clearing operator acceptance (--clear) MUST take effect on resumed task so revoked findings re-open instead of staying pinned.
  assert.equal(
    await acceptCommand(
      { ...parseAcceptArguments([root, '--clear']), root },
      { stdin: { isTTY: true }, stdout: sink(), stderr: sink() },
    ),
    0,
  );
  assert.deepEqual(await readAccepted(root), []);
  auditTask.status = 'needs_review';
  auditTask.mode = 'audit';
  await runTask(auditTask, {
    executeCheck: success,
    invokeAgent: async o => {
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      const prior = o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)
        ? JSON.parse(o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)[1])
        : [];
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        exitCode: 0,
        text: JSON.stringify({
          findings: [],
          reviewedFiles: files,
          reviewedObjectives: o.prompt.includes('architecture/security')
            ? ['source', 'architecture', 'security']
            : undefined,
          priorFindings: prior.map(p => ({ id: p.id, status: 'unresolved', evidence: p.path + ':1 open' })),
        }),
      };
    },
  });
  assert.equal((auditTask.accepted ?? []).length, 0, 'cleared acceptance must be revoked on task resume');
  const postClearReport = await statusReport(auditTask);
  assert.notEqual(postClearReport.gate.status, 'Verified');
});
