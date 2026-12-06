import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename, access, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { installHooks, gateHookCommand, HOOK_FILES } from '../scripts/chalko/hooks.mjs';
import { inspectHookHealth } from '../scripts/chalko/doctor.mjs';
import { resolveMovedCheckout, parseHookCommand } from '../scripts/chalko/worktree.mjs';
import { gateCommand, runGate } from '../scripts/chalko/gate.mjs';

const CLI = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));

async function makeProject(t, prefix = 'chalko-hook-verify-') {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(root, 'index.js'), 'export const ok=true;\n');
  return root;
}

const jsonStream = obj => Readable.from([JSON.stringify(obj)]);

test('moved checkout resilience falls back only when event.root hook references the missing --root, preserving strict protection and logging diagnostics', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'chalko-hook-moved-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const oldDir = join(base, 'old-checkout');
  const newDir = join(base, 'new-checkout');
  await mkdir(oldDir);
  await writeFile(join(oldDir, 'index.js'), 'export const n=1;\n');
  await writeFile(
    join(oldDir, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'fail-check', command: [process.execPath, '-e', 'process.exit(1)'] }], ui: false }),
  );
  await installHooks({
    root: oldDir,
    harness: 'all',
    options: { trustChecks: true, checksOnly: true, requireTests: false },
  });
  // Move the project directory so oldDir becomes ENOENT
  await rename(oldDir, newDir);

  // Confirm hook command parses cleanly and resolveMovedCheckout matches
  const movedClaude = await resolveMovedCheckout({ installedRoot: oldDir, eventRoot: newDir, harness: 'claude' });
  assert.ok(movedClaude);
  assert.equal(movedClaude.target, newDir);
  const movedAg = await resolveMovedCheckout({ installedRoot: oldDir, eventRoot: newDir, harness: 'antigravity' });
  assert.ok(movedAg);
  assert.equal(movedAg.target, newDir);

  // 1. Without --require-install-pin: gates newDir, blocks on failing check, writes warning in gate-report.md & gate.log, never recreates oldDir
  const out = await gateCommand(
    ['--harness', 'claude', '--root', oldDir, '--checks-only', '--trust-checks', '--allow-untested'],
    {
      stdin: jsonStream({
        session_id: 's-move-1',
        transcript_path: 't',
        cwd: newDir,
        hook_event_name: 'Stop',
        stop_hook_active: false,
      }),
      deps: { env: {} },
    },
  );
  assert.equal(out.decision, 'block', 'moved checkout must still execute the gate and block failing checks');
  assert.match(out.reason, /fail-check/);
  await assert.rejects(access(oldDir), { code: 'ENOENT' }, 'must never recreate the old moved-from path');
  const reportMd = await readFile(join(newDir, '.chalko/gate-report.md'), 'utf8');
  assert.match(reportMd, /moved/i);
  assert.match(reportMd, /install-hooks/i);
  const logEntries = (await readFile(join(newDir, '.chalko/gate.log'), 'utf8'))
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.ok(
    logEntries.some(e => e.movedFrom && typeof e.warning === 'string' && /install-hooks/i.test(e.warning)),
    JSON.stringify(logEntries),
  );

  // 1b. Antigravity moved checkout blocks with decision:'continue' and UserPromptSubmit baseline also resolves moved checkout
  const agOut = await gateCommand(
    ['--harness', 'antigravity', '--root', oldDir, '--checks-only', '--trust-checks', '--allow-untested'],
    {
      stdin: jsonStream({
        conversationId: 'ag-move-1',
        workspacePaths: [newDir],
        fullyIdle: true,
        terminationReason: 'model_stop',
        executionNum: 1,
      }),
      deps: { env: {} },
    },
  );
  assert.equal(agOut.decision, 'continue');
  assert.match(agOut.reason, /fail-check/);
  const baseOut = await gateCommand(['--harness', 'claude', '--root', oldDir, '--capture-baseline'], {
    stdin: jsonStream({ hook_event_name: 'UserPromptSubmit', session_id: 's-base-move', cwd: newDir }),
    deps: { env: {} },
  });
  assert.deepEqual(baseOut, {});
  await assert.rejects(access(oldDir), { code: 'ENOENT' });

  // 2. With --require-install-pin (default installed hook): does NOT bypass install-policy pin AND does NOT fail open with raw ENOENT internal error
  const pinnedOut = await gateCommand(
    [
      '--harness',
      'claude',
      '--root',
      oldDir,
      '--checks-only',
      '--trust-checks',
      '--allow-untested',
      '--require-install-pin',
    ],
    {
      stdin: jsonStream({
        session_id: 's-move-2',
        transcript_path: 't',
        cwd: newDir,
        hook_event_name: 'Stop',
        stop_hook_active: false,
      }),
      deps: { env: {} },
    },
  );
  assert.equal(pinnedOut.decision, undefined);
  assert.match(pinnedOut.systemMessage, /moved/i);
  assert.match(pinnedOut.systemMessage, /install-hooks/i);
  assert.doesNotMatch(pinnedOut.systemMessage, /internal error/i);
  const pinnedLog = (await readFile(join(newDir, '.chalko/gate.log'), 'utf8'))
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))
    .at(-1);
  assert.equal(pinnedLog.kind, 'human');
  assert.ok(pinnedLog.movedFrom);

  // 3. Spoofed cwd security guard: unrelated directory without matching hook MUST NOT be gated
  const spoof = join(base, 'spoof-dir');
  await mkdir(spoof);
  await writeFile(join(spoof, 'index.js'), 'export const x=1;\n');
  assert.equal(await resolveMovedCheckout({ installedRoot: oldDir, eventRoot: spoof, harness: 'claude' }), null);
  // Even if spoof has its OWN CHALKO hook pointing to a different path, it must NOT match oldDir
  await installHooks({ root: spoof, harness: 'claude', options: { trustChecks: true } });
  assert.equal(await resolveMovedCheckout({ installedRoot: oldDir, eventRoot: spoof, harness: 'claude' }), null);
  // Non-CHALKO command mentioning oldDir must NOT match
  await writeFile(
    join(spoof, HOOK_FILES.claude),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `echo "${oldDir}"` }] }] } }),
  );
  assert.equal(await resolveMovedCheckout({ installedRoot: oldDir, eventRoot: spoof, harness: 'claude' }), null);

  // Symlink/junction event.root must NOT be trusted as moved checkout
  const symDir = join(base, 'sym-checkout');
  await symlink(newDir, symDir, 'junction');
  assert.equal(await resolveMovedCheckout({ installedRoot: oldDir, eventRoot: symDir, harness: 'claude' }), null);

  // 4. Strict gateTarget preserved when installed --root still exists
  const existingRoot = await makeProject(t, 'chalko-hook-existing-');
  const copiedOther = await makeProject(t, 'chalko-hook-copied-');
  await installHooks({ root: existingRoot, harness: 'claude', options: { trustChecks: true } });
  await mkdir(join(copiedOther, '.claude'), { recursive: true });
  await writeFile(join(copiedOther, HOOK_FILES.claude), await readFile(join(existingRoot, HOOK_FILES.claude), 'utf8'));
  const seenRoots = [];
  const res = await runGate({
    harness: 'claude',
    root: existingRoot,
    input: {
      session_id: 's-strict',
      transcript_path: 't',
      cwd: copiedOther,
      hook_event_name: 'Stop',
      stop_hook_active: false,
    },
    deps: {
      env: {},
      regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
      runTask: async s => {
        seenRoots.push(s.root);
        s.status = 'verified';
        return s;
      },
      statusReport: async () => ({
        gate: { status: 'Verified', revision: 'r1', reasons: [], scope: 's' },
        checks: [],
        findings: [],
        visualReview: { configured: false, findings: [], opportunities: [], views: [] },
        reviewedScopes: 1,
        totalScopes: 1,
        coverageLimits: [],
        pendingMutation: false,
        stopReason: null,
      }),
    },
  });
  assert.equal(res.kind, 'verified');
  assert.deepEqual(seenRoots, [existingRoot], 'must stay on existingRoot when it still exists');

  // 5. Doctor detects movedCheckout on newDir before reinstall
  const movedHealth = await inspectHookHealth(newDir);
  assert.equal(movedHealth.ok, false);
  assert.equal(movedHealth.harnesses.claude.movedCheckout, true);
  assert.equal(movedHealth.harnesses.claude.rootMatches, false);
  assert.ok(parseHookCommand(gateHookCommand({ harness: 'antigravity', root: newDir, cli: CLI }))?.root);
});
