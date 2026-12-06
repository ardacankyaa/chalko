import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  installHooks,
  installHooksCommand,
  parseInstallArguments,
  verifyInstalledHooks,
  gateHookCommand,
  HOOK_FILES,
  PERMISSION_RECORD,
  ANTIGRAVITY_GROUP,
} from '../scripts/chalko/hooks.mjs';
import { inspectHookHealth, formatHookHealthText } from '../scripts/chalko/doctor.mjs';
import { main, parseArguments } from '../scripts/chalko.mjs';

const CLI = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));

async function makeProject(t, prefix = 'chalko-hook-verify-') {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(root, 'index.js'), 'export const ok=true;\n');
  return root;
}

test('CLI parsing accepts --verify, --dry-run --verify and doctor --hooks-only, rejecting invalid combinations', () => {
  const verified = parseArguments(['install-hooks', '.', '--harness', 'all', '--trust-checks', '--verify', '--json']);
  assert.equal(verified.command, 'install-hooks');
  assert.equal(verified.flags.verify, true);
  assert.equal(verified.flags.json, true);
  const dryVerify = parseInstallArguments(['.', '--harness', 'claude', '--dry-run', '--verify']);
  assert.equal(dryVerify.flags.dryRun, true);
  assert.equal(dryVerify.flags.verify, true);
  assert.throws(
    () => parseInstallArguments(['.', '--harness', 'claude', '--uninstall', '--verify']),
    /--verify.*--uninstall|--uninstall.*--verify/i,
  );
  const docHooks = parseArguments(['doctor', '.', '--hooks-only']);
  assert.equal(docHooks.command, 'doctor');
  assert.equal(docHooks.flags.hooksOnly, true);
  const docHooksJson = parseArguments(['doctor', '.', '--hooks-only', '--json']);
  assert.equal(docHooksJson.flags.hooksOnly, true);
  assert.equal(docHooksJson.flags.json, true);
});

test('install-hooks --verify runs real end-to-end synthetic Stop probes across all harnesses without polluting the target project', async t => {
  const root = await makeProject(t);
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'pass-check', command: [process.execPath, '-e', 'process.exit(0)'] }], ui: false }),
  );
  const lines = [];
  const code = await installHooksCommand(
    parseInstallArguments([root, '--harness', 'all', '--trust-checks', '--verify', '--json']),
    { print: line => lines.push(line) },
  );
  assert.equal(code, 0, lines.join('\n'));
  const payload = JSON.parse(lines.join('\n'));
  assert.equal(payload.verification.ok, true);
  assert.equal(payload.verification.targets.length, 3);
  for (const target of payload.verification.targets) {
    assert.equal(target.ok, true, JSON.stringify(target));
    assert.equal(target.configOk, true);
    assert.equal(target.probeOk, true);
    assert.equal(target.probe.ran, true);
    assert.equal(target.probe.exitCode, 0);
    assert.equal(target.probe.actualDecision, target.harness === 'antigravity' ? 'continue' : 'block');
    assert.equal(target.probe.hasReason, true);
    assert.equal(target.staticCheck.nodeExists, true);
    assert.equal(target.staticCheck.cliExists, true);
    assert.equal(target.staticCheck.rootMatches, true);
    assert.equal(target.staticCheck.movedCheckout, false);
  }
  // Target project .chalko must not be polluted by synthetic probe runs
  for (const forbidden of ['.chalko/task.json', '.chalko/gate.json', '.chalko/gate.log', '.chalko/gate-report.md']) {
    await assert.rejects(
      access(join(root, forbidden)),
      { code: 'ENOENT' },
      'target project must not contain ' + forbidden,
    );
  }

  // --dry-run --verify must leave zero hook files or .chalko artifacts
  const dryRoot = await makeProject(t, 'chalko-hook-dry-run-');
  const dryLines = [];
  const dryCode = await installHooksCommand(
    parseInstallArguments([dryRoot, '--harness', 'claude', '--trust-checks', '--dry-run', '--verify', '--json']),
    { print: line => dryLines.push(line) },
  );
  assert.equal(dryCode, 0, dryLines.join('\n'));
  const dryPayload = JSON.parse(dryLines.join('\n'));
  assert.equal(dryPayload.dryRun, true);
  assert.equal(dryPayload.verification.ok, true);
  await assert.rejects(access(join(dryRoot, HOOK_FILES.claude)), { code: 'ENOENT' });
  await assert.rejects(access(join(dryRoot, '.chalko')), { code: 'ENOENT' });
});

test('install-hooks --verify fails closed (exit 3) on missing Node/CLI, root mismatch, disabled Antigravity hook, or non-blocking Stop probe', async t => {
  const root = await makeProject(t);
  // 1. Non-blocking probe via injected runner fails closed with exit 3
  const badProbeRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ systemMessage: 'allowed' }),
    stderr: '',
  });
  const jsonOut = [];
  const failCode = await installHooksCommand(
    parseInstallArguments([root, '--harness', 'claude', '--trust-checks', '--verify', '--json']),
    { print: l => jsonOut.push(l), deps: { runProbe: badProbeRunner } },
  );
  assert.equal(failCode, 3);
  const parsedFail = JSON.parse(jsonOut.join('\n'));
  assert.equal(parsedFail.verification.ok, false);
  assert.equal(parsedFail.verification.targets[0].probeOk, false);

  // Wrong decision WITH a non-empty reason must still fail closed (tests exact harness blocking decision guard)
  const wrongDecisionWithReason = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ decision: 'allow', reason: 'not actually blocking' }),
    stderr: '',
  });
  const wrongDecVer = await verifyInstalledHooks({
    root,
    harness: 'claude',
    deps: { runProbe: wrongDecisionWithReason },
  });
  assert.equal(wrongDecVer.ok, false);
  assert.equal(wrongDecVer.targets[0].probeOk, false);

  // Empty reason also fails closed
  const emptyReasonRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ decision: 'block', reason: '   ' }),
    stderr: '',
  });
  const emptyVer = await verifyInstalledHooks({ root, harness: 'claude', deps: { runProbe: emptyReasonRunner } });
  assert.equal(emptyVer.ok, false);
  assert.equal(emptyVer.targets[0].probeOk, false);

  // Non-zero exit fails closed
  const badExitRunner = async () => ({
    exitCode: 1,
    stdout: JSON.stringify({ decision: 'block', reason: 'fix' }),
    stderr: 'boom',
  });
  const badExitVer = await verifyInstalledHooks({ root, harness: 'claude', deps: { runProbe: badExitRunner } });
  assert.equal(badExitVer.ok, false);

  // 2. Disabled Antigravity hook fails verification
  await installHooks({ root, harness: 'antigravity', options: { trustChecks: true } });
  const agPath = join(root, HOOK_FILES.antigravity);
  const agData = JSON.parse(await readFile(agPath, 'utf8'));
  agData[ANTIGRAVITY_GROUP].enabled = false;
  await writeFile(agPath, JSON.stringify(agData, null, 2));
  const passProbe = async ({ harness }) => ({
    exitCode: 0,
    stdout: JSON.stringify({
      decision: harness === 'antigravity' ? 'continue' : 'block',
      reason: 'Failing required check verify-probe',
    }),
    stderr: '',
  });
  const disabledVer = await verifyInstalledHooks({ root, harness: 'antigravity', deps: { runProbe: passProbe } });
  assert.equal(disabledVer.ok, false);
  assert.equal(disabledVer.targets[0].staticCheck.enabled, false);
  assert.ok(disabledVer.targets[0].issues.some(i => /disabled/i.test(i)));

  // 3. Missing pinned Node executable fails verification
  const claudePath = join(root, HOOK_FILES.claude);
  const missingNode = join(root, 'no-such-node-binary');
  const brokenNodeCmd = gateHookCommand({
    harness: 'claude',
    root,
    cli: CLI,
    node: missingNode,
    options: { trustChecks: true },
  });
  const claudeData = JSON.parse(await readFile(claudePath, 'utf8'));
  claudeData.hooks.Stop[0].hooks[0].command = brokenNodeCmd;
  await writeFile(claudePath, JSON.stringify(claudeData, null, 2));
  const missingNodeVer = await verifyInstalledHooks({ root, harness: 'claude', deps: { runProbe: passProbe } });
  assert.equal(missingNodeVer.ok, false);
  assert.equal(missingNodeVer.targets[0].staticCheck.nodeExists, false);

  const ESC = String.fromCharCode(0x1b),
    BIDI_RLO = String.fromCharCode(0x202e);
  // 4. Moved checkout (--root mismatch) fails verification
  const otherRoot = await makeProject(t, 'chalko-hook-other-');
  const wrongRootCmd = gateHookCommand({
    harness: 'claude',
    root: otherRoot,
    cli: CLI,
    node: process.execPath,
    options: { trustChecks: true },
  });
  claudeData.hooks.Stop[0].hooks[0].command = wrongRootCmd;
  await writeFile(claudePath, JSON.stringify(claudeData, null, 2));
  const mismatchVer = await verifyInstalledHooks({ root, harness: 'claude', deps: { runProbe: passProbe } });
  assert.equal(mismatchVer.ok, false);
  assert.equal(mismatchVer.targets[0].staticCheck.rootMatches, false);
  assert.equal(mismatchVer.targets[0].staticCheck.movedCheckout, true);

  // 4b. Missing pinned chalko.mjs CLI path fails verification
  const missingCliCmd = gateHookCommand({
    harness: 'claude',
    root,
    cli: join(root, 'missing-dir', 'chalko.mjs'),
    node: process.execPath,
    options: { trustChecks: true },
  });
  claudeData.hooks.Stop[0].hooks[0].command = missingCliCmd;
  await writeFile(claudePath, JSON.stringify(claudeData, null, 2));
  const missingCliVer = await verifyInstalledHooks({ root, harness: 'claude', deps: { runProbe: passProbe } });
  assert.equal(missingCliVer.ok, false);
  assert.equal(missingCliVer.targets[0].staticCheck.cliExists, false);
  assert.equal(missingCliVer.targets[0].probe.ran, false);

  // 4c. Codex inline [hooks] conflict in .codex/config.toml fails verification & doctor
  await installHooks({ root, harness: 'codex', options: { trustChecks: true } });
  await writeFile(join(root, '.codex/config.toml'), '[hooks]\n');
  const inlineVer = await verifyInstalledHooks({ root, harness: 'codex', deps: { runProbe: passProbe } });
  assert.equal(inlineVer.ok, false);
  assert.equal(inlineVer.targets[0].staticCheck.inlineHooksConflict, true);
  const inlineDoc = await inspectHookHealth(root);
  assert.equal(inlineDoc.ok, false);
  assert.equal(inlineDoc.harnesses.codex.inlineHooksConflict, true);
  await rm(join(root, '.codex/config.toml'));

  // 5. Text summary fails closed with exit 3 and sanitizes unsafe control/BiDi sequences
  const textOut = [];
  const textCode = await installHooksCommand(
    parseInstallArguments([root, '--harness', 'claude', '--trust-checks', '--verify']),
    {
      print: l => textOut.push(l),
      deps: { runProbe: async () => ({ exitCode: 0, stdout: 'not-json-' + ESC + '[31m' + BIDI_RLO, stderr: '' }) },
    },
  );
  assert.equal(textCode, 3);
  assert.ok(!textOut.join('\n').includes(ESC) && !textOut.join('\n').includes(BIDI_RLO));
  assert.match(textOut.join('\n'), /Verification:\s*FAIL/i);
});

test('doctor inspectHookHealth is read-only, bounded, symlink-safe, tolerant of missing/empty/legacy gate files, and surfaces in doctor CLI', async t => {
  // 1. Clean project: read-only, missing gate files tolerated
  const clean = await makeProject(t, 'chalko-hook-health-clean-');
  const cleanHealth = await inspectHookHealth(clean);
  assert.equal(cleanHealth.ok, true);
  assert.equal(cleanHealth.gateState.status, 'missing');
  assert.equal(cleanHealth.gateLog.status, 'missing');
  assert.equal(cleanHealth.permissionsRecord.present, false);
  await assert.rejects(
    access(join(clean, '.chalko')),
    { code: 'ENOENT' },
    'inspectHookHealth must never create .chalko',
  );

  // 2. Installed hooks + gate.json + >10 gate.log entries with unsafe chars
  const root = await makeProject(t, 'chalko-hook-health-');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'unit', command: ['node', '--version'] }], ui: false }),
  );
  await installHooks({ root, harness: 'all', options: { trustChecks: true } });
  const history = Array.from({ length: 15 }, (_, i) => ({
    at: `2026-11-25T00:00:${String(i).padStart(2, '0')}Z`,
    cycleId: `c-${i}`,
    rounds: i % 3,
    decision: i % 2 ? 'continue' : 'allow',
    kind: 'verified',
    status: 'Verified',
    revision: 'a'.repeat(64),
  }));
  await writeFile(
    join(root, '.chalko/gate.json'),
    JSON.stringify({
      schema: 1,
      cycleId: 'c-14',
      harness: 'claude',
      rounds: 2,
      lastDecision: 'allow',
      lastKind: 'verified',
      lastAt: '2026-11-25T00:00:14Z',
      lastEvaluated: { revision: 'a'.repeat(64), status: 'Verified' },
      history,
    }),
  );
  const ESC = String.fromCharCode(0x1b),
    BIDI_RLO = String.fromCharCode(0x202e);
  const logLines = Array.from({ length: 14 }, (_, i) =>
    JSON.stringify({
      at: `2026-11-25T00:01:${String(i).padStart(2, '0')}Z`,
      harness: 'claude',
      decision: 'allow',
      kind: 'verified',
      reasons: [`line-${i} ${ESC}[31mred${ESC}[0m ${BIDI_RLO}bidi`],
    }),
  );
  await writeFile(join(root, '.chalko/gate.log'), logLines.join('\n') + '\n');

  const health = await inspectHookHealth(root);
  assert.equal(health.ok, true, JSON.stringify(health));
  assert.deepEqual(health.installedHarnesses, ['claude', 'codex', 'antigravity']);
  assert.equal(health.permissionsRecord.present, true);
  assert.equal(health.permissionsRecord.valid, true);
  assert.equal(health.gateState.status, 'ok');
  assert.equal(health.gateState.summary.lastDecision, 'allow');
  assert.equal(health.gateState.summary.lastKind, 'verified');
  assert.equal(health.gateState.summary.rounds, 2);
  assert.equal(health.gateState.summary.harness, 'claude');
  assert.equal(health.gateState.summary.lastEvaluated.status, 'Verified');
  assert.equal(health.gateState.summary.history.length, 10, 'history tail must be bounded to 10');
  assert.equal(health.gateLog.status, 'ok');
  assert.equal(health.gateLog.entries.length, 10, 'gate.log tail must be bounded to 10');
  assert.ok(health.gateLog.entries.at(-1).reasons[0].includes('line-13'));
  assert.ok(
    !JSON.stringify(health).includes(ESC) && !JSON.stringify(health).includes(BIDI_RLO),
    'all strings must be sanitized',
  );

  // 2b. Large >64 KiB gate.log uses bounded tail read without crashing
  const bigLines = Array.from({ length: 600 }, (_, i) =>
    JSON.stringify({
      at: `2026-11-25T02:00:00Z`,
      harness: 'codex',
      decision: 'allow',
      kind: 'verified',
      message: `entry-${i}-` + 'x'.repeat(120),
    }),
  );
  await writeFile(join(root, '.chalko/gate.log'), bigLines.join('\n') + '\n');
  const bigHealth = await inspectHookHealth(root);
  assert.equal(bigHealth.gateLog.status, 'ok');
  assert.equal(bigHealth.gateLog.truncated, true);
  assert.equal(bigHealth.gateLog.entries.length, 10);
  assert.ok(bigHealth.gateLog.entries.at(-1).message.startsWith('entry-599-'));

  // 2c. Symlink/junction safety in inspectHookHealth
  const symProj = await makeProject(t, 'chalko-hook-health-sym-');
  const outside = await makeProject(t, 'chalko-hook-health-out-');
  await symlink(outside, join(symProj, '.claude'), 'junction');
  const symHealth = await inspectHookHealth(symProj);
  assert.equal(symHealth.ok, false);
  assert.equal(symHealth.harnesses.claude.status, 'unsafe_path');

  // 3. Legacy/empty gate.json & malformed gate.log lines tolerated
  const legacy = await makeProject(t, 'chalko-hook-health-legacy-');
  await mkdir(join(legacy, '.chalko'));
  await writeFile(join(legacy, '.chalko/gate.json'), JSON.stringify({ lastDecision: 'allow', rounds: 1 }));
  await writeFile(
    join(legacy, '.chalko/gate.log'),
    'not-json-line\n{"at":"2026-11-25T00:00:00Z","decision":"allow","kind":"skip"}\n',
  );
  const legacyHealth = await inspectHookHealth(legacy);
  assert.equal(legacyHealth.gateState.status, 'ok');
  assert.equal(legacyHealth.gateState.summary.lastDecision, 'allow');
  assert.equal(legacyHealth.gateState.summary.rounds, 1);
  assert.equal(legacyHealth.gateLog.status, 'ok');
  assert.equal(legacyHealth.gateLog.malformedLines, 1);
  assert.equal(legacyHealth.gateLog.entries.length, 1);

  await writeFile(join(legacy, '.chalko/gate.json'), '   \n');
  await writeFile(join(legacy, '.chalko/gate.log'), '');
  const emptyHealth = await inspectHookHealth(legacy);
  assert.equal(emptyHealth.gateState.status, 'empty');
  assert.equal(emptyHealth.gateLog.status, 'empty');

  // 4. Malformed installed-permissions.json flagged
  await writeFile(join(root, PERMISSION_RECORD), '{broken');
  const badPermHealth = await inspectHookHealth(root);
  assert.equal(badPermHealth.ok, false);
  assert.equal(badPermHealth.permissionsRecord.valid, false);

  // 5. Doctor CLI: --hooks-only works offline (text + --json) without calling inspectAgent, and normal doctor preserves existing fields + adds hooks
  const doctorText = [];
  let providerCalls = 0;
  const mockInspect = async opts => {
    providerCalls++;
    return { adapter: opts.adapter, providerInvoked: false, quota: { kind: 'unknown' } };
  };
  t.mock.method(console, 'log', v => doctorText.push(v));
  assert.equal(await main(['doctor', clean, '--hooks-only'], { inspectAgent: mockInspect }), 0);
  assert.equal(providerCalls, 0, '--hooks-only must not invoke provider metadata checks');
  assert.match(doctorText[0], /CHALKO doctor/i);
  assert.match(formatHookHealthText(health), /claude|codex|antigravity/i);

  doctorText.length = 0;
  assert.equal(await main(['doctor', clean, '--hooks-only', '--json'], { inspectAgent: mockInspect }), 0);
  assert.equal(providerCalls, 0);
  const hooksOnlyJson = JSON.parse(doctorText[0]);
  assert.equal(hooksOnlyJson.providerInvoked, false);
  assert.equal(hooksOnlyJson.hooks.gateState.status, 'missing');

  doctorText.length = 0;
  assert.equal(await main(['doctor', clean, '--agent', 'codex', '--json'], { inspectAgent: mockInspect }), 0);
  assert.equal(providerCalls, 1);
  const fullDoc = JSON.parse(doctorText[0]);
  assert.equal(fullDoc.adapter, 'codex');
  assert.equal(fullDoc.providerInvoked, false);
  assert.equal(fullDoc.hooks.ok, true);

  doctorText.length = 0;
  assert.equal(await main(['doctor', clean, '--agent', 'codex', '--text'], { inspectAgent: mockInspect }), 0);
  assert.equal(providerCalls, 2);
  assert.match(doctorText[0], /CHALKO doctor \| codex/);
  assert.match(doctorText[0], /CHALKO doctor \| hooks/);
  await assert.rejects(
    () => main(['doctor', clean, '--hooks-only', '--agent', 'codex'], { inspectAgent: mockInspect }),
    /--hooks-only/,
  );
  await assert.rejects(
    () => main(['doctor', clean, '--text', '--json'], { inspectAgent: mockInspect }),
    /--text|--json/,
  );
});
