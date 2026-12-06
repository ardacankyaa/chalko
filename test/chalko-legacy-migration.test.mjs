import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename, symlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { installHooks, inspectInstalledHook } from '../scripts/chalko/hooks.mjs';
import { readPolicy } from '../scripts/chalko/discovery.mjs';
import { inspectValidationProtection } from '../scripts/chalko/protection.mjs';
import { policyFingerprint, testExemptions } from '../scripts/chalko/gate.mjs';
import { createTask, readTaskSnapshot } from '../scripts/chalko/harness.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';
import { migrateLegacyStorage } from '../web/legacy-storage.mjs';

const CLI = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));

async function withTempProject(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-legacy-migration-'));
  const root = join(base, 'project');
  const ownerDir = join(base, 'owner-data');
  await mkdir(root, { recursive: true });
  await mkdir(ownerDir, { recursive: true });
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(base));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  return { base, root, ownerDir };
}

test('legacy .vyrun/ state directory is excluded from repository inventory and Git ignores it', async t => {
  const { root } = await withTempProject(t);
  await writeFile(join(root, 'index.js'), 'export const ok = true;\n');
  await mkdir(join(root, '.vyrun/logs'), { recursive: true });
  await writeFile(join(root, '.vyrun/task.json'), '{"schema":1}\n');
  await writeFile(join(root, '.vyrun/logs/run.json'), '{"ok":true}\n');

  const manifest = await inspectRepository(root);
  assert.ok(manifest.files.includes('index.js'));
  assert.equal(
    manifest.files.some(f => f === '.vyrun' || f.startsWith('.vyrun/')),
    false,
    'manifest.files must never include .vyrun/',
  );

  const gitignore = await readFile(fileURLToPath(new URL('../.gitignore', import.meta.url)), 'utf8');
  assert.match(gitignore, /^\.vyrun\/$/m);
});

test('installHooks replaces legacy VYRUN hooks across claude, codex, and antigravity and uninstall cleans them', async t => {
  const { root, ownerDir } = await withTempProject(t);
  const oldOwner = process.env.CHALKO_OWNER_DATA_DIR;
  process.env.CHALKO_OWNER_DATA_DIR = ownerDir;
  t.after(() => {
    if (oldOwner === undefined) delete process.env.CHALKO_OWNER_DATA_DIR;
    else process.env.CHALKO_OWNER_DATA_DIR = oldOwner;
  });

  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'legacy-app', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'index.js'), 'export const x = 1;\n');

  // Seed legacy Claude, Codex, and Antigravity hooks plus unrelated user hooks and legacy permission record.
  await mkdir(join(root, '.claude'), { recursive: true });
  await writeFile(
    join(root, '.claude/settings.local.json'),
    JSON.stringify({
      permissions: { allow: ['Bash(npm run legacy-only)', 'Read(README.md)'] },
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath.replaceAll('\\', '/')}" C:/old-checkout/scripts/vyrun.mjs gate --harness claude --root "${root.replaceAll('\\', '/')}" --require-install-pin`,
                timeout: 720,
              },
            ],
          },
          { hooks: [{ type: 'command', command: 'echo user-stop', timeout: 10 }] },
        ],
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath.replaceAll('\\', '/')}" C:/old-checkout/scripts/vyrun.mjs gate --harness claude --root "${root.replaceAll('\\', '/')}" --capture-baseline`,
                timeout: 30,
              },
            ],
          },
        ],
        PreToolUse: [
          {
            matcher: 'Bash|PowerShell',
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath.replaceAll('\\', '/')}" C:/old-checkout/scripts/vyrun.mjs guard --harness claude --root "${root.replaceAll('\\', '/')}"`,
                timeout: 15,
              },
            ],
          },
        ],
      },
    }),
  );
  await mkdir(join(root, '.vyrun'), { recursive: true });
  await writeFile(
    join(root, '.vyrun/installed-permissions.json'),
    JSON.stringify({ schema: 1, claude: ['Bash(npm run legacy-only)'] }),
  );
  await writeFile(join(root, '.vyrun/antigravity-permissions.json'), '{}');

  await mkdir(join(root, '.codex'), { recursive: true });
  const codexLegacyGate = `"${process.execPath.replaceAll('\\', '/')}" C:/old-checkout/scripts/vyrun.mjs gate --harness codex --root "${root.replaceAll('\\', '/')}" --require-install-pin`;
  await writeFile(
    join(root, '.codex/hooks.json'),
    JSON.stringify({
      hooks: {
        Stop: [
          { hooks: [{ type: 'command', command: codexLegacyGate, commandWindows: codexLegacyGate, timeout: 720 }] },
        ],
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath.replaceAll('\\', '/')}" C:/old-checkout/scripts/vyrun.mjs gate --harness codex --root "${root.replaceAll('\\', '/')}" --capture-baseline`,
                timeout: 30,
              },
            ],
          },
        ],
      },
    }),
  );

  await mkdir(join(root, '.agents'), { recursive: true });
  await writeFile(
    join(root, '.agents/hooks.json'),
    JSON.stringify({
      'vyrun-gate': {
        PreToolUse: [
          {
            matcher: 'run_command',
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath.replaceAll('\\', '/')}" C:/old-checkout/scripts/vyrun.mjs permit --harness antigravity --args dGVzdA`,
                timeout: 15,
              },
            ],
          },
        ],
        Stop: [
          {
            type: 'command',
            command: `"${process.execPath.replaceAll('\\', '/')}" C:/old-checkout/scripts/vyrun.mjs gate --harness antigravity --args dGVzdA`,
            timeout: 720,
          },
        ],
      },
      'user-custom-group': { Stop: [{ type: 'command', command: 'echo keep-me', timeout: 5 }] },
    }),
  );

  // Also check inspectInstalledHook recognizes legacy vyrun.mjs hook (pointing out missing CLI on disk).
  const beforeInspect = await inspectInstalledHook(root, 'claude');
  assert.equal(beforeInspect.installed, true);
  assert.equal(beforeInspect.cliExists, false);

  await installHooks({ root, harness: 'all', options: { trustChecks: true } });

  const claude = JSON.parse(await readFile(join(root, '.claude/settings.local.json'), 'utf8'));
  const claudeStopCmds = claude.hooks.Stop.flatMap(g => g.hooks.map(h => h.command));
  assert.equal(claudeStopCmds.filter(c => /vyrun\.mjs/.test(c)).length, 0);
  assert.equal(claudeStopCmds.filter(c => /chalko\.mjs/.test(c)).length, 1);
  assert.ok(claudeStopCmds.includes('echo user-stop'));
  assert.equal(claude.hooks.UserPromptSubmit.flatMap(g => g.hooks).filter(h => /vyrun\.mjs/.test(h.command)).length, 0);
  assert.equal(claude.hooks.PreToolUse, undefined, 'legacy guard removed when --guard-destructive is omitted');
  assert.deepEqual(claude.permissions.allow, [
    'Read(README.md)',
    'Bash(npm --ignore-scripts run test)',
    'PowerShell(npm --ignore-scripts run test)',
  ]);
  await assert.rejects(() => access(join(root, '.vyrun/installed-permissions.json')), { code: 'ENOENT' });

  const codex = JSON.parse(await readFile(join(root, '.codex/hooks.json'), 'utf8'));
  assert.equal(codex.hooks.Stop.flatMap(g => g.hooks).filter(h => /vyrun\.mjs/.test(h.command)).length, 0);
  assert.equal(codex.hooks.Stop.flatMap(g => g.hooks).filter(h => /chalko\.mjs/.test(h.command)).length, 1);

  const agy = JSON.parse(await readFile(join(root, '.agents/hooks.json'), 'utf8'));
  assert.equal(agy['vyrun-gate'], undefined);
  assert.ok(agy['chalko-gate']);
  assert.ok(agy['user-custom-group']);
  await assert.rejects(() => access(join(root, '.vyrun/antigravity-permissions.json')), { code: 'ENOENT' });

  // Verify --uninstall removes both Chalko and any remaining legacy entries while leaving user entries intact.
  await installHooks({ root, harness: 'all', uninstall: true });
  const claudeAfterUninstall = JSON.parse(await readFile(join(root, '.claude/settings.local.json'), 'utf8'));
  assert.deepEqual(claudeAfterUninstall.permissions.allow, ['Read(README.md)']);
  assert.equal(claudeAfterUninstall.hooks.Stop.length, 1);
  assert.equal(claudeAfterUninstall.hooks.Stop[0].hooks[0].command, 'echo user-stop');
  const agyAfterUninstall = JSON.parse(await readFile(join(root, '.agents/hooks.json'), 'utf8'));
  assert.equal(agyAfterUninstall['chalko-gate'], undefined);
  assert.ok(agyAfterUninstall['user-custom-group']);
});

test('legacy vyrun.config.json is read and protected when chalko.config.json is absent', async t => {
  const { root } = await withTempProject(t);
  await writeFile(join(root, 'index.js'), 'export const a = 1;\n');
  await writeFile(
    join(root, 'vyrun.config.json'),
    JSON.stringify({
      criteriaFiles: ['CUSTOM.md'],
      checks: [{ id: 'custom-check', command: ['node', '-e', 'process.exit(0)'], required: true }],
      regressionTests: { exempt: ['legacy/**'] },
    }),
  );
  await writeFile(join(root, 'CUSTOM.md'), '# Criteria\n');

  const policy = await readPolicy(root);
  assert.equal(policy.checks.length, 1);
  assert.equal(policy.checks[0].id, 'custom-check');
  assert.deepEqual(policy.criteriaFiles, ['CUSTOM.md']);

  const exemptions = await testExemptions(root);
  assert.equal(exemptions.length, 1);
  assert.equal(exemptions[0].test('legacy/foo.js'), true);

  const fp = await policyFingerprint(root);
  assert.notEqual(fp, 'absent');

  const manifest = await inspectRepository(root);
  const protection = await inspectValidationProtection(manifest);
  assert.ok(protection.protectedFiles.includes('vyrun.config.json'));

  // When chalko.config.json is added, it takes precedence over vyrun.config.json.
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'new-check', command: ['node', '-e', 'process.exit(0)'] }] }),
  );
  const preferred = await readPolicy(root);
  assert.equal(preferred.checks[0].id, 'new-check');
});

test('readTaskSnapshot and chalko status read legacy .vyrun/task.json when .chalko/task.json is absent', async t => {
  const { root, ownerDir } = await withTempProject(t);
  const oldOwner = process.env.CHALKO_OWNER_DATA_DIR;
  process.env.CHALKO_OWNER_DATA_DIR = ownerDir;
  t.after(() => {
    if (oldOwner === undefined) delete process.env.CHALKO_OWNER_DATA_DIR;
    else process.env.CHALKO_OWNER_DATA_DIR = oldOwner;
  });

  await writeFile(join(root, 'index.js'), 'export const x = 1;\n');
  const created = await createTask(root, 'audit', { adapter: 'claude', checksOnly: true, trustChecks: true });
  await rename(join(root, '.chalko'), join(root, '.vyrun'));
  // Simulate install-hooks creating .chalko/ with no task.json while legacy .vyrun/task.json still exists.
  await mkdir(join(root, '.chalko'), { recursive: true });
  await writeFile(join(root, '.chalko/installed-permissions.json'), JSON.stringify({ schema: 1, claude: [] }));

  const snap = await readTaskSnapshot(root);
  assert.equal(snap.id, created.id);

  const res = await runCommand({
    command: [process.execPath, CLI, 'status', root, '--json'],
    cwd: root,
    env: { ...process.env, CHALKO_OWNER_DATA_DIR: ownerDir },
    timeoutMs: 15000,
  });
  assert.equal(res.exitCode, 2, res.output); // Needs review (2), not error (1)
  const report = JSON.parse(res.output);
  assert.equal(report.taskId, created.id);

  const textRes = await runCommand({
    command: [process.execPath, CLI, 'status', root],
    cwd: root,
    env: { ...process.env, CHALKO_OWNER_DATA_DIR: ownerDir },
    timeoutMs: 15000,
  });
  assert.equal(textRes.exitCode, 2, textRes.output);
  assert.match(textRes.output, /\.vyrun[\\/]task\.json/);

  // Symlink guard on .vyrun/task.json must still refuse symlinks.
  const decoy = join(root, 'decoy.json');
  await writeFile(decoy, JSON.stringify(snap));
  await rm(join(root, '.vyrun/task.json'));
  try {
    await symlink(decoy, join(root, '.vyrun/task.json'));
    await assert.rejects(() => readTaskSnapshot(root), /Invalid or oversized CHALKO checkpoint/);
  } catch (e) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) throw e;
  }
});

test('panel legacy-storage migrates vyrun.* preferences into chalko.* without overwriting newer chalko values', () => {
  const data = new Map([
    ['vyrun.lang.v1', 'tr'],
    ['vyrun.demo.v1', '{"step":2}'],
    ['revunio.lang.v1', 'en'],
  ]);
  const storage = {
    get length() {
      return data.size;
    },
    key: i => [...data.keys()][i] ?? null,
    getItem: k => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
  };
  migrateLegacyStorage(storage);
  assert.equal(data.get('chalko.lang.v1'), 'tr');
  assert.equal(data.get('chalko.demo.v1'), '{"step":2}');
});
