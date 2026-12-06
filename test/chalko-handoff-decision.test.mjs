import test from 'node:test';
import assert from 'node:assert/strict';
import { stopHandoff, handoffLines } from '../scripts/chalko/handoff.mjs';
import { chalkoCommand, quoteHintArg } from '../scripts/chalko/command-hint.mjs';
import { createTask, saveTask } from '../scripts/chalko/harness.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
// Human handoff: a stop that is not Verified ends with one labelled "Decision" block, not a single "Next:" command, so accepting
// findings, promoting an audit to fix and inspecting evidence are all offered in one place. Synthetic records.
const cmd = chalkoCommand(),
  q = quoteHintArg('/fixture');
const base = (over = {}) => ({
  root: '/fixture',
  mode: 'audit',
  status: 'needs_review',
  usage: { unknownCalls: 0 },
  manifest: {},
  options: { adapter: 'codex', maxMinutes: 20, timeoutMs: 180000, trustChecks: true },
  ...over,
});
const report = (over = {}) => ({
  gate: { status: 'Needs review' },
  status: 'needs_review',
  checks: [],
  reviewedScopes: 2,
  totalScopes: 2,
  metrics: {},
  accepted: ['f2'],
  findings: [
    { id: 'f1', status: 'open', severity: 'high', path: 'a.js', line: 3, title: 'Open defect' },
    { id: 'f2', status: 'open', severity: 'low', path: 'b.js', line: 1, title: 'Accepted earlier' },
    { id: 'f4', status: 'open', severity: 'medium', path: 'd.js', line: 9, title: 'Another' },
    { id: 'f5', status: 'open', severity: 'high', path: 'e.js', line: 2, title: 'Third' },
    { id: 'check:test', status: 'open', severity: 'high', path: 'package.json', line: 1, title: 'Check failed' },
    { id: 'v1', status: 'open', origin: 'visual', path: 'ui.css', line: 2, title: 'Visual' },
    { id: 'f3', status: 'resolved', path: 'c.js', line: 4, title: 'Fixed' },
  ],
  ...over,
});
const commands = h => h.decision.options.map(o => o.command);
async function savedTask(t, status) {
  const root = await mkdtemp(join(tmpdir(), 'chalko handoff decision '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  state.status = status;
  return { root, state };
}
const run = async args => {
  try {
    return (await exec(process.execPath, [cli, ...args], { timeout: 30000 })).stdout;
  } catch (error) {
    return error.stdout;
  }
};

test('an audit stop offers resume, fix promotion, a reviewed acceptance list and the evidence, each with an exact command', () => {
  const h = stopHandoff(base(), report());
  assert.deepEqual(commands(h), [
    cmd + ' resume ' + q + ' --trust-checks',
    cmd + ' resume ' + q + ' --mode fix --trust-checks',
    cmd + ' accept ' + q + ' --list',
    cmd + ' status ' + q + ' --json',
  ]);
  assert.equal(h.decision.options[0].command, h.next.command, 'the first option is the next step');
  const accept = h.decision.options[2].label;
  assert.match(
    accept,
    /3 open source finding\(s\) you may accept \(2 high, 1 medium\)/,
    'accepted, check, visual-origin and resolved findings are not counted',
  );
  assert.match(accept, /--id ID/);
  assert.match(accept, /interactive terminal/);
  assert.ok(
    !commands(h).some(c => c.includes('--all')),
    'accept --all would also record visual findings and every severity; never offered',
  );
});

test('handoffLines prints one Decision block with numbered options and their commands', () => {
  const h = stopHandoff(base(), report()),
    lines = handoffLines(h);
  assert.equal(lines.filter(l => /^Decision/.test(l)).length, 1);
  const at = lines.findIndex(l => /^Decision/.test(l));
  h.decision.options.forEach((o, i) =>
    assert.equal(lines[at + 1 + i], '  ' + (i + 1) + '. ' + o.label + ': ' + o.command),
  );
});

test('no fix promotion for a fix, checks-only, gate, partial or policy-refused task; a pending mutation offers only reconcile and evidence', () => {
  const opts = base().options;
  for (const state of [
    base({ mode: 'fix' }),
    base({ options: { ...opts, checksOnly: true } }),
    base({ origin: 'gate' }),
    base({ options: { ...opts, partialAudit: true } }),
    base({ auditScope: 'partial' }),
    base({
      options: { ...opts, adapter: 'opencode', models: { standard: { model: 'opencode/big-pickle' } } },
      manifest: { visualReview: { views: [] } },
    }),
  ])
    assert.ok(!commands(stopHandoff(state, report())).some(c => c.includes('--mode fix')), JSON.stringify(state));
  assert.ok(
    commands(
      stopHandoff(
        base({ options: { ...opts, adapter: 'opencode', models: { standard: { model: 'opencode/big-pickle' } } } }),
        report(),
      ),
    ).some(c => c.includes('--mode fix')),
    'the policy check alone refused the visual case',
  );
  const untrusted = stopHandoff(
    base({ options: { adapter: 'codex', maxMinutes: 20, timeoutMs: 180000 } }),
    report({ checks: [{ id: 'test', required: true }] }),
  );
  assert.equal(untrusted.next.command, cmd + ' resume ' + q + ' --trust-checks');
  assert.ok(
    !commands(untrusted).some(c => c.includes('--mode fix')),
    'checks must be authorized before a fix promotion is offered',
  );
  const pending = stopHandoff(base({ pendingMutation: true }), report());
  assert.deepEqual(commands(pending), [cmd + ' resume ' + q + ' --reconcile', cmd + ' status ' + q + ' --json']);
});

test('without acceptable findings no accept option is shown; a quota wait offers the supervisor as its own option', () => {
  const none = stopHandoff(base({ mode: 'fix' }), report({ findings: [] }));
  assert.ok(!commands(none).some(c => c.includes(' accept ')));
  const quota = stopHandoff(
    base({ mode: 'fix', status: 'waiting_limit', retryAt: '2026-11-25T10:00:00Z' }),
    report({ findings: [] }),
  );
  assert.deepEqual(commands(quota), [
    cmd + ' resume ' + q + ' --watch',
    cmd + ' supervisor start ' + q,
    cmd + ' status ' + q + ' --json',
  ]);
});

test('a Windows root with spaces and a trailing backslash is quoted in every option', t => {
  const prior = process.env.CHALKO_COMMAND;
  process.env.CHALKO_COMMAND = 'chalko';
  t.after(() => {
    if (prior === undefined) delete process.env.CHALKO_COMMAND;
    else process.env.CHALKO_COMMAND = prior;
  });
  const root = 'C:\\Users\\a b\\my proj\\';
  // Independent expectation: Windows doubles the trailing backslash inside double quotes; POSIX single-quotes the path.
  const quoted = process.platform === 'win32' ? '"C:\\Users\\a b\\my proj\\\\"' : "'C:\\Users\\a b\\my proj\\'";
  const h = stopHandoff(base({ root }), report());
  assert.deepEqual(commands(h), [
    'chalko resume ' + quoted + ' --trust-checks',
    'chalko resume ' + quoted + ' --mode fix --trust-checks',
    'chalko accept ' + quoted + ' --list',
    'chalko status ' + quoted + ' --json',
  ]);
});

test('chalko status prints the Decision block once and no separate Next line; --json keeps handoff.next', async t => {
  const { root, state } = await savedTask(t, 'paused');
  await saveTask(state);
  const lines = (await run(['status', root])).split(/\r?\n/);
  assert.equal(lines.filter(l => /^Decision/.test(l)).length, 1, lines.join('\n'));
  assert.ok(!lines.some(l => /^Next: /.test(l)), 'the next step is option 1, not a second line');
  assert.ok(
    lines.some(l => /^ {2}1\. Task is paused\. .* resume .*--checks-only --trust-checks$/.test(l)),
    lines.join('\n'),
  );
  const json = JSON.parse(await run(['status', root, '--json']));
  assert.match(json.handoff.next.command, / resume .*--checks-only --trust-checks$/);
  assert.equal(json.handoff.decision.options[0].command, json.handoff.next.command);
});

test('a running task prints no Decision block', async t => {
  const { root, state } = await savedTask(t, 'running');
  state.active = { kind: 'review', id: 'live' };
  state.execution = { id: 'live', startedAt: new Date().toISOString(), initialActiveMs: 0, remainingMs: 60000 };
  await saveTask(state);
  const out = await run(['status', root]);
  assert.match(out, /CHALKO \|/);
  assert.doesNotMatch(out, /^Decision/m);
});

test('an old checkpoint without the new fields still gets a decision, and a Verified report gets none', () => {
  const h = stopHandoff(
    { root: '/fixture', mode: 'fix', status: 'needs_review', options: { maxMinutes: 20, timeoutMs: 180000 } },
    { gate: { status: 'Needs review' }, checks: [], findings: [] },
  );
  assert.deepEqual(commands(h), [cmd + ' resume ' + q, cmd + ' status ' + q + ' --json']);
  assert.equal(stopHandoff(base(), { gate: { status: 'Verified' } }), null);
  assert.deepEqual(
    handoffLines({ verified: ['x'], open: [], openCount: 0, next: null }),
    ['Verified so far: x'],
    'a handoff saved without decision still prints',
  );
});

test('truncated handoff open items report the exact JSON fields where omitted items live', () => {
  const scopes = Array.from({ length: 22 }, (_, i) => ({ id: 'scope-' + i, fileCount: 1 }));
  const scoped = stopHandoff(base(), {
    ...report({ findings: [] }),
    scopeCoverage: { unreviewedScopes: scopes },
  });
  assert.deepEqual(scoped.openOverflowFields, ['scopeCoverage.unreviewedScopes']);
  assert.match(handoffLines(scoped).join('\n'), /\.\.\. 2 more in --json \(scopeCoverage\.unreviewedScopes\)/);

  const mixed = stopHandoff(base(), {
    ...report({
      findings: Array.from({ length: 19 }, (_, i) => ({
        id: 'f-' + i,
        status: 'open',
        severity: 'medium',
        path: 'a.js',
        line: i + 1,
        title: 'Defect ' + i,
      })),
      checks: [{ id: 'test', required: true, current: true, evidence: { status: 'failed', exitCode: 1 } }],
      contract: { open: [{ id: 'c1', text: 'Clause 1', path: 'TASK.md', line: 1, status: 'unverified' }] },
      scopeCoverage: { unreviewedScopes: [{ id: 'scope-last', fileCount: 2 }] },
    }),
  });
  assert.deepEqual(mixed.openOverflowFields, ['checks', 'scopeCoverage.unreviewedScopes']);
  assert.match(handoffLines(mixed).join('\n'), /\.\.\. 2 more in --json \(checks, scopeCoverage\.unreviewedScopes\)/);
});
