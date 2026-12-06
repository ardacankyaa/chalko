import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArguments, expandEncodedArgs } from '../scripts/chalko.mjs';
import { gateHookCommand, permitHookCommand } from '../scripts/chalko/hooks.mjs';
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));

test('CLI and MCP main entry points run through a linked checkout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-cli-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = fileURLToPath(new URL('../', import.meta.url)),
    link = join(root, 'checkout');
  await symlink(checkout, link, process.platform === 'win32' ? 'junction' : 'dir');
  const version = await exec(process.execPath, [join(link, 'scripts/chalko.mjs'), '--version']);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  await assert.rejects(
    exec(process.execPath, [join(link, 'scripts/mcp-server.mjs'), '--config', join(root, 'missing.json')]),
    error => error.code === 1 && /ENOENT/.test(error.stderr),
  );
});
test('supervisor command has explicit start stop status operations and refuses ignored execution flags', () => {
  const parsed = parseArguments(['supervisor', 'start', 'folder with spaces', '--json']);
  assert.equal(parsed.operation, 'start');
  assert.equal(parsed.command, 'supervisor');
  assert.equal(parsed.flags.json, true);
  for (const args of [
    ['supervisor', 'start', '.', '--agent', 'codex'],
    ['supervisor', 'restart'],
    ['supervisor', 'status', '.', '--watch'],
  ])
    assert.throws(() => parseArguments(args));
});
test('CLI rejects unknown or malformed options before executing repository code', () => {
  assert.throws(() => parseArguments(['audit', '.', '--max-calls', '0']), /Invalid/);
  assert.throws(() => parseArguments(['fix', '--secret-flag']), /Unknown/);
  assert.throws(() => parseArguments(['audit', '.', 'another-folder']), /one repository/);
  const args = parseArguments(['audit', 'folder with spaces', '--workers', '2', '--agent', 'codex', '--checks-only']);
  assert.equal(parseArguments(['resume', '.', '--with-review']).options.checksOnly, false);
  assert.throws(() => parseArguments(['resume', '.', '--checks-only', '--with-review']), /Conflicting/);
  assert.equal(args.options.concurrency, 2);
  assert.equal(args.options.adapter, 'codex');
  assert.equal(args.options.checksOnly, true);
});
test('project preflight reports required checks without executing them or writing state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko preflight '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { test: "node -e \"require('node:fs').writeFileSync('executed','yes')\"" } }),
  );
  await writeFile(join(root, 'main.js'), 'export const value=1;');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'runtime-ui', command: ['node', 'checks/ui.mjs'] }] }),
  );
  const preview = await invokeCli(['preflight', root, '--json']);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(preview.stderr, '');
  const report = JSON.parse(preview.stdout);
  assert.equal(report.root, root);
  assert.ok(report.checks.some(check => check.command.includes('test')));
  const human = await invokeCli(['preflight', root]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /Project preview.*Required checks/s);
  assert.deepEqual(report.ui, { kind: 'project check', reason: 'runtime-ui' });
  assert.match(human.stdout, /Rendered UI: project check \(runtime-ui\)/);
  assert.deepEqual((await readdir(root)).sort(), ['chalko.config.json', 'main.js', 'package.json']);
  assert.throws(() => parseArguments(['preflight', root, '--trust-checks']), /Usage:/);
  assert.throws(() => parseArguments(['preflight', root, '--json', '--json']), /Usage:/);
});
test('CLI reports the checkout package version', async () => {
  const result = await invokeCli(['--version']);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), pkg.version);
});
test('a missing or non-folder project path is refused with a clear error and nothing is created', async t => {
  const base = await mkdtemp(join(tmpdir(), 'chalko-missing-folder-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const missing = join(base, 'typo', 'project'),
    file = join(base, 'notes.txt');
  await writeFile(file, 'not a folder');
  const commands = [
    ['preflight'],
    ['init'],
    ['install-hooks', '--harness', 'claude', '--dry-run'],
    ['status'],
    ['status', '--json'],
    ['audit', '--checks-only', '--trust-checks'],
    ['fix', '--checks-only', '--trust-checks'],
    ['resume'],
    ['pause'],
    ['archive'],
    ['accept', '--list'],
    ['doctor', '--hooks-only'],
    ['scan'],
    ['integrity', 'verify'],
    ['supervisor', 'status'],
  ];
  // integrity and supervisor take an operation before the folder.
  const withFolder = (args, folder) =>
    ['integrity', 'supervisor'].includes(args[0])
      ? [args[0], args[1], folder, ...args.slice(2)]
      : [args[0], folder, ...args.slice(1)];
  const results = await Promise.all(
    commands.flatMap(args => [invokeCli(withFolder(args, missing)), invokeCli(withFolder(args, file))]),
  );
  results.forEach((result, index) => {
    const args = commands[index >> 1],
      label = args.join(' ') + (index % 2 ? ' <file>' : ' <missing>');
    assert.equal(result.code, 1, label + ': ' + result.stdout + result.stderr);
    assert.equal(result.stdout, '', label);
    assert.match(
      result.stderr,
      index % 2 ? /^CHALKO: Not a folder: .*notes\.txt\r?\n$/ : /^CHALKO: Folder not found: .*project\r?\n$/,
      label,
    );
  });
  assert.deepEqual(await readdir(base), ['notes.txt']);
});
test('actual CLI outside its source directory saves real command evidence and refuses silent task replacement', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko cli '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'main.js'), 'export const value=1;\n');
  const run = async args => {
    try {
      return {
        code: 0,
        ...(await exec(process.execPath, [cli, ...args], { cwd: tmpdir(), timeout: 20000, maxBuffer: 200000 })),
      };
    } catch (e) {
      return { code: e.code, stdout: e.stdout, stderr: e.stderr };
    }
  };
  const first = await run([
    'audit',
    root,
    '--trust-checks',
    '--checks-only',
    '--review-context',
    'inline-small',
    '--json',
  ]);
  assert.equal(first.code, 2);
  const report = JSON.parse(first.stdout);
  assert.equal(report.gate.status, 'Needs review');
  assert.equal(report.reviewContext.policy, 'inline-small');
  assert.equal(report.agentCalls, 0);
  assert.equal(report.checks[0].evidence.exitCode, 0);
  assert.match(report.checks[0].evidence.logHash, /^[a-f0-9]{64}$/);
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8');
  assert.equal((await run(['audit', root, '--checks-only'])).code, 1);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
  await writeFile(join(root, 'main.js'), 'export const value=2;\n');
  const stale = JSON.parse((await run(['status', root, '--json'])).stdout);
  assert.ok(stale.gate.reasons.some(r => r.includes('stale') || r.includes('changed')));
});

test('actual supervisor CLI waits and stops using saved policy without another model prompt', async t => {
  const { root, state } = await quotaFixture(t);
  const initial = await invokeCli(['supervisor', 'status', root, '--json']);
  assert.equal(initial.code, 0);
  assert.equal(JSON.parse(initial.stdout).phase, 'not_started');
  t.after(async () => {
    await invokeCli(['supervisor', 'stop', root, '--json']);
  });
  const started = await invokeCli(['supervisor', 'start', root, '--json']);
  assert.equal(started.code, 0);
  assert.ok(JSON.parse(started.stdout).pid);
  const current = await invokeCli(['supervisor', 'status', root, '--json']);
  assert.equal(JSON.parse(current.stdout).running, true, current.stdout || current.stderr);
  const stopped = await invokeCli(['supervisor', 'stop', root, '--json']);
  assert.equal(stopped.code, 0);
  assert.equal(JSON.parse(stopped.stdout).phase, 'stopped');
  const saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(saved.status, 'paused');
  assert.equal(saved.retryAt, state.retryAt);
  assert.equal(saved.calls, 0);
});
test('actual resume preserves a provider reset deadline and performs no early work', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko quota '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const { createTask, saveTask } = await import('../scripts/chalko/harness.mjs');
  const s = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  s.status = 'waiting_limit';
  s.retryAt = new Date(Date.now() + 3600000).toISOString();
  await saveTask(s);
  try {
    await exec(process.execPath, [cli, 'resume', root, '--json'], { cwd: tmpdir(), timeout: 15000 });
  } catch (e) {
    assert.equal(e.code, 2);
  }
  const after = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(after.status, 'waiting_limit');
  assert.equal(after.evidence.length, 0);
  assert.equal(after.retryAt, s.retryAt);
  try {
    await exec(process.execPath, [cli, 'pause', root], { timeout: 15000 });
  } catch (e) {
    assert.equal(e.code, 2);
  }
  try {
    await exec(process.execPath, [cli, 'resume', root, '--json'], { timeout: 15000 });
  } catch (e) {
    assert.equal(e.code, 2);
  }
  const resumed = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(resumed.status, 'waiting_limit');
  assert.equal(resumed.evidence.length, 0);
});
async function quotaFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko quota pause '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const { createTask, saveTask } = await import('../scripts/chalko/harness.mjs');
  const state = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  state.status = 'waiting_limit';
  state.retryAt = new Date(Date.now() + 3600000).toISOString();
  await saveTask(state);
  return { root, state };
}
async function invokeCli(args) {
  try {
    return { code: 0, ...(await exec(process.execPath, [cli, ...args], { timeout: 15000, maxBuffer: 200000 })) };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}
test('repeated actual pause commands preserve a future provider quota deadline', async t => {
  const { root, state } = await quotaFixture(t);
  assert.equal((await invokeCli(['pause', root, '--json'])).code, 2);
  assert.equal((await invokeCli(['pause', root, '--json'])).code, 2);
  assert.equal((await invokeCli(['resume', root, '--json'])).code, 2);
  const saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(saved.status, 'waiting_limit');
  assert.equal(saved.retryAt, state.retryAt);
  assert.equal(saved.evidence.length, 0);
});
test('interrupting an actual watch invocation preserves quota intent before resuming', async t => {
  const { root, state } = await quotaFixture(t);
  // Emit the registered signal portably: Windows child.kill cannot reliably
  // deliver POSIX SIGINT handlers. The real CLI interrupt path exits the child.
  // Trigger SIGINT only after watch has installed its listener and entered the
  // quota-wait timer instead of racing startup/lock acquisition with a sleep.
  const cliModule = new URL('../scripts/chalko.mjs', import.meta.url).href;
  const wrapper = [
    'const realSetTimeout=globalThis.setTimeout; let sent=false;',
    'globalThis.setTimeout=(fn,ms,...args)=>{',
    ' const handle=realSetTimeout(fn,ms,...args);',
    ' if(!sent&&Number(ms)>=15000&&process.listenerCount("SIGINT")>0){',
    '  sent=true; globalThis.setTimeout=realSetTimeout;',
    '  queueMicrotask(()=>process.emit("SIGINT"));',
    ' }',
    ' return handle;',
    '};',
    'const {main}=await import(' + JSON.stringify(cliModule) + ');',
    'await main(' + JSON.stringify(['resume', root, '--watch']) + ');',
  ].join('\n');
  try {
    await exec(process.execPath, ['--input-type=module', '-e', wrapper], { timeout: 10000 });
    assert.fail('Expected signal-handler exit');
  } catch (error) {
    assert.equal(error.code, 130);
  }
  const interrupted = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(interrupted.status, 'paused');
  assert.equal(interrupted.resumeAfterQuota, true);
  assert.equal(interrupted.interruption?.signal, 'SIGINT');
  assert.equal((await invokeCli(['resume', root, '--json'])).code, 2);
  const saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(saved.status, 'waiting_limit');
  assert.equal(saved.retryAt, state.retryAt);
  assert.equal(saved.evidence.length, 0);
});
test('failed --new preparation preserves the sole active task for invalid agent options', async t => {
  const { root } = await quotaFixture(t),
    before = await readFile(join(root, '.chalko/task.json'), 'utf8');
  const result = await invokeCli(['audit', root, '--new', '--agent', 'invalid-provider']);
  assert.equal(result.code, 1);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
});
test('failed --new preparation preserves the active task when repository policy is malformed', async t => {
  const { root } = await quotaFixture(t),
    before = await readFile(join(root, '.chalko/task.json'), 'utf8');
  await writeFile(join(root, 'chalko.config.json'), '{broken policy');
  const result = await invokeCli(['audit', root, '--new', '--checks-only']);
  assert.equal(result.code, 1);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
});
test('actual status reads a running repair without recovery or checkpoint changes', async t => {
  const { root, state } = await quotaFixture(t),
    { saveTask } = await import('../scripts/chalko/harness.mjs');
  state.status = 'running';
  state.stopReason = null;
  state.active = { kind: 'repair', id: 'repair-live' };
  state.pendingMutation = true;
  state.execution = { id: 'live', startedAt: new Date().toISOString(), initialActiveMs: 0, remainingMs: 60000 };
  await saveTask(state);
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8');
  const result = await invokeCli(['status', root, '--json']);
  assert.equal(result.code, 2);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'running');
  assert.equal(report.gate.status, 'Needs review');
  assert.equal(report.stopReason, null);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
});
test('gate and permit typed in a terminal print guidance to stderr and nothing to stdout; piped hook input is unaffected', async () => {
  const { main } = await import('../scripts/chalko.mjs');
  for (const command of ['gate', 'permit']) {
    let err = '';
    const out = [];
    const log = console.log;
    console.log = (...a) => out.push(a.join(' '));
    try {
      assert.equal(
        await main([command, '--harness', 'claude'], {
          stdin: { isTTY: true },
          stderr: {
            write: s => {
              err += s;
            },
          },
        }),
        2,
      );
    } finally {
      console.log = log;
    }
    assert.deepEqual(out, [], 'no stdout banner');
    assert.match(err, /hook entry point/);
    assert.match(err, /install-hooks/);
  }
});
test('Antigravity hook commands survive cmd.exe splitting: one --args token restores every argument intact', () => {
  const root = 'C:/Users/dev/Projects/Sağlık App',
    options = { adapter: 'claude', trustChecks: true, maxMinutes: 15, model: 'claude-sonnet-5-5' };
  for (const command of [
    gateHookCommand({ harness: 'antigravity', root, options, cli: '/v/chalko.mjs', node: '/pinned/node' }),
    permitHookCommand({
      harness: 'antigravity',
      root,
      checks: ['npm --ignore-scripts run test'],
      cli: '/v/chalko.mjs',
      node: '/pinned/node',
    }),
  ]) {
    const tokens = command.split(' ').slice(2);
    assert.ok(
      tokens.every(t => !/["\s]/.test(t)),
      command,
    );
    const parsed = parseArguments(tokens);
    assert.ok(['gate', 'permit'].includes(parsed.command));
    assert.equal(parsed.argv[parsed.argv.indexOf('--root') + 1], root);
  }
  assert.deepEqual(
    parseArguments(
      gateHookCommand({ harness: 'antigravity', root, options, cli: '/v/chalko.mjs', node: '/pinned/node' })
        .split(' ')
        .slice(2),
    ).argv.slice(0, 2),
    ['--harness', 'antigravity'],
  );
  for (const bad of [
    ['--args'],
    ['--args', 'not*base64'],
    ['--args', Buffer.from('{"a":1}').toString('base64url')],
    ['--args', Buffer.from('["--args"]').toString('base64url')],
    ['--args', 'W10', '--args', 'W10'],
  ])
    assert.throws(() => expandEncodedArgs(['gate', ...bad]), /Invalid --args/);
  assert.deepEqual(expandEncodedArgs(['gate', '--x']), ['gate', '--x']);
});

test('resume --mode fix promotes an audit while preserving current evidence and its spent budget', async t => {
  const { createTask, runTask } = await import('../scripts/chalko/harness.mjs');
  const root = await mkdtemp(join(tmpdir(), 'chalko-cli-promote-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const value=1;\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e 0' } }));
  const state = await createTask(root, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    reviewStrategy: 'combined-small',
    maxAgentCalls: 1,
  });
  await runTask(state, {
    invokeAgent: async input => ({
      status: 'completed',
      providerInvoked: true,
      usage: { inputTokens: 10, outputTokens: 5 },
      text: JSON.stringify({
        findings: [],
        reviewedFiles: JSON.parse(input.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'Reviewed',
      }),
    }),
  });
  assert.equal(state.calls, 1);
  assert.equal(state.reviews.length, 1);
  const before = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  const rejected = await invokeCli(['resume', root, '--mode', 'fix', '--recheck-scope', 'nonexistent']);
  assert.equal(rejected.code, 1);
  assert.deepEqual(JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8')), before);
  const invalidUX = await invokeCli(['resume', root, '--mode', 'fix', '--improve-ux']);
  assert.equal(invalidUX.code, 1);
  assert.match(invalidUX.stderr, /visualReview/);
  assert.deepEqual(JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8')), before);
  const result = await invokeCli(['resume', root, '--mode', 'fix', '--json']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(saved.mode, 'fix');
  assert.equal(saved.id, state.id);
  assert.equal(saved.calls, state.calls);
  assert.equal(saved.options.maxAgentCalls, 1);
  assert.deepEqual(saved.reviews, before.reviews);
  assert.deepEqual(saved.evidence, before.evidence);
  assert.deepEqual(saved.usage, before.usage);
  assert.ok(saved.activeMs >= before.activeMs);
});

test('audit promotion rejects incompatible flags and keeps an offline checkpoint unchanged', async t => {
  assert.throws(() => parseArguments(['audit', '.', '--mode', 'fix']), /--mode/);
  assert.throws(() => parseArguments(['resume', '.', '--mode', 'fix', '--new']), /--new/);
  const { root } = await quotaFixture(t);
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8');
  const rejected = await invokeCli(['resume', root, '--mode', 'fix', '--checks-only']);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /checks-only/i);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
});

test('interrupt during resume reconciliation preserves an earlier unresolved stop receipt', async t => {
  const { root, state } = await quotaFixture(t);
  const { saveTask } = await import('../scripts/chalko/harness.mjs');
  const log = '.chalko/logs/reconcile-stop.json';
  const prior = {
    signal: 'SIGTERM',
    termination: 'unconfirmed',
    stopRequestedAt: new Date().toISOString(),
    terminationUnconfirmed: [123456789],
    processes: [{ pid: 123456789, confirmed: false }],
  };
  state.interruption = prior;
  state.evidence.push({ log, logHash: '0'.repeat(64) });
  await saveTask(state);
  const cliModule = new URL('../scripts/chalko.mjs', import.meta.url).href;
  const stopDuringLstat = [
    'import fs from "node:fs/promises"; import {syncBuiltinESMExports} from "node:module";',
    'const lstat=fs.lstat; let sent=false;',
    'fs.lstat=async(path,...options)=>{ if(!sent&&String(path).endsWith("reconcile-stop.json")){sent=true; process.emit("SIGINT");} return lstat(path,...options); };',
    'syncBuiltinESMExports();',
    'const {main}=await import(' + JSON.stringify(cliModule) + ');',
    'await main(' + JSON.stringify(['resume', root]) + ');',
  ].join('\n');
  await assert.rejects(
    exec(process.execPath, ['--input-type=module', '-e', stopDuringLstat], { timeout: 10000 }),
    error => error.code === 130,
  );
  const saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.equal(saved.status, 'paused');
  assert.deepEqual(saved.interruption, prior);
  assert.deepEqual(saved.interruptionHistory.at(-2), prior);
  assert.equal(saved.interruptionHistory.at(-1).signal, 'SIGINT');
  const resumed = await invokeCli(['resume', root, '--json']);
  assert.equal(resumed.code, 3);
  assert.match(JSON.parse(resumed.stdout).stopReason, /unconfirmed/i);
});

test('saved process logs retain unresolved legacy evidence stored as a PID only', async t => {
  const { root, state } = await quotaFixture(t);
  const { inspectSavedProcessLogs } = await import('../scripts/chalko/harness.mjs');
  const { hash } = await import('../scripts/chalko/evidence.mjs');
  const log = '.chalko/logs/other-process.json';
  const raw = JSON.stringify({ termination: { confirmed: false, pid: 987654321 } });
  await mkdir(join(root, '.chalko/logs'), { recursive: true });
  await writeFile(join(root, log), raw);
  state.interruption = {
    termination: 'unknown',
    stopRequestedAt: new Date().toISOString(),
    terminationUnconfirmed: [123456789],
    processes: [{ pid: 123456789, confirmed: true }],
  };
  state.evidence.push({ log, logHash: hash(raw), checkId: 'test' });
  await inspectSavedProcessLogs(state);
  assert.ok(state.interruption.terminationUnconfirmed.includes(123456789));
  assert.ok(state.interruption.processes.some(process => process.pid === 987654321));
});

test('archive moves an idle CLI task to history byte for byte so the gate can own the folder', async t => {
  const { root } = await quotaFixture(t);
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8');
  const result = await invokeCli(['archive', root, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const { archived, status } = JSON.parse(result.stdout);
  assert.equal(status, 'waiting_limit');
  assert.match(archived, /^\.chalko\/history\/\d+-[0-9a-f-]+\.json$/);
  assert.equal(await readFile(join(root, archived), 'utf8'), before);
  await assert.rejects(readFile(join(root, '.chalko/task.json'), 'utf8'), { code: 'ENOENT' });
  const again = await invokeCli(['archive', root]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /No saved CHALKO task/);
});

test('archive refuses a gate-owned task or an unreconciled repair and leaves the checkpoint untouched', async t => {
  const { createTask, saveTask } = await import('../scripts/chalko/harness.mjs');
  // Gate ownership comes from the owner record written when the gate creates its task, not from task.json.
  for (const [origin, prepare] of [
    ['gate', () => {}],
    [
      undefined,
      state => {
        state.pendingMutation = true;
      },
    ],
  ]) {
    const root = await mkdtemp(join(tmpdir(), 'chalko archive refuse '));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    const state = await createTask(root, 'audit', { checksOnly: true }, { origin });
    prepare(state);
    await saveTask(state);
    const before = await readFile(join(root, '.chalko/task.json'), 'utf8');
    const result = await invokeCli(['archive', root]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /gate owns this task|reconcil/);
    assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
    await assert.rejects(readdir(join(root, '.chalko/history')), { code: 'ENOENT' });
  }
});

test('archive accepts only a folder and --json', () => {
  assert.throws(() => parseArguments(['archive', '.', '--agent', 'claude']), /Archive accepts only/);
  assert.throws(() => parseArguments(['archive', '.', '--new']), /Archive accepts only/);
  assert.equal(parseArguments(['archive', '.', '--json']).flags.json, true);
});

test('archive hands over a task that still lives in the former .vyrun folder', async t => {
  const { root } = await quotaFixture(t);
  await mkdir(join(root, '.vyrun'));
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8');
  await writeFile(join(root, '.vyrun/task.json'), before);
  await rm(join(root, '.chalko/task.json'));
  const result = await invokeCli(['archive', root, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const { archived } = JSON.parse(result.stdout);
  assert.equal(await readFile(join(root, archived), 'utf8'), before);
  await assert.rejects(readFile(join(root, '.vyrun/task.json'), 'utf8'), { code: 'ENOENT' });
  await assert.rejects(readFile(join(root, '.vyrun/task.json.lock'), 'utf8'), { code: 'ENOENT' });
});
