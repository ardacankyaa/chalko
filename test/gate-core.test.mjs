import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  ACCEPTED_RECORD,
  FINDINGS_RECORD,
  openProjectState,
  sessionRecordName,
  stateRoot,
} from '../src/state/store.mjs';
import { pinConfig } from './support/pin-config.mjs';
import { evaluate } from '../src/evaluate/evaluate.mjs';
import { formatDecision, GATE_MARKER, MAX_REASON, normalizeStopEvent } from '../src/gate/protocol.mjs';
import { expandEncodedArgs, parseGateOptions } from '../src/gate/options.mjs';
import { decide } from '../src/gate/decide.mjs';
import { continuationReason } from '../src/gate/report.mjs';
import { gateMain, runPrompt, runStop } from '../src/gate/hook.mjs';
import { run as statusCommand, status } from '../src/cli/status.mjs';

const { options: OPTIONS } = parseGateOptions(['--harness', 'claude']);

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-gate-core-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const stop = (root, extra = {}) => ({ hook_event_name: 'Stop', cwd: root, session_id: 's1', ...extra });
const prompt = (root, extra = {}) => ({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 's1', ...extra });
const finding = (key, severity = 'high') => ({ key, kind: 'other', severity, title: 'Problem ' + key });

/** An evaluate() stand-in: each call returns the next scripted result. */
function scripted(...results) {
  const calls = [];
  const evaluate = async input => {
    calls.push(input);
    const next = results[Math.min(calls.length - 1, results.length - 1)];
    return { checks: [], coverage: [], acceptedCount: 0, changed: [], changeSource: 'snapshot', ...next };
  };
  return {
    evaluate,
    calls,
    captureBaseline: async () => ({ head: null, files: {}, validators: [] }),
    sessionHead: async () => null,
  };
}

test('gate state lives outside the project; the project .chalko folder holds only the report', async t => {
  const root = await project(t);
  const deps = scripted({ findings: [finding('a')], fingerprint: 'f1' });
  await runPrompt({ harness: 'claude', input: prompt(root), root: null, deps });
  await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  assert.deepEqual((await readdir(join(root, '.chalko'))).sort(), ['.gitignore', 'gate-report.md']);
  const state = await openProjectState(root);
  assert.ok(!state.folder.startsWith(root), 'state folder must not be inside the project');
  assert.ok(state.folder.startsWith(stateRoot()));
  const record = await state.read(sessionRecordName('claude', 's1'));
  assert.equal(record.cycle.rounds, 1);
});

test('the state folder can be moved with CHALKO_STATE_DIR, which must be absolute', () => {
  assert.equal(stateRoot({ CHALKO_STATE_DIR: join(tmpdir(), 'x') }), join(tmpdir(), 'x'));
  assert.throws(() => stateRoot({ CHALKO_STATE_DIR: 'relative/state' }), /absolute/);
});

test('a nested Chalko process is allowed at once and writes no state', async t => {
  const root = await project(t);
  const deps = scripted({ findings: [finding('a')], fingerprint: 'f1' });
  const outcome = await runStop({
    harness: 'claude',
    input: stop(root),
    root: null,
    options: OPTIONS,
    deps,
    env: { ...process.env, [GATE_MARKER]: '1' },
  });
  assert.equal(outcome.kind, 'nested');
  assert.deepEqual(outcome.output, {});
  assert.equal(deps.calls.length, 0);
  await assert.rejects(readdir(join(root, '.chalko')), { code: 'ENOENT' });
});

test('the gate marker is set while checks run and restored afterwards', async t => {
  const root = await project(t);
  const env = { ...process.env };
  delete env[GATE_MARKER];
  let seen;
  const deps = {
    ...scripted(),
    evaluate: async () => {
      seen = env[GATE_MARKER];
      return {
        findings: [],
        coverage: [],
        checks: [],
        acceptedCount: 0,
        fingerprint: 'f',
        changed: [],
        changeSource: 'git',
      };
    },
  };
  await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps, env });
  assert.equal(seen, '1');
  assert.equal(env[GATE_MARKER], undefined);
});

test('malformed stdin, bad arguments and internal errors fail open with one allow object', async () => {
  for (const [argv, body, harness] of [
    [['--harness', 'claude'], 'not json', 'claude'],
    [['--harness', 'codex', '--max-rounds', 'zero'], '{}', 'codex'],
    [['--harness', 'antigravity'], '[]', 'antigravity'],
    [['--harness', 'nope'], '{}', null],
  ]) {
    const stdin = new PassThrough();
    stdin.end(body);
    const lines = [];
    const code = await gateMain(argv, { stdin, write: text => lines.push(text) });
    assert.equal(code, 0);
    assert.equal(lines.length, 1);
    const output = JSON.parse(lines[0]);
    if (harness === 'antigravity') assert.deepEqual(output, { decision: 'stop' });
    else assert.match(output.systemMessage, /not verified/);
    assert.notEqual(output.continue, false);
  }
});

test('decision output matches each harness and an allow never force-stops', () => {
  assert.deepEqual(formatDecision('claude', { decision: 'continue', reason: 'fix' }), {
    decision: 'block',
    reason: 'fix',
  });
  assert.deepEqual(formatDecision('codex', { decision: 'continue', reason: 'fix' }), {
    decision: 'block',
    reason: 'fix',
  });
  assert.deepEqual(formatDecision('antigravity', { decision: 'continue', reason: 'fix' }), {
    decision: 'continue',
    reason: 'fix',
  });
  assert.deepEqual(formatDecision('antigravity', { decision: 'allow', message: 'done' }), { decision: 'stop' });
  assert.deepEqual(formatDecision('codex', { decision: 'allow' }), {});
  assert.throws(() => formatDecision('claude', { decision: 'continue', reason: ' ' }), /needs a reason/);
});

test('stop events normalize for all three harnesses and reject malformed fields', () => {
  assert.equal(normalizeStopEvent('claude', { cwd: '/p', session_id: 's', stop_hook_active: true }).continuation, true);
  assert.equal(normalizeStopEvent('codex', { cwd: '/p', session_id: 's', turn_id: 't' }).turnId, 't');
  assert.equal(
    normalizeStopEvent('antigravity', { workspacePaths: ['relative', join(tmpdir(), 'w')], conversationId: 'c' }).root,
    join(tmpdir(), 'w'),
  );
  assert.throws(() => normalizeStopEvent('claude', { hook_event_name: 'PreToolUse' }), /only Stop/);
  assert.throws(() => normalizeStopEvent('claude', { session_id: 7 }), /session_id/);
  assert.throws(() => normalizeStopEvent('antigravity', { workspacePaths: 'x' }), /workspacePaths/);
  assert.throws(() => normalizeStopEvent('claude', []), /JSON object/);
});

test('rounds are bounded, and a stop with no change since the last round ends the loop', async t => {
  const root = await project(t);
  const deps = scripted(
    { findings: [finding('a')], fingerprint: 'f1' },
    { findings: [finding('a')], fingerprint: 'f2' },
    { findings: [finding('a')], fingerprint: 'f3' },
    { findings: [finding('a')], fingerprint: 'f4' },
  );
  const kinds = [];
  for (let i = 0; i < 4; i++)
    kinds.push((await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps })).kind);
  assert.deepEqual(kinds, ['continue', 'continue', 'continue', 'round-limit']);

  const other = await project(t);
  const same = scripted({ findings: [finding('a')], fingerprint: 'same' });
  const first = await runStop({ harness: 'claude', input: stop(other), root: null, options: OPTIONS, deps: same });
  const second = await runStop({ harness: 'claude', input: stop(other), root: null, options: OPTIONS, deps: same });
  assert.equal(first.kind, 'continue');
  assert.equal(second.kind, 'no-progress');
  assert.match(second.output.systemMessage, /Needs review/);
});

test('a new prompt starts a fresh cycle with its own round count', async t => {
  const root = await project(t);
  const deps = scripted(
    { findings: [finding('a')], fingerprint: 'f1' },
    { findings: [finding('a')], fingerprint: 'f1' },
    { findings: [finding('a')], fingerprint: 'f1' },
  );
  await runPrompt({ harness: 'claude', input: prompt(root), root: null, deps });
  assert.equal(
    (await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps })).kind,
    'continue',
  );
  assert.equal(
    (await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps })).kind,
    'no-progress',
  );
  await runPrompt({ harness: 'claude', input: prompt(root), root: null, deps });
  assert.equal(
    (await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps })).kind,
    'continue',
  );
});

test('a repeated Codex prompt inside the same turn keeps the original baseline', async t => {
  const root = await project(t);
  let captures = 0;
  const deps = {
    ...scripted(),
    captureBaseline: async () => ({ head: null, files: { n: String(++captures) }, validators: [] }),
  };
  assert.deepEqual(await runPrompt({ harness: 'codex', input: prompt(root, { turn_id: 't1' }), root: null, deps }), {
    recorded: true,
  });
  assert.deepEqual(await runPrompt({ harness: 'codex', input: prompt(root, { turn_id: 't1' }), root: null, deps }), {
    recorded: false,
    reason: 'same-turn',
  });
  const record = await (await openProjectState(root)).read(sessionRecordName('codex', 's1'));
  assert.equal(record.cycle.baseline.files.n, '1');
});

test('only critical, high, medium or unknown-severity findings send the agent back', () => {
  const cycle = { rounds: 0, lastFingerprint: null };
  const result = (findings, coverage = []) => ({ findings, coverage, fingerprint: 'f' });
  assert.equal(decide(result([finding('a', 'low')]), cycle, OPTIONS).decision, 'allow');
  assert.equal(decide(result([finding('a', 'low')]), cycle, OPTIONS).status, 'Verified');
  assert.equal(decide(result([{ ...finding('a'), severity: undefined }]), cycle, OPTIONS).decision, 'continue');
  assert.equal(decide(result([finding('a', 'medium')]), cycle, OPTIONS).decision, 'continue');
  assert.equal(decide(result([], ['Project checks were not run.']), cycle, OPTIONS).status, 'Needs review');
});

test('accepted findings are not sent back', async t => {
  const root = await project(t);
  const state = await openProjectState(root);
  await state.write(ACCEPTED_RECORD, { findings: [{ key: 'a' }] });
  const deps = scripted({ findings: [finding('b')], fingerprint: 'f' });
  await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  assert.deepEqual([...deps.calls[0].accepted], ['a']);
});

test('the continuation reason stays under the harness limit with many long findings', () => {
  const items = Array.from({ length: 80 }, (_, i) => ({
    ...finding(String(i)),
    kind: 'check',
    check: 'test',
    command: 'npm test',
    detail: 'exit code 1',
    log: 'x'.repeat(1500),
  }));
  const reason = continuationReason(items, { round: 1, maxRounds: 3 });
  assert.ok(reason.length <= MAX_REASON, String(reason.length));
  assert.match(reason, /more in \.chalko\/gate-report\.md/);
  assert.equal((reason.match(/```/g) ?? []).length % 2, 0, 'no log excerpt is cut inside its code fence');
});

test('Antigravity skips stops with background work or a non-model end; NO_TOOL_CALL is an ordinary finish', async t => {
  const root = await project(t);
  const deps = scripted({ findings: [finding('a')], fingerprint: 'f' });
  const event = extra => ({ workspacePaths: [root], conversationId: 'c1', ...extra });
  const busy = await runStop({
    harness: 'antigravity',
    input: event({ fullyIdle: false }),
    root: null,
    options: OPTIONS,
    deps,
  });
  const failed = await runStop({
    harness: 'antigravity',
    input: event({ terminationReason: 'ERROR' }),
    root: null,
    options: OPTIONS,
    deps,
  });
  assert.equal(busy.kind, 'skip');
  assert.equal(failed.kind, 'skip');
  assert.equal(deps.calls.length, 0);
  const finished = await runStop({
    harness: 'antigravity',
    input: event({ fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }),
    root: null,
    options: OPTIONS,
    deps,
  });
  assert.equal(finished.kind, 'continue');
  assert.equal(finished.output.decision, 'continue');
});

test('Antigravity hooks pass their arguments as one encoded token', () => {
  const token = Buffer.from(JSON.stringify(['--harness', 'antigravity', '--max-rounds', '2'])).toString('base64url');
  const parsed = parseGateOptions(expandEncodedArgs(['--args', token]));
  assert.equal(parsed.harness, 'antigravity');
  assert.equal(parsed.options.maxRounds, 2);
  assert.throws(() => expandEncodedArgs(['--args', 'not base64!']), /Invalid --args/);
  assert.throws(() => parseGateOptions(['--harness', 'claude', '--accept']), /Unknown option/);
});

function gitProject(root) {
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  return () => {
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  };
}

const realOptions = parseGateOptions(['--harness', 'claude']).options;

test('the prompt baseline separates files that were already dirty from this turn’s changes', async t => {
  const root = await project(t);
  const commit = gitProject(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await writeFile(join(root, 'old.mjs'), 'export const a = 1;\n');
  await writeFile(join(root, 'new.mjs'), 'export const b = 1;\n');
  commit();
  await writeFile(join(root, 'old.mjs'), 'export const a = 2;\n');
  await pinConfig(root);
  await runPrompt({ harness: 'claude', input: prompt(root), root: null });
  await writeFile(join(root, 'new.mjs'), 'export const b = 2;\n');
  const outcome = await runStop({ harness: 'claude', input: stop(root), root: null, options: realOptions });
  assert.equal(outcome.kind, 'continue');
  assert.match(outcome.output.reason, /new\.mjs changed behavior/);
  assert.doesNotMatch(outcome.output.reason, /old\.mjs/);
});

test('a comment-only edit is not sent back for a test, in this cycle or the next', async t => {
  const root = await project(t);
  const commit = gitProject(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await writeFile(join(root, 'cart.mjs'), 'export const total = items => items.length;\n');
  commit();
  await pinConfig(root);
  await runPrompt({ harness: 'claude', input: prompt(root), root: null });
  await writeFile(join(root, 'cart.mjs'), '// One per item.\nexport const total = items => items.length;\n');
  const first = await runStop({ harness: 'claude', input: stop(root), root: null, options: realOptions });
  assert.equal(first.decision, 'allow');
  assert.doesNotMatch(await readFile(join(root, '.chalko', 'gate-report.md'), 'utf8'), /cart\.mjs changed behavior/);
  // A stop with no prompt before it starts the next cycle from the carried snapshot, which keeps the behavior hashes.
  await writeFile(join(root, 'cart.mjs'), '/** One per item. */\nexport const total = items => items.length;\n');
  assert.equal(
    (await runStop({ harness: 'claude', input: stop(root), root: null, options: realOptions })).decision,
    'allow',
  );
  await writeFile(join(root, 'cart.mjs'), 'export const total = items => items.length * 2;\n');
  const real = await runStop({ harness: 'claude', input: stop(root), root: null, options: realOptions });
  assert.equal(real.kind, 'continue');
  assert.match(real.output.reason, /cart\.mjs changed behavior/);
});

test('a validator edited after the prompt is sent back even without Git', async t => {
  const root = await project(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await writeFile(join(root, 'sum.test.mjs'), "import test from 'node:test';\ntest('a', () => {});\n");
  await writeFile(join(root, 'eslint.config.mjs'), 'export default [];\n');
  await pinConfig(root);
  await runPrompt({ harness: 'claude', input: prompt(root), root: null });
  await writeFile(join(root, 'eslint.config.mjs'), 'export default [{ ignores: ["**"] }];\n');
  const outcome = await runStop({
    harness: 'claude',
    input: stop(root),
    root: null,
    options: { ...realOptions, requireTests: false },
  });
  assert.equal(outcome.kind, 'continue');
  assert.match(outcome.output.reason, /eslint\.config\.mjs changed during this session/);
});

test('a session that edits only its own tests is not sent back for them', async t => {
  const root = await project(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await writeFile(join(root, 'a.test.mjs'), "import test from 'node:test';\ntest('a', () => {});\n");
  await pinConfig(root);
  await runPrompt({ harness: 'claude', input: prompt(root), root: null });
  await writeFile(
    join(root, 'a.test.mjs'),
    "import test from 'node:test';\ntest('a', () => {});\ntest('b', () => {});\n",
  );
  const outcome = await runStop({ harness: 'claude', input: stop(root), root: null, options: realOptions });
  assert.equal(outcome.decision, 'allow');
  const report = await readFile(join(root, '.chalko', 'gate-report.md'), 'utf8');
  assert.match(report, /Project checks were not run/);
});

test('a Stop hook installed without --trust-checks says to install it with the flag', async t => {
  const root = await project(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await pinConfig(root);
  await runPrompt({ harness: 'claude', input: prompt(root), root: null });
  await writeFile(join(root, 'a.test.mjs'), "import test from 'node:test';\ntest('a', () => {});\n");
  await runStop({ harness: 'claude', input: stop(root), root: null, options: realOptions });
  const report = await readFile(join(root, '.chalko', 'gate-report.md'), 'utf8');
  assert.match(report, /Project checks were not run: install the hook with --trust-checks to authorize them\./);
});

const npmProject = async t => {
  const root = await project(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  return root;
};
const trusted = { ...realOptions, trustChecks: true, requireTests: false };
const countingExecute = () => {
  const runs = [];
  const execute = async ({ command }) => {
    runs.push(command);
    return { status: 'failed', exitCode: 1, output: 'boom' };
  };
  return { runs, execute };
};

test('without an install record, after chalko.config.json changes, or when it is a link, nothing runs and the stop is Blocked', async t => {
  for (const change of [
    async () => {},
    async root =>
      writeFile(
        join(root, 'chalko.config.json'),
        JSON.stringify({ checks: [{ id: 'x', command: ['node', '-e', '1'] }] }),
      ),
    // A junction needs no privilege on Windows and is a link to lstat, like a symlink elsewhere.
    async root => symlink(await project(t), join(root, 'chalko.config.json'), 'junction'),
  ]) {
    const root = await npmProject(t);
    const pinned = change.length > 0 && (await pinConfig(root));
    await change(root);
    const { runs, execute } = countingExecute();
    const outcome = await runStop({
      harness: 'claude',
      input: stop(root),
      root: null,
      options: trusted,
      deps: { evaluateDeps: { execute } },
    });
    assert.equal(outcome.status, 'Blocked', String(pinned));
    assert.equal(outcome.decision, 'allow');
    assert.match(outcome.output.systemMessage, /install-hooks|is a link/);
    assert.deepEqual(runs, []);
  }
  const root = await npmProject(t);
  await pinConfig(root);
  const { runs, execute } = countingExecute();
  const outcome = await runStop({
    harness: 'claude',
    input: stop(root),
    root: null,
    options: trusted,
    deps: { evaluateDeps: { execute } },
  });
  assert.equal(outcome.kind, 'continue');
  assert.equal(runs.length, 1);
});

test('a blocked finding goes to the person as Blocked and is never sent back', () => {
  const blocked = { ...finding('t'), kind: 'blocked', title: 'check test did not run: time budget reached' };
  const verdict = decide({ findings: [finding('a'), blocked], coverage: [], fingerprint: 'f' }, { rounds: 0 }, OPTIONS);
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.status, 'Blocked');
  assert.deepEqual(verdict.items, [blocked]);
});

test('accepting a failing check or an edited validator does not hide it', async t => {
  const root = await npmProject(t);
  await writeFile(join(root, 'eslint.config.mjs'), 'export default [];\n');
  const baseline = { head: null, files: { 'eslint.config.mjs': 'old' }, validators: ['eslint.config.mjs'] };
  const run = accepted =>
    evaluate({ root, baseline, options: trusted, accepted }, { execute: countingExecute().execute });
  const first = await run(new Set());
  const kinds = first.findings.map(item => item.kind).sort();
  assert.ok(kinds.includes('check') && kinds.includes('validator'), kinds.join());
  const again = await run(new Set(first.findings.map(item => item.key)));
  assert.deepEqual(again.findings.map(item => item.kind).sort(), kinds);
  assert.equal(again.acceptedCount, 0);
});

test('an Antigravity conversation starts a fresh cycle after a final allow', async t => {
  const root = await project(t);
  const options = { ...OPTIONS, maxRounds: 1 };
  const deps = scripted(
    { findings: [finding('a')], fingerprint: 'f1', snapshot: { head: null, files: { 'a.mjs': '1' }, validators: [] } },
    { findings: [finding('a')], fingerprint: 'f2', snapshot: { head: null, files: { 'a.mjs': '2' }, validators: [] } },
    { findings: [finding('b')], fingerprint: 'f3', snapshot: { head: null, files: { 'a.mjs': '3' }, validators: [] } },
  );
  const event = { workspacePaths: [root], conversationId: 'c1', fullyIdle: true, terminationReason: 'MODEL_STOP' };
  const kinds = [];
  for (let i = 0; i < 3; i++)
    kinds.push((await runStop({ harness: 'antigravity', input: event, root: null, options, deps })).kind);
  assert.deepEqual(kinds, ['continue', 'round-limit', 'continue']);
  assert.deepEqual(deps.calls[2].baseline.files, { 'a.mjs': '2' }, 'the next task starts where the last one ended');
  const record = await (await openProjectState(root)).read(sessionRecordName('antigravity', 'c1'));
  assert.equal(record.cycle.rounds, 1);
});

test('the gate refuses a project .chalko folder that is a link', async t => {
  const root = await project(t);
  const elsewhere = await project(t);
  await symlink(elsewhere, join(root, '.chalko'), 'junction');
  const deps = scripted({ findings: [], fingerprint: 'f' });
  await assert.rejects(
    runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps }),
    /linked folder/,
  );
  assert.deepEqual(await readdir(elsewhere), []);
  await rm(join(root, '.chalko'));
  await mkdir(join(root, '.chalko'));
  // A hard link stands for any existing file the gate could write through; unlike a file symlink it needs no privilege on Windows.
  await writeFile(join(elsewhere, 'target.txt'), 'keep');
  await link(join(elsewhere, 'target.txt'), join(root, '.chalko', '.gitignore'));
  await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  assert.equal(await readFile(join(elsewhere, 'target.txt'), 'utf8'), 'keep');
});

test("a built-in check that exits 2 could not run and is Blocked; a project check's exit 2 is an ordinary failure", async t => {
  const root = await npmProject(t);
  const manifest = {
    root,
    files: [],
    checks: [
      { id: 'chalko:ui', command: ['node', 'ui.mjs'], builtIn: true },
      { id: 'test', command: ['npm', 'test'] },
    ],
  };
  const execute = async () => ({
    status: 'failed',
    exitCode: 2,
    output: 'starting\nChrome could not start: no display',
  });
  const result = await evaluate(
    { root, baseline: null, options: trusted },
    { discoverProject: async () => manifest, execute },
  );
  const byCheck = Object.fromEntries(result.findings.map(finding => [finding.check, finding]));
  assert.equal(byCheck['chalko:ui'].kind, 'blocked');
  assert.equal(byCheck['chalko:ui'].detail, 'Chrome could not start: no display');
  assert.equal(byCheck.test.kind, 'check');
  const verdict = decide(result, { rounds: 0 }, OPTIONS);
  assert.deepEqual([verdict.decision, verdict.status], ['allow', 'Blocked']);
});

test('a measured problem already there goes back once per cycle, stays open for accept, and only reports with --report-preexisting', async t => {
  const older = {
    key: 'security:old',
    kind: 'security',
    severity: 'critical',
    preexisting: true,
    title: 'secret.token: a GitHub token in a.js:1',
  };
  const opinion = { ...older, key: 'review:old', kind: 'review', title: 'The error message is vague' };
  const once = decide({ findings: [older, opinion], coverage: [], fingerprint: 'f' }, { rounds: 0 }, OPTIONS);
  assert.deepEqual([once.decision, once.preexistingRound], ['continue', true]);
  assert.deepEqual(
    once.items.map(item => item.key),
    ['security:old'],
  );
  assert.match(
    continuationReason(once.items, { round: 1, maxRounds: 3 }),
    /a\.js:1 \(already there before this session\)\./,
  );
  const after = decide(
    { findings: [older], coverage: [], fingerprint: 'g' },
    { rounds: 1, preexistingRound: true },
    OPTIONS,
  );
  assert.deepEqual([after.decision, after.status, after.why], ['allow', 'Needs review', 'preexisting']);
  const reported = decide(
    { findings: [older], coverage: [], fingerprint: 'f' },
    { rounds: 0 },
    { ...OPTIONS, reportPreexisting: true },
  );
  assert.deepEqual([reported.decision, reported.status], ['allow', 'Needs review']);
  // With the agent's own problem in the same round, the older one rides along once.
  const own = { ...finding('new'), kind: 'security' };
  assert.deepEqual(
    decide({ findings: [own, older], coverage: [], fingerprint: 'f' }, { rounds: 0 }, OPTIONS).items.length,
    2,
  );

  const root = await project(t);
  const deps = scripted({ findings: [older], fingerprint: 'f1' }, { findings: [older], fingerprint: 'f2' });
  const first = await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  const second = await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  assert.deepEqual([first.kind, second.kind], ['continue', 'preexisting']);
  assert.match(
    second.output.systemMessage,
    /Needs review — the problems left were already there before this session\. 1 problem\(s\) remain\./,
  );
  const state = await openProjectState(root);
  assert.deepEqual((await state.read(FINDINGS_RECORD)).findings, [older]);
});

test('the review state goes from one stop to the next in the cycle, and a new prompt starts without it', async t => {
  const root = await project(t);
  const state = { calls: 1, fingerprint: 'f1', findings: [], coverage: [] };
  const deps = scripted(
    { findings: [finding('a')], fingerprint: 'f1', review: state },
    { findings: [finding('a')], fingerprint: 'f2', review: { ...state, calls: 2 } },
  );
  await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  assert.deepEqual(
    deps.calls.map(call => call.review),
    [null, state],
  );
  await runPrompt({ harness: 'claude', input: prompt(root), root: null, options: OPTIONS, deps });
  await runStop({ harness: 'claude', input: stop(root), root: null, options: OPTIONS, deps });
  assert.equal(deps.calls[2].review, null);
});

test('a check whose program is missing is Blocked; a project check that exits 2 failed', async t => {
  const root = await project(t);
  const run = async command => {
    await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false, checks: [{ id: 'test', command }] }));
    const result = await evaluate({ root, baseline: null, options: { ...OPTIONS, trustChecks: true } });
    return { kinds: result.findings.map(item => item.kind), result };
  };
  const missing = await run(['chalko-no-such-program-for-this-test']);
  assert.deepEqual(missing.kinds, ['blocked']);
  assert.match(missing.result.findings[0].title, /check test could not run/);
  assert.match(missing.result.findings[0].detail, /\S/);
  assert.equal(decide(missing.result, { rounds: 0 }, OPTIONS).status, 'Blocked');
  // Exit 2 from the project's own command is a failure like any other; only Chalko's own checks use it for could not run.
  const two = await run([process.execPath, '-e', 'process.exit(2)']);
  assert.deepEqual(two.kinds, ['check']);
});

test('a stop the gate could not evaluate is shown beside the result before it, which it does not replace', async t => {
  const root = await project(t);
  const env = { ...process.env };
  const gate = async evaluated => {
    const stdin = new PassThrough();
    stdin.end(JSON.stringify(stop(root)));
    let output = '';
    await gateMain(['--harness', 'claude', '--trust-checks'], {
      stdin,
      write: text => (output += text),
      env,
      deps: { evaluate: evaluated },
    });
    return JSON.parse(output);
  };
  await gate(async () => ({ findings: [], coverage: [], fingerprint: 'f', snapshot: null, checks: [] }));
  const verified = await status(root, { env });
  assert.equal(verified.last.status, 'Verified');
  assert.equal(verified.failedSince, undefined);
  const failed = await gate(async () => {
    throw Error('Configured criteria must be inventoried repository paths');
  });
  assert.match(failed.systemMessage, /could not run the gate/);
  const after = await status(root, { env });
  assert.equal(after.last.status, 'Verified', 'the earlier result and its findings are kept');
  assert.match(after.failedSince.error, /Configured criteria must be inventoried/);
  const lines = [];
  await statusCommand([root], { print: line => lines.push(line), env });
  assert.match(lines.join('\n'), /Since then: {2}the gate could not run \(.+\): Chalko could not run the gate/);
});

test('a snapshot of a project at the inventory limit is kept, and one too large still lets the gate run', async t => {
  const root = await project(t);
  const env = { ...process.env, CHALKO_STATE_DIR: join(await project(t), 'state') };
  const path = i => 'packages/app-' + (i % 40) + '/src/components/feature-' + i + '/component-file-' + i + '.tsx';
  const map = Object.fromEntries(Array.from({ length: 20000 }, (_, i) => [path(i), 'a'.repeat(64)]));
  const snapshot = { head: null, files: map, behavior: map, validators: [], source: 'prompt' };
  const state = await openProjectState(root, { env });
  await state.write('session-big', { cycle: { baseline: snapshot }, carry: snapshot });
  assert.equal(Object.keys((await state.read('session-big')).carry.files).length, 20000);

  // A store that refuses big records: the prompt baseline is cut to its commit, and the stop says what that costs.
  const small = {
    ...state,
    write: async (name, data) => {
      if (JSON.stringify(data).length > 100000) throw Error('State record is too large: ' + name);
      return state.write(name, data);
    },
  };
  const deps = {
    openState: async () => small,
    captureBaseline: async () => ({ ...snapshot, head: 'abc' }),
  };
  assert.deepEqual(await runPrompt({ harness: 'claude', input: prompt(root), root: null, deps, env }), {
    recorded: true,
  });
  const kept = (await state.read(sessionRecordName('claude', 's1'))).cycle.baseline;
  assert.deepEqual(kept, { head: 'abc', files: null, validators: [], source: 'prompt', trimmed: true });
  const result = await evaluate({ root, baseline: kept, options: { ...OPTIONS, trustChecks: false } });
  assert.match(result.coverage.join('\n'), /too large to keep, so changes count from the last commit/);
});
