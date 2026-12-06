import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateAdapterContract, integrationContractForHarness, EVIDENCE_LEVELS } from '../src/adapter-contract.mjs';
import { parseArguments } from '../scripts/chalko.mjs';
import { parseGateArguments } from '../scripts/chalko/gate.mjs';
import { parsePermitArguments } from '../scripts/chalko/permit.mjs';

const CLI = join(process.cwd(), 'scripts/chalko.mjs');
function runCli(args, { input, env } = {}) {
  try {
    return {
      code: 0,
      out: execFileSync(process.execPath, [CLI, ...args], {
        encoding: 'utf8',
        ...(input !== undefined ? { input } : {}),
        ...(env ? { env } : {}),
      }),
    };
  } catch (e) {
    return { code: e.status, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
}

test('missing model, effort or version never emits native-verified evidence', () => {
  const noVersion = evaluateAdapterContract({
    adapter: 'antigravity',
    clientMode: 'antigravity-cli',
    model: 'gemini-3.8-flash-low',
  });
  assert.ok(!noVersion.statusBadges.includes('native_verified'));
  assert.equal(noVersion.capabilities.sourceReview.evidence, EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC);

  const noModel = evaluateAdapterContract({
    adapter: 'antigravity',
    clientMode: 'antigravity-cli',
    clientVersion: '1.5.3',
  });
  assert.ok(!noModel.statusBadges.includes('native_verified'));

  const panelAgy = integrationContractForHarness('antigravity');
  assert.ok(!panelAgy.statusBadges.includes('native_verified'));

  const claudeNoEffort = evaluateAdapterContract({
    adapter: 'claude',
    clientVersion: '2.1.325',
    model: 'claude-sonnet-5-5',
    platform: 'win32',
    arch: 'x64',
  });
  assert.ok(!claudeNoEffort.statusBadges.includes('native_verified'));

  const panelClaude = integrationContractForHarness('claude');
  assert.ok(!panelClaude.statusBadges.includes('native_verified'));
});

test('documented CLI commands in README and CHALKO.md match parseArguments', async () => {
  // Docs use the `chalko` bin form; the source-checkout form `node scripts/chalko.mjs` is still matched.
  const COMMANDS =
    'init|preflight|scan|integrity|api-bridge|audit|fix|resume|status|pause|supervisor|doctor|install-hooks|accept|gate|permit|--version';
  const invocation = new RegExp(
    '(?:^|[\\s`(])(?:node scripts/chalko\\.mjs|chalko) ((?:' + COMMANDS + ')\\b[^\\n`]*)',
    'gm',
  );
  const seen = new Set();
  for (const file of ['README.md', 'docs/CHALKO.md']) {
    const doc = await readFile(file, 'utf8');
    let parsed = 0;
    for (const [, raw] of doc.matchAll(invocation)) {
      // Placeholders and a bare command name in prose (`chalko supervisor`) are mentions, not invocations.
      if (/[<|*]/.test(raw) || raw.includes('…') || (/^\S+$/.test(raw.trim()) && raw.trim() !== '--version')) continue;
      const tokens = [];
      let cur = '',
        q = null;
      for (const ch of raw.trim()) {
        if (q) {
          if (ch === q) q = null;
          else cur += ch;
        } else if (ch === '"' || ch === "'") q = ch;
        else if (/\s/.test(ch)) {
          if (cur) {
            tokens.push(cur);
            cur = '';
          }
        } else cur += ch;
      }
      if (cur) tokens.push(cur);
      assert.doesNotThrow(
        () => {
          const invocation = parseArguments(tokens);
          if (invocation.command === 'gate') parseGateArguments(invocation.argv);
          if (invocation.command === 'permit') parsePermitArguments(invocation.argv);
        },
        'Invalid documented CLI invocation in ' + file + ': ' + raw,
      );
      seen.add(tokens[0]);
      parsed++;
    }
    // Anti-vacuity: the matcher must keep finding and parsing real invocations.
    assert.ok(parsed >= 5, file + ' has only ' + parsed + ' parsed CLI invocation(s)');
  }
  for (const command of ['--version', 'gate', 'permit', 'init', 'scan', 'integrity'])
    assert.ok(seen.has(command), 'Expected a documented invocation of ' + command);
});

test('isolated 7-step clean setup, preflight, hook install/uninstall, audit, status, pause and resume workflow', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-g11-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'index.js'), 'export const ok=true;\n');
  await writeFile(join(dir, 'check.mjs'), 'console.log("check ok");\n');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'g11-e2e', scripts: { test: 'node check.mjs' } }, null, 2),
  );
  await mkdir(join(dir, '.claude'), { recursive: true });
  await writeFile(
    join(dir, '.claude/settings.local.json'),
    JSON.stringify(
      {
        permissions: { allow: ['Bash(echo custom)'] },
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-claude-stop' }] }] },
      },
      null,
      2,
    ),
  );
  await mkdir(join(dir, '.codex'), { recursive: true });
  await writeFile(
    join(dir, '.codex/hooks.json'),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-codex-stop' }] }] } }, null, 2),
  );
  await mkdir(join(dir, '.agents'), { recursive: true });
  await writeFile(
    join(dir, '.agents/hooks.json'),
    JSON.stringify({ userGroup: { Stop: [{ type: 'command', command: 'echo user-agy-stop' }] } }, null, 2),
  );

  // Missing-task commands guide user cleanly instead of raw ENOENT
  for (const args of [
    ['status', dir],
    ['resume', dir],
    ['supervisor', 'start', dir],
  ]) {
    const res = runCli(args);
    assert.equal(res.code, 1);
    assert.match(res.err, /No saved CHALKO task checkpoint/i);
    assert.match(res.err, /preflight/i);
  }
  const badDoctor = runCli(['doctor', dir, '--agent', 'cursor']);
  assert.equal(badDoctor.code, 1);
  assert.match(badDoctor.err, /preflight/i);

  // Step 3: Offline preflight (0 model calls, does not create checkpoint, clarifies codex-exec supervisor)
  const execPre = runCli(['preflight', dir, '--agent', 'codex-exec']);
  assert.equal(execPre.code, 0);
  assert.match(execPre.out, /Supervisor wrapper: required/);
  assert.match(execPre.out, /--background/);
  assert.match(execPre.out, /codex exec/i);

  // Step 4 & 7: Dry-run, real install, preserve unrelated settings/hooks, safe uninstall
  const dry = runCli(['install-hooks', dir, '--harness', 'all', '--trust-checks', '--dry-run']);
  assert.equal(dry.code, 0);
  const beforeInstall = await readFile(join(dir, '.claude/settings.local.json'), 'utf8');
  assert.doesNotThrow(() => JSON.parse(beforeInstall));
  assert.equal(runCli(['install-hooks', dir, '--harness', 'all', '--trust-checks']).code, 0);
  const installedClaude = JSON.parse(await readFile(join(dir, '.claude/settings.local.json'), 'utf8'));
  assert.ok(installedClaude.permissions.allow.includes('Bash(echo custom)'));
  assert.ok(installedClaude.permissions.allow.some(r => r.includes('npm --ignore-scripts run test')));
  assert.equal(runCli(['install-hooks', dir, '--harness', 'all', '--uninstall']).code, 0);
  assert.deepEqual(JSON.parse(await readFile(join(dir, '.claude/settings.local.json'), 'utf8')), {
    permissions: { allow: ['Bash(echo custom)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-claude-stop' }] }] },
  });
  assert.deepEqual(JSON.parse(await readFile(join(dir, '.codex/hooks.json'), 'utf8')), {
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-codex-stop' }] }] },
  });
  assert.deepEqual(JSON.parse(await readFile(join(dir, '.agents/hooks.json'), 'utf8')), {
    userGroup: { Stop: [{ type: 'command', command: 'echo user-agy-stop' }] },
  });

  // Step 5, 6, 7: Untrusted audit -> Next hint; trusted checks-only audit -> Needs review + --with-review hint; pause -> resume
  const untrusted = runCli(['audit', dir, '--checks-only']);
  assert.equal(untrusted.code, 2);
  // The first Decision option tells the user how to authorize checks.
  assert.match(
    untrusted.out,
    /Decision \(not Verified; choose one\):\r?\n {2}1\. Checks were not authorized\..*--trust-checks/,
  );

  const trusted = runCli(['audit', dir, '--new', '--checks-only', '--trust-checks']);
  assert.equal(trusted.code, 2);
  assert.match(trusted.out, /1\/1 checks/);
  assert.match(trusted.out, /Decision \(not Verified; choose one\):\r?\n {2}1\. [^\n]*--with-review/);

  const noNew = runCli(['audit', dir, '--checks-only', '--trust-checks']);
  assert.equal(noNew.code, 1);
  assert.match(noNew.err, /Use resume, or --new/);

  assert.equal(runCli(['pause', dir]).code, 2);
  const pausedStatus = runCli(['status', dir]);
  assert.equal(pausedStatus.code, 2);
  assert.match(pausedStatus.out, /Stopped: User paused/);
  assert.match(pausedStatus.out, /Decision \(not Verified; choose one\):\r?\n {2}1\. [^\n]*resume/);
  assert.equal(runCli(['resume', dir, '--checks-only', '--trust-checks']).code, 2);
});

test('init previews non-Node checks and writes an untrusted config only when requested', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = {
    'pyproject.toml': '[tool.pytest.ini_options]\n',
    'test_orders.py': 'def test_orders(): pass\n',
    'go.mod': 'module example.org/order\n',
    'order_test.go': 'package order\n',
    'Cargo.toml': '[package]\nname = "order"\n',
    'src/lib.rs': '#[test] fn check() {}\n',
    'ACCEPTANCE.md': '# Order rules\n',
  };
  await mkdir(join(dir, 'src'));
  for (const [file, body] of Object.entries(files)) await writeFile(join(dir, file), body);
  const configPath = join(dir, 'chalko.config.json');
  const run = runCli(['init', dir, '--json']);
  assert.equal(run.code, 0, run.err);
  const preview = JSON.parse(run.out);
  assert.equal(preview.configStatus, 'preview');
  assert.deepEqual(
    preview.proposedChecks.map(c => c.command),
    [
      ['python', '-m', 'pytest'],
      ['go', 'test', './...'],
      ['cargo', 'test', '--offline'],
    ],
  );
  assert.equal(preview.matrix.find(row => row.criteriaPath === 'ACCEPTANCE.md').status, 'unmapped');
  assert.ok(preview.matrix.every(row => row.evidence === null));
  await assert.rejects(readFile(configPath), { code: 'ENOENT' });
  await assert.rejects(readFile(join(dir, '.chalko', 'task.json')), { code: 'ENOENT' });
  const write = runCli(['init', dir, '--write', '--json']);
  assert.equal(write.code, 0, write.err);
  const written = JSON.parse(write.out);
  assert.equal(written.configStatus, 'created');
  assert.equal(written.matrix.filter(r => r.source === 'check' && r.checkId === 'pytest').length, 1);
  assert.equal(await readFile(join(dir, '.chalko', '.gitignore'), 'utf8'), '*\n');
  const config = await readFile(configPath, 'utf8');
  assert.deepEqual(JSON.parse(config).checks, preview.proposedChecks);
  const discovered = runCli(['preflight', dir]);
  for (const check of preview.proposedChecks) assert.ok(discovered.out.includes(check.id));
  const existing = runCli(['init', dir, '--json']);
  assert.equal(JSON.parse(existing.out).configStatus, 'existing');
  assert.deepEqual(JSON.parse(existing.out).proposedChecks, []);
  assert.ok(JSON.parse(existing.out).matrix.some(row => row.status === 'registered_not_run'));
  const overwrite = runCli(['init', dir, '--write']);
  assert.equal(overwrite.code, 1);
  assert.match(overwrite.err, /already exists/i);
  assert.equal(await readFile(configPath, 'utf8'), config);
  assert.throws(() => parseArguments(['init', dir, '--trust-checks']), /Usage/);
});

test('init refuses non-file configuration entries before discovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'chalko.config.json'));
  assert.match(runCli(['init', dir]).err, /must be a regular project file/i);
  assert.match(runCli(['init', dir, '--write']).err, /already exists/i);
});
test('init leaves tests in an independent nested Go module unmapped', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-go-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'nested'));
  await writeFile(join(dir, 'go.mod'), 'module example.org/root\n');
  await writeFile(join(dir, 'nested/go.mod'), 'module example.org/nested\n');
  await writeFile(join(dir, 'nested/nested_test.go'), 'package nested\n');
  const result = runCli(['init', dir, '--write', '--json']);
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out).configStatus, 'no_suggestions');
  await assert.rejects(readFile(join(dir, 'chalko.config.json')), { code: 'ENOENT' });
});

test('panel-free CLI Stop hook returns failing checks, re-verifies fixes, and surfaces human decisions in-session', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-cli-gate-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'app.mjs'), 'export const ok = false;\n');
  await writeFile(
    join(dir, 'app.test.mjs'),
    "import { ok } from './app.mjs';\nif (!ok) { console.error('app invariant failed'); process.exit(1); }\nconsole.log('app check ok');\n",
  );
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'cli-gate-e2e', scripts: { test: 'node app.test.mjs' } }, null, 2),
  );

  // 1. CLI preflight + dry-run hook preview + explicit hook install (no GUI panel required)
  const pre = runCli(['preflight', dir, '--agent', 'claude', '--checks-only']);
  assert.equal(pre.code, 0, pre.err);
  assert.match(pre.out, /"npm","--ignore-scripts","run","test"/);

  const dry = runCli(['install-hooks', dir, '--harness', 'claude', '--checks-only', '--trust-checks', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  await assert.rejects(readFile(join(dir, '.claude/settings.local.json')), { code: 'ENOENT' });

  const install = runCli(['install-hooks', dir, '--harness', 'claude', '--checks-only', '--trust-checks']);
  assert.equal(install.code, 0, install.err);
  const claudeSettings = JSON.parse(await readFile(join(dir, '.claude/settings.local.json'), 'utf8'));
  const stopHook = claudeSettings.hooks?.Stop?.flatMap(g => g.hooks ?? []).find(h =>
    String(h.command ?? '').includes('chalko.mjs'),
  );
  assert.ok(stopHook, 'Stop hook must register scripts/chalko.mjs gate');
  assert.match(stopHook.command, /gate --harness claude/);

  const cleanEnv = { ...process.env };
  delete cleanEnv.CHALKO_GATE_ACTIVE;

  // 2. Failing check blocks stop via Stop hook and returns actionable failure details to the agent
  const stopFail = runCli(
    ['gate', '--harness', 'claude', '--root', dir, '--checks-only', '--trust-checks', '--allow-untested'],
    {
      input: JSON.stringify({
        hook_event_name: 'Stop',
        cwd: dir,
        session_id: 'cli-gate-sess-1',
        stop_hook_active: false,
      }),
      env: cleanEnv,
    },
  );
  assert.equal(stopFail.code, 0, stopFail.err);
  const failDecision = JSON.parse(stopFail.out);
  assert.equal(failDecision.decision, 'block');
  assert.match(failDecision.reason, /app invariant failed|Check failed: test/i);

  const failedStatusRes = runCli(['status', dir, '--json']);
  assert.equal(failedStatusRes.code, 2, failedStatusRes.err);
  const failedStatus = JSON.parse(failedStatusRes.out);
  assert.equal(failedStatus.checks.length, 1);
  assert.equal(failedStatus.checks[0].current, true);
  assert.equal(failedStatus.checks[0].evidence.status, 'failed');

  // 3. Agent fixes code and re-verifies through Stop hook -> allows stop with verified check summary & human review option
  await writeFile(join(dir, 'app.mjs'), 'export const ok = true;\n');
  const stopPass = runCli(
    ['gate', '--harness', 'claude', '--root', dir, '--checks-only', '--trust-checks', '--allow-untested'],
    {
      input: JSON.stringify({
        hook_event_name: 'Stop',
        cwd: dir,
        session_id: 'cli-gate-sess-1',
        stop_hook_active: true,
      }),
      env: cleanEnv,
    },
  );
  assert.equal(stopPass.code, 0, stopPass.err);
  const passDecision = JSON.parse(stopPass.out);
  assert.equal(passDecision.decision, undefined);
  assert.ok(passDecision.systemMessage, 'Expected in-session summary / decision message after checks pass');
  assert.match(passDecision.systemMessage, /1\/1 required checks pass.*checks-only/i);

  const passedStatusRes = runCli(['status', dir, '--json']);
  assert.equal(passedStatusRes.code, 2, passedStatusRes.err);
  const passedStatus = JSON.parse(passedStatusRes.out);
  assert.equal(passedStatus.checks.length, 1);
  assert.equal(passedStatus.checks[0].current, true);
  assert.equal(passedStatus.checks[0].evidence.status, 'passed');

  // 4. Mid-session policy pin mismatch surfaces a clear in-session human-decision message
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ checks: [] }, null, 2));
  const pinMismatch = runCli(['gate', '--harness', 'claude', '--root', dir, '--checks-only', '--trust-checks'], {
    input: JSON.stringify({
      hook_event_name: 'Stop',
      cwd: dir,
      session_id: 'cli-gate-sess-1',
      stop_hook_active: false,
    }),
    env: cleanEnv,
  });
  assert.equal(pinMismatch.code, 0, pinMismatch.err);
  const mismatchDecision = JSON.parse(pinMismatch.out);
  assert.equal(mismatchDecision.decision, undefined);
  assert.match(mismatchDecision.systemMessage ?? '', /chalko\.config\.json changed|not verified/i);

  // 5. Unapproved checks in a fresh project allow stop with an explicit human-decision message and status --json state
  const untrustedDir = await mkdtemp(join(tmpdir(), 'chalko-cli-gate-untrusted-'));
  t.after(() => rm(untrustedDir, { recursive: true, force: true }));
  await writeFile(join(untrustedDir, 'index.js'), 'export const x = 1;\n');
  await writeFile(
    join(untrustedDir, 'package.json'),
    JSON.stringify({ name: 'untrusted-gate', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
  );
  const stopUntrusted = runCli(
    ['gate', '--harness', 'claude', '--root', untrustedDir, '--checks-only', '--allow-untested'],
    {
      input: JSON.stringify({
        hook_event_name: 'Stop',
        cwd: untrustedDir,
        session_id: 'cli-gate-sess-2',
        stop_hook_active: false,
      }),
      env: cleanEnv,
    },
  );
  assert.equal(stopUntrusted.code, 0, stopUntrusted.err);
  const untrustedDecision = JSON.parse(stopUntrusted.out);
  assert.equal(untrustedDecision.decision, undefined);
  assert.match(untrustedDecision.systemMessage ?? '', /not authorized|--trust-checks|trust/i);
  const untrustedStatusRes = runCli(['status', untrustedDir, '--json']);
  assert.equal(untrustedStatusRes.code, 2, untrustedStatusRes.err);
  const untrustedStatus = JSON.parse(untrustedStatusRes.out);
  assert.ok(
    untrustedStatus.handoff || untrustedStatus.stopReason,
    'status --json should retain human decision details',
  );
});
