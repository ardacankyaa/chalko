import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli/main.mjs';
import { ACCEPTED_RECORD, FINDINGS_RECORD, openProjectState } from '../src/state/store.mjs';

const BIN = fileURLToPath(new URL('../bin/chalko.mjs', import.meta.url));
const run = promisify(execFile);

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function cli(argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { print: line => out.push(line), printError: line => err.push(line), ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const result = (findings = [], coverage = []) => ({
  revision: null,
  fingerprint: 'f',
  changed: [],
  changeSource: 'git',
  checks: [{ id: 'test', command: ['npm', 'test'], status: 'passed', exitCode: 0 }],
  findings,
  acceptedCount: 0,
  coverage,
  snapshot: null,
});

test('the main help is short, and every command has its own help', async () => {
  const bare = await cli([]);
  assert.equal(bare.code, 1);
  assert.ok(bare.out.split('\n').length <= 16, bare.out);
  assert.equal((await cli(['--help'])).code, 0);
  for (const name of ['install-hooks', 'check', 'status', 'accept', 'gate']) {
    const shown = await cli([name, '--help']);
    assert.equal(shown.code, 0);
    assert.match(shown.out, new RegExp('^Usage: chalko ' + name));
    assert.ok(shown.out.split('\n').length <= 30, name);
    assert.match(bare.out, new RegExp('\\n  ' + name + ' '));
  }
  const unknown = await cli(['audit']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /unknown command "audit"/);
});

test('unknown options are errors with exit status 1', async t => {
  const root = await project(t);
  const typo = await cli(['check', root, '--trust-check']);
  assert.equal(typo.code, 1);
  assert.match(typo.err, /chalko check: .*--trust-check/);
  assert.equal((await cli(['install-hooks', root])).code, 1, '--harness is required');
});

test('chalko check exits 0, 2 or 3 by status, writes only its report, and keeps no state', async t => {
  const root = await project(t);
  const cases = [
    [result(), 0, 'Verified'],
    [result([{ key: 'k', kind: 'check', severity: 'high', title: 'check test failed' }]), 2, 'Needs review'],
    [result([], ['No project checks were found.']), 2, 'Needs review'],
    [result([{ key: 'b', kind: 'blocked', severity: 'high', title: 'Nothing was run' }]), 3, 'Blocked'],
    [result([{ key: 'l', kind: 'review', severity: 'low', title: 'naming' }]), 0, 'Verified'],
  ];
  for (const [evaluated, code, status] of cases) {
    let input;
    const deps = {
      evaluate: async given => {
        input = given;
        return evaluated;
      },
    };
    const shown = await cli(['check', root], { deps });
    assert.equal(shown.code, code, status);
    assert.match(shown.out, new RegExp('^Chalko check: ' + status));
    assert.equal(input.options.trustChecks, true, 'a person running check trusts the checks on disk');
    assert.equal(input.configPin, undefined);
  }
  const json = await cli(['check', root, '--json'], { deps: { evaluate: async () => result() } });
  assert.equal(JSON.parse(json.out).status, 'Verified');
  assert.deepEqual((await readdir(join(root, '.chalko'))).sort(), ['.gitignore', 'check-report.md']);
  assert.match(await readFile(join(root, '.chalko', 'check-report.md'), 'utf8'), /^# Chalko check report/);
  await assert.rejects(readdir((await openProjectState(root)).folder), { code: 'ENOENT' });
  const bad = await cli(['check', root, '--base', 'no-such-ref']);
  assert.equal(bad.code, 1);
});

test('chalko check skips accepted findings unless --ignore-accepted, and only reads the record', async t => {
  const root = await project(t);
  const state = await openProjectState(root);
  await state.write(ACCEPTED_RECORD, { schema: 1, findings: [{ key: 'review:1', reason: 'ok' }] });
  const seen = [];
  const deps = {
    evaluate: async input => {
      seen.push([...input.accepted]);
      return { ...result(), acceptedCount: input.accepted.size };
    },
  };
  const shown = await cli(['check', root], { deps });
  assert.match(shown.out, /1 accepted finding\(s\) not counted/);
  await cli(['check', root, '--ignore-accepted'], { deps });
  assert.deepEqual(seen, [['review:1'], []]);
  assert.deepEqual((await state.read(ACCEPTED_RECORD)).findings.length, 1);
});

test('accept lists findings, needs a terminal, and refuses findings the gate could not verify', async t => {
  const root = await project(t);
  const state = await openProjectState(root);
  await state.write(FINDINGS_RECORD, {
    schema: 1,
    findings: [
      { key: 'review:1', kind: 'review', severity: 'medium', title: 'Unclear error message' },
      { key: 'check:1', kind: 'check', severity: 'high', title: 'check test failed' },
    ],
  });
  const tty = { stdin: { isTTY: true }, stdout: { isTTY: true } };
  const listed = await cli(['accept', root]);
  assert.match(listed.out, /review:1 {2}Unclear error message\n/);
  assert.match(listed.out, /check:1 {2}check test failed {2}\(cannot be accepted\)/);
  const piped = await cli(['accept', root, '--id', 'review:1', '--reason', 'ok'], {
    stdin: { isTTY: false },
    stdout: { isTTY: false },
  });
  assert.match(piped.err, /interactive terminal/);
  assert.match((await cli(['accept', root, '--id', 'check:1', '--reason', 'ok'], tty)).err, /cannot be accepted/);
  assert.match((await cli(['accept', root, '--id', 'review:1'], tty)).err, /--reason is required/);
  // An option value of -h is not a help request: the ambiguous form is an error, the explicit form is a reason.
  const ambiguous = await cli(['accept', root, '--id', 'review:1', '--reason', '-h'], tty);
  assert.equal(ambiguous.code, 1);
  assert.doesNotMatch(ambiguous.out, /^Usage:/);
  assert.equal((await cli(['accept', root, '--id', 'review:1', '--reason=-h'], tty)).code, 0);
  assert.equal((await state.read(ACCEPTED_RECORD)).findings[0].reason, '-h');
  assert.equal((await cli(['accept', root, '--id', 'review:1', '--reason', 'Wording is intended'], tty)).code, 0);
  assert.deepEqual(
    (await state.read(ACCEPTED_RECORD)).findings.map(item => [item.key, item.reason]),
    [['review:1', 'Wording is intended']],
  );
  assert.equal((await cli(['accept', root, '--clear'], tty)).code, 0);
  assert.deepEqual((await state.read(ACCEPTED_RECORD)).findings, []);
  // Releasing what a cycle held is a person's act too.
  const pipedRelease = await cli(['accept', root, '--release'], { stdin: { isTTY: false }, stdout: { isTTY: false } });
  assert.match(pipedRelease.err, /interactive terminal/);
  assert.equal(await state.read('released'), null);
  assert.match((await cli(['accept', root, '--release', '--clear'], tty)).err, /one of --id, --clear and --release/);
  assert.equal((await cli(['accept', root, '--release'], tty)).code, 0);
  assert.ok(Date.parse((await state.read('released')).at) <= Date.now());
});

test('status shows the installed hooks and whether the config still matches its pin', async t => {
  const root = await project(t);
  assert.match((await cli(['status', root])).out, /Hooks: {6}none/);
  const installed = await cli(['install-hooks', root, '--harness', 'claude']);
  assert.equal(installed.code, 0, installed.err);
  assert.match(installed.out, /created: \.claude\/settings\.local\.json/);
  const before = JSON.parse((await cli(['status', root, '--json'])).out);
  assert.deepEqual([before.hooks, before.config], [['claude'], 'matches']);
  await writeFile(join(root, 'chalko.config.json'), '{}');
  assert.equal(JSON.parse((await cli(['status', root, '--json'])).out).config, 'changed since install-hooks');
});

test('install-hooks --dry-run prints the files it would write and writes nothing', async t => {
  const root = await project(t);
  const shown = await cli(['install-hooks', root, '--harness', 'all', '--dry-run']);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /would be created: \.codex\/hooks\.json/);
  assert.deepEqual(await readdir(root), []);
});

test('the installed bin runs the gate and fails open on a malformed event', async () => {
  const child = run(process.execPath, [BIN, 'gate', '--harness', 'claude'], { timeout: 30000 });
  child.child.stdin.end('not json');
  const { stdout } = await child;
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(JSON.parse(lines[0]).systemMessage, /not verified/);
  assert.equal(
    (await run(process.execPath, [BIN, '--version'])).stdout.trim(),
    JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version,
  );
});

test('chalko check warns when nothing is uncommitted and HEAD is ahead of its upstream', async t => {
  const root = await project(t);
  const git = (...args) =>
    run('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: root,
    });
  await writeFile(join(root, '.gitignore'), '.chalko/\n');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false, security: false, checks: [] }));
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  await git('branch', 'published');
  await git('branch', '--set-upstream-to=published');
  const warned = async () => (await cli(['check', root])).out.includes('HEAD is 1 commit ahead of its upstream');
  assert.equal(await warned(), false, 'not ahead');
  await writeFile(join(root, 'cart.mjs'), 'export const total = () => 0;\n');
  await git('add', '-A');
  await git('commit', '-qm', 'work');
  assert.equal(await warned(), true, 'ahead, with nothing uncommitted');
  const json = JSON.parse((await cli(['check', root, '--json'])).out);
  assert.match(json.warnings[0], /chalko check --base @\{upstream\}/);
  assert.equal((await cli(['check', root, '--base', '@{upstream}'])).out.includes('ahead of its upstream'), false);
  await writeFile(join(root, 'cart.mjs'), 'export const total = () => 1;\n');
  assert.equal(await warned(), false, 'uncommitted changes are what it checks');
});
