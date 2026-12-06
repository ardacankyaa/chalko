import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  projectReadiness,
  unrunTestScripts,
  installHooks,
  parseInstallArguments,
  gateHookCommand,
  quoteArgument,
  applyHookEntry,
  isGateCommand,
  hookTimeout,
  HOOK_FILES,
  installHooksCommand,
  ANTIGRAVITY_SUGGESTION,
  PERMISSION_RECORD,
  permitHookCommand,
  isPermitCommand,
  applyAllowRules,
  claudeAllowRules,
  inspectInstalledHook,
  gateTakeoverNote,
} from '../scripts/chalko/hooks.mjs';
import { createTask } from '../scripts/chalko/harness.mjs';
import { parseArguments } from '../scripts/chalko.mjs';
async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko hooks '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const read = async (root, file) => JSON.parse(await readFile(join(root, file), 'utf8'));
const hookScript = command => {
  const encoded = command.split(' -EncodedCommand ')[1];
  return encoded ? Buffer.from(encoded, 'base64').toString('utf16le') : command;
};
const decodeArgs = command => {
  const payload = /(?:^|[ '])--args[' ]+([A-Za-z0-9_-]+)/.exec(hookScript(command))?.[1];
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
};
const userClaude = {
  permissions: { allow: ['Bash(npm test)'] },
  hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop' }] }],
    PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'npx prettier --write' }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo user-prompt' }] }],
  },
};
const userCodex = { hooks: { Stop: [{ hooks: [{ type: 'command', command: './notify.sh', timeout: 5 }] }] } };
const userAntigravity = { 'team-lint': { Stop: [{ type: 'command', command: 'npm run lint', timeout: 60 }] } };

test('hook commands quote paths, bake the root and gate flags, and refuse shell-expanded characters', () => {
  // Absolute paths follow the host platform: Windows paths are normalized to forward slashes, POSIX paths are kept.
  const windows = process.platform === 'win32',
    command = gateHookCommand({
      harness: 'codex',
      root: windows ? 'C:\\My Projects\\app' : '/My Projects/app',
      cli: windows ? 'C:\\tools\\chalko\\scripts\\chalko.mjs' : '/tools/chalko/scripts/chalko.mjs',
      node: '/pinned/node',
      options: { adapter: 'codex', trustChecks: true, maxRounds: 2, maxMinutes: 5, model: 'gpt-5.5', effort: 'low' },
    });
  assert.equal(
    command,
    windows
      ? '/pinned/node C:/tools/chalko/scripts/chalko.mjs gate --harness codex --root "C:/My Projects/app" --agent codex --trust-checks --max-rounds 2 --max-minutes 5 --model gpt-5.5 --effort low'
      : '/pinned/node /tools/chalko/scripts/chalko.mjs gate --harness codex --root "/My Projects/app" --agent codex --trust-checks --max-rounds 2 --max-minutes 5 --model gpt-5.5 --effort low',
  );
  assert.match(
    gateHookCommand({
      harness: 'claude',
      root: '/p',
      cli: '/v/chalko.mjs',
      options: parseInstallArguments(['/p', '--harness', 'claude', '--allow-untested', '--max-rounds', '2']).options,
    }),
    /--allow-untested --max-rounds 2$/,
  );
  assert.ok(isGateCommand(command));
  assert.ok(isGateCommand('node "C:/a b/scripts/chalko.mjs" gate --harness claude --root x'));
  assert.ok(!isGateCommand('echo chalko gate'));
  for (const bad of ['C:/a"b', '/x/$HOME', '/x/%PATH%', '/x/`id`', '/x/!a']) assert.throws(() => quoteArgument(bad));
  assert.throws(
    () => gateHookCommand({ harness: 'codex', root: '/p', cli: '/v/chalko.mjs', node: 'node' }),
    /absolute Node/,
  );
  assert.equal(hookTimeout({}), 720);
  assert.equal(hookTimeout({ maxMinutes: 5 }), 420);
});
test('new Stop hooks default to deterministic checks and focused source review is explicit', async t => {
  const root = await project(t);
  await writeFile(join(root, 'index.html'), '<h1>Hello</h1>');
  const plan = (harness, options) => installHooks({ root, harness, options, dryRun: true });
  const standard = await plan('codex', { trustChecks: true });
  assert.match(standard.changes[0].command, /--checks-only/);
  assert.doesNotMatch(standard.changes[0].command, /--agent|--focused-review/);
  assert.equal(standard.readiness.review, null);
  const opted = parseInstallArguments([root, '--harness', 'codex', '--focused-review', '--trust-checks']);
  const focused = await plan(opted.harness, opted.options);
  assert.match(focused.changes[0].command, /--focused-review/);
  assert.doesNotMatch(focused.changes[0].command, /--checks-only/);
  assert.equal(focused.readiness.review.entry, 'gate');
  assert.throws(() => parseInstallArguments([root, '--harness', 'codex', '--focused-review', '--max-rounds', '2']));
});

test('install merges every harness file, preserves unrelated user hooks and is idempotent', async t => {
  const root = await project(t);
  await mkdir(join(root, '.claude'));
  await mkdir(join(root, '.codex'));
  await mkdir(join(root, '.agents'));
  await writeFile(join(root, HOOK_FILES.claude), JSON.stringify(userClaude));
  await writeFile(join(root, HOOK_FILES.codex), JSON.stringify(userCodex));
  await writeFile(join(root, HOOK_FILES.antigravity), JSON.stringify(userAntigravity));
  const first = await installHooks({ root, harness: 'all', options: { trustChecks: true, maxMinutes: 5 } });
  assert.deepEqual(
    first.changes.map(c => c.action),
    ['updated', 'updated', 'updated'],
  );
  const claude = await read(root, HOOK_FILES.claude),
    codex = await read(root, HOOK_FILES.codex),
    ag = await read(root, HOOK_FILES.antigravity);
  assert.deepEqual(claude.permissions, userClaude.permissions);
  assert.deepEqual(claude.hooks.PostToolUse, userClaude.hooks.PostToolUse);
  assert.equal(claude.hooks.Stop[0].hooks[0].command, 'echo user-stop');
  assert.deepEqual(claude.hooks.UserPromptSubmit[0], userClaude.hooks.UserPromptSubmit[0]);
  assert.match(claude.hooks.UserPromptSubmit[1].hooks[0].command, /--harness claude .* --capture-baseline$/);
  const mine = claude.hooks.Stop[1].hooks[0];
  assert.equal(mine.type, 'command');
  assert.equal(mine.timeout, 420);
  assert.match(mine.command, /chalko\.mjs"? gate --harness claude --root /);
  assert.match(mine.command, /--trust-checks/);
  assert.ok(mine.command.includes('"' + root.replaceAll('\\', '/') + '"'));
  assert.equal(codex.hooks.Stop[0].hooks[0].command, './notify.sh');
  const cx = codex.hooks.Stop[1].hooks[0];
  assert.equal(cx.commandWindows, cx.command);
  assert.match(cx.command, /--harness codex/);
  assert.equal(cx.timeout, 420);
  const promptHook = codex.hooks.UserPromptSubmit[0].hooks[0];
  assert.equal(promptHook.commandWindows, promptHook.command);
  assert.match(promptHook.command, /--harness codex .* --capture-baseline$/);
  assert.deepEqual(ag['team-lint'], userAntigravity['team-lint']);
  assert.equal(ag['chalko-gate'].Stop[0].type, 'command');
  assert.match(hookScript(ag['chalko-gate'].Stop[0].command), /--harness[' ]+antigravity/);
  assert.equal(ag['chalko-gate'].Stop[0].timeout, 420);
  const snapshot = await Promise.all(Object.values(HOOK_FILES).map(f => readFile(join(root, f), 'utf8')));
  const again = await installHooks({ root, harness: 'all', options: { trustChecks: true, maxMinutes: 5 } });
  assert.deepEqual(
    again.changes.map(c => c.action),
    ['unchanged', 'unchanged', 'unchanged'],
  );
  assert.deepEqual(await Promise.all(Object.values(HOOK_FILES).map(f => readFile(join(root, f), 'utf8'))), snapshot);
  const changed = await installHooks({ root, harness: 'claude', options: { maxRounds: 1 } });
  const replaced = await read(root, HOOK_FILES.claude);
  assert.equal(changed.changes[0].action, 'updated');
  assert.equal(replaced.hooks.Stop.length, 2);
  assert.doesNotMatch(replaced.hooks.Stop[1].hooks[0].command, /--trust-checks/);
  assert.match(replaced.hooks.Stop[1].hooks[0].command, /--max-rounds 1/);
  await installHooks({ root, harness: 'claude', options: { requireTests: false } });
  const untested = await read(root, HOOK_FILES.claude);
  assert.deepEqual(untested.hooks.UserPromptSubmit[0], userClaude.hooks.UserPromptSubmit[0]);
  assert.match(
    untested.hooks.UserPromptSubmit[1].hooks[0].command,
    /--capture-baseline$/,
    'validator integrity uses a snapshot even when regression tests are optional',
  );
  assert.match(untested.hooks.Stop[1].hooks[0].command, /--allow-untested/);
  assert.ok(changed.followUps.some(n => /--trust-checks/.test(n)));
  assert.ok(first.followUps.some(n => /\/hooks/.test(n)));
  assert.ok(first.followUps.some(n => /CLI, App and IDE/.test(n) && /desktop execution remains unverified/.test(n)));
});
test('uninstall removes only the CHALKO entry from each file', async t => {
  const root = await project(t);
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, HOOK_FILES.claude), JSON.stringify(userClaude));
  await mkdir(join(root, '.agents'));
  await writeFile(join(root, HOOK_FILES.antigravity), JSON.stringify(userAntigravity));
  await installHooks({ root, harness: 'all', options: {} });
  const removed = await installHooks({ root, harness: 'all', uninstall: true });
  assert.deepEqual(
    removed.changes.map(c => c.action),
    ['removed', 'removed', 'removed'],
  );
  assert.deepEqual(await read(root, HOOK_FILES.claude), userClaude);
  assert.deepEqual(await read(root, HOOK_FILES.antigravity), userAntigravity);
  // The Codex file held only CHALKO entries, so uninstall deletes it instead of leaving "{}" behind.
  assert.deepEqual(
    removed.changes.map(c => Boolean(c.deleted)),
    [false, true, false],
  );
  await assert.rejects(access(join(root, HOOK_FILES.codex)), { code: 'ENOENT' });
  assert.deepEqual(
    (await installHooks({ root, harness: 'all', uninstall: true })).changes.map(c => c.action),
    ['unchanged', 'unchanged', 'unchanged'],
  );
  const onlyMine = applyHookEntry(
    'claude',
    {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'node /v/scripts/chalko.mjs gate --harness claude --root /p' }] }],
      },
    },
    null,
  );
  assert.deepEqual(onlyMine, {});
  assert.deepEqual(applyHookEntry('claude', { hooks: {} }, null), { hooks: {} });
});
test('hooks installed under the former VYRUN name are replaced on install and removed on uninstall', () => {
  const user = { type: 'command', command: 'echo mine' };
  const legacyGate = { type: 'command', command: 'node "/v/scripts/vyrun.mjs" gate --harness claude --root /p' };
  const legacyBaseline = {
    type: 'command',
    command: 'node "/v/scripts/vyrun.mjs" gate --harness claude --root /p --capture-baseline',
  };
  const legacyGuard = { type: 'command', command: 'node "/v/scripts/vyrun.mjs" guard --harness claude --root /p' };
  assert.equal(isGateCommand(legacyGate.command), true);
  assert.equal(isPermitCommand('node /v/scripts/vyrun.mjs permit --harness antigravity --args e30'), true);
  assert.equal(isGateCommand('node /v/scripts/notvyrun.js gate --harness claude'), false);
  const legacy = {
    hooks: {
      Stop: [{ hooks: [user, legacyGate] }],
      UserPromptSubmit: [{ hooks: [legacyBaseline] }],
      PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [legacyGuard] }],
    },
  };
  const entry = { type: 'command', command: 'node "/c/scripts/chalko.mjs" gate --harness claude --root /p' };
  const replaced = applyHookEntry('claude', legacy, entry);
  assert.deepEqual(replaced.hooks.Stop, [{ hooks: [user, entry] }]);
  assert.equal(replaced.hooks.UserPromptSubmit, undefined);
  assert.equal(replaced.hooks.PreToolUse, undefined);
  assert.deepEqual(applyHookEntry('claude', legacy, null), { hooks: { Stop: [{ hooks: [user] }] } });
  const antigravity = { 'vyrun-gate': { Stop: [legacyGate] }, mine: { Stop: [user] } };
  assert.deepEqual(applyHookEntry('antigravity', antigravity, null), { mine: { Stop: [user] } });
  assert.deepEqual(Object.keys(applyHookEntry('antigravity', antigravity, entry)).sort(), ['chalko-gate', 'mine']);
});
test('dry run writes nothing and invalid or inline hook configuration is refused before any write', async t => {
  const root = await project(t);
  const dry = await installHooks({ root, harness: 'all', dryRun: true, options: {} });
  assert.deepEqual(
    dry.changes.map(c => c.action),
    ['created', 'created', 'created'],
  );
  assert.match(dry.changes[0].content, /"Stop"/);
  for (const file of Object.values(HOOK_FILES)) await assert.rejects(access(join(root, file)));
  await mkdir(join(root, '.codex'));
  await writeFile(join(root, '.codex/config.toml'), 'model="x"\n[hooks]\n');
  await assert.rejects(installHooks({ root, harness: 'all', options: {} }), /inline \[hooks\]/);
  await assert.rejects(access(join(root, HOOK_FILES.claude)));
  await rm(join(root, '.codex/config.toml'));
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, HOOK_FILES.claude), '{broken');
  await assert.rejects(installHooks({ root, harness: 'claude', options: {} }), /not valid JSON/);
  assert.equal(await readFile(join(root, HOOK_FILES.claude), 'utf8'), '{broken');
  await writeFile(join(root, HOOK_FILES.claude), JSON.stringify({ hooks: { Stop: {} } }));
  await assert.rejects(installHooks({ root, harness: 'claude', options: {} }), /non-array/);
});
test('CLI parsing routes gate and install-hooks and validates gate flags at install time', () => {
  const gate = parseArguments(['gate', '--harness', 'claude', '--checks-only']);
  assert.deepEqual(gate, { command: 'gate', argv: ['--harness', 'claude', '--checks-only'] });
  const install = parseArguments([
    'install-hooks',
    'my project',
    '--harness',
    'all',
    '--trust-checks',
    '--max-calls',
    '4',
    '--dry-run',
  ]);
  assert.equal(install.command, 'install-hooks');
  assert.equal(install.harness, 'all');
  assert.deepEqual(install.options, { trustChecks: true, maxAgentCalls: 4 });
  assert.equal(install.flags.dryRun, true);
  assert.match(install.root, /my project$/);
  for (const bad of [
    ['install-hooks'],
    ['install-hooks', '--harness', 'vim'],
    ['install-hooks', '--harness', 'claude', '--max-rounds', '99'],
    ['install-hooks', '--harness', 'claude', '--root', 'x'],
    ['install-hooks', '--harness', 'claude', '--uninstall', '--trust-checks'],
    ['install-hooks', 'a', 'b', '--harness', 'claude'],
  ])
    assert.throws(() => parseInstallArguments(bad.slice(1)));
});
const trusted = async t => {
  const root = await project(t);
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'runtime-ui', command: ['node', 'checks/ui.mjs'] },
        { id: 'odd', command: ['node', 'a(b).mjs'] },
      ],
    }),
  );
  return root;
};
test('Antigravity install adds a PreToolUse permit hook next to the Stop gate and never touches global settings', async t => {
  const root = await trusted(t),
    cli = '/v/chalko.mjs';
  const encoded = permitHookCommand({
    harness: 'antigravity',
    root: 'C:\\My Projects\\app',
    checks: ['node checks/ui.mjs', 'npm test'],
    cli,
    node: '/pinned/node',
  });
  assert.match(
    encoded,
    /^\/pinned\/node \/v\/chalko\.mjs permit --harness antigravity --deny-unlisted --args [A-Za-z0-9_-]+$/,
    'the launcher retains deny policy outside the encoded payload',
  );
  assert.deepEqual(decodeArgs(encoded), [
    '--root',
    'C:/My Projects/app',
    '--check',
    'node checks/ui.mjs',
    '--check',
    'npm test',
  ]);
  assert.ok(
    !permitHookCommand({
      harness: 'antigravity',
      root: '/p',
      checks: [],
      cli,
      options: { askUnlisted: true },
    }).includes('--deny-unlisted'),
    "--ask-unlisted keeps Antigravity's own policy",
  );
  assert.equal(parseInstallArguments(['/p', '--harness', 'antigravity', '--ask-unlisted']).options.askUnlisted, true);
  assert.throws(
    () => parseInstallArguments(['/p', '--harness', 'claude', '--ask-unlisted']),
    /only to the Antigravity/,
  );
  assert.equal(
    permitHookCommand({
      harness: 'codex',
      root: 'C:\\My Projects\\app',
      checks: ['npm test'],
      cli,
      node: '/pinned/node',
    }),
    '/pinned/node /v/chalko.mjs permit --harness codex --root "C:/My Projects/app" --check "npm test"',
    'other harnesses keep the quoted form',
  );
  assert.ok(isPermitCommand('node /v/chalko.mjs permit --harness antigravity --root /p'));
  assert.ok(!isPermitCommand('node /v/chalko.mjs gate --harness antigravity'));
  await mkdir(join(root, '.chalko'));
  await writeFile(join(root, ANTIGRAVITY_SUGGESTION), '{}');
  const dry = await installHooks({ root, harness: 'antigravity', dryRun: true, options: { trustChecks: true }, cli });
  assert.deepEqual(decodeArgs(dry.changes[0].permit).slice(-2), ['--check', 'node checks/ui.mjs']);
  assert.match(hookScript(dry.changes[0].permit), /--deny-unlisted[' ]+--args/);
  await assert.rejects(access(join(root, HOOK_FILES.antigravity)));
  await mkdir(join(root, '.agents'));
  await writeFile(join(root, HOOK_FILES.antigravity), JSON.stringify(userAntigravity));
  const lines = [];
  await installHooksCommand(
    {
      root,
      harness: 'antigravity',
      options: { trustChecks: true, adapter: 'claude' },
      flags: { dryRun: false, uninstall: false, json: false },
    },
    { print: l => lines.push(l) },
  );
  const ag = await read(root, HOOK_FILES.antigravity),
    group = ag['chalko-gate'];
  assert.deepEqual(ag['team-lint'], userAntigravity['team-lint']);
  assert.deepEqual(Object.keys(group), ['PreToolUse', 'Stop']);
  assert.equal(group.PreToolUse[0].matcher, 'run_command');
  assert.equal(group.PreToolUse[0].hooks[0].timeout, 15);
  assert.ok(isPermitCommand(group.PreToolUse[0].hooks[0].command));
  assert.doesNotMatch(group.PreToolUse[0].hooks[0].command, /a\(b\)/);
  assert.match(lines.join('\n'), /PreToolUse run_command:/);
  assert.match(
    lines.join('\n'),
    /auto-approves only read-only Git and the exact trusted checks \(node checks\/ui\.mjs\)/,
  );
  await assert.rejects(access(join(root, ANTIGRAVITY_SUGGESTION)), 'legacy suggestion file removed');
  const untrusted = await installHooks({ root, harness: 'antigravity', options: {}, cli });
  assert.ok(
    !decodeArgs((await read(root, HOOK_FILES.antigravity))['chalko-gate'].PreToolUse[0].hooks[0].command).includes(
      '--check',
    ),
  );
  assert.equal(untrusted.changes[0].action, 'updated');
  await installHooks({ root, harness: 'antigravity', uninstall: true, cli });
  assert.deepEqual(await read(root, HOOK_FILES.antigravity), userAntigravity);
});
test(
  'spaced Antigravity launcher paths preserve argv and piped JSON under Windows cmd.exe',
  { skip: process.platform !== 'win32' },
  async t => {
    const root = await project(t),
      directory = join(root, 'proof ç ‘quote’');
    await mkdir(directory);
    const cli = join(directory, 'chalko.mjs');
    await writeFile(
      cli,
      'let input=""; for await (const chunk of process.stdin) input+=chunk; console.log(JSON.stringify({args:process.argv.slice(2),input}));',
    );
    const command = permitHookCommand({ harness: 'antigravity', root, cli, checks: ['node --test'] });
    assert.ok(isPermitCommand(command));
    assert.ok(isGateCommand(gateHookCommand({ harness: 'antigravity', root, cli })));
    const child = spawn(
      join(process.env.SystemRoot ?? process.env.WINDIR, 'System32', 'cmd.exe'),
      ['/d', '/s', '/c', command],
      { windowsVerbatimArguments: true, windowsHide: true },
    );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.stdin.end('{"value":1}\n');
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout);
    assert.equal(result.input, '{"value":1}\n');
    const { argv } = parseArguments(result.args);
    assert.deepEqual(argv, [
      '--harness',
      'antigravity',
      '--deny-unlisted',
      '--root',
      root.replaceAll('\\', '/'),
      '--check',
      'node --test',
    ]);
  },
);
test('Claude install merges exact project-local allow rules for trusted checks and removes only its own rules', async t => {
  const root = await trusted(t),
    cli = '/v/chalko.mjs',
    mine = ['Bash(node checks/ui.mjs)', 'PowerShell(node checks/ui.mjs)'];
  assert.deepEqual(claudeAllowRules(['node checks/ui.mjs']), mine);
  const userSettings = {
    ...userClaude,
    permissions: { allow: ['Bash(npm test)', 'PowerShell(node checks/ui.mjs)'], deny: ['Read(./.env)'] },
  };
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, HOOK_FILES.claude), JSON.stringify(userSettings));
  const dry = await installHooks({ root, harness: 'claude', dryRun: true, options: { trustChecks: true }, cli });
  assert.deepEqual(dry.changes[0].allow, ['Bash(node checks/ui.mjs)']);
  await assert.rejects(access(join(root, PERMISSION_RECORD)));
  const first = await installHooks({ root, harness: 'claude', options: { trustChecks: true }, cli });
  const settings = await read(root, HOOK_FILES.claude);
  assert.deepEqual(settings.permissions, {
    allow: ['Bash(npm test)', 'PowerShell(node checks/ui.mjs)', 'Bash(node checks/ui.mjs)'],
    deny: ['Read(./.env)'],
  });
  assert.ok(!settings.permissions.allow.some(r => /git|a\(b\)/.test(r)), 'no Git prefix rules and no unsafe check');
  assert.deepEqual(
    (await read(root, PERMISSION_RECORD)).claude,
    ['Bash(node checks/ui.mjs)'],
    'a rule the user already had is not claimed',
  );
  assert.equal(first.changes[0].action, 'updated');
  const bytes = await readFile(join(root, HOOK_FILES.claude), 'utf8');
  assert.equal(
    (await installHooks({ root, harness: 'claude', options: { trustChecks: true }, cli })).changes[0].action,
    'unchanged',
  );
  assert.equal(await readFile(join(root, HOOK_FILES.claude), 'utf8'), bytes);
  await installHooks({ root, harness: 'claude', options: {}, cli });
  assert.deepEqual(
    (await read(root, HOOK_FILES.claude)).permissions.allow,
    ['Bash(npm test)', 'PowerShell(node checks/ui.mjs)'],
    'reinstall without --trust-checks withdraws CHALKO rules',
  );
  await assert.rejects(access(join(root, PERMISSION_RECORD)));
  await installHooks({ root, harness: 'claude', options: { trustChecks: true }, cli });
  await installHooks({ root, harness: 'claude', uninstall: true, cli });
  assert.deepEqual(await read(root, HOOK_FILES.claude), userSettings);
  assert.deepEqual(applyAllowRules({}, { desired: mine }).data, { permissions: { allow: mine } });
  assert.deepEqual(applyAllowRules({ permissions: { allow: mine } }, { desired: [], recorded: mine }).data, {});
  assert.deepEqual(
    applyAllowRules({ permissions: { allow: mine } }, { desired: [], recorded: [] }).data,
    { permissions: { allow: mine } },
    'unrecorded rules are never removed',
  );
  assert.throws(() => applyAllowRules({ permissions: { allow: 'x' } }, { desired: mine }), /non-array/);
  assert.throws(() => applyAllowRules({ permissions: [] }, { desired: mine }), /non-object/);
});
test('hook command bytes are stable across reinstalls and flag order, so Codex trust persists', async t => {
  const root = await trusted(t),
    cli = '/v/chalko.mjs';
  const a = parseInstallArguments([
    root,
    '--harness',
    'codex',
    '--trust-checks',
    '--agent',
    'codex',
    '--max-rounds',
    '2',
    '--model',
    'gpt-x',
  ]).options;
  const b = parseInstallArguments([
    root,
    '--model',
    'gpt-x',
    '--max-rounds',
    '2',
    '--agent',
    'codex',
    '--harness',
    'codex',
    '--trust-checks',
  ]).options;
  assert.equal(
    gateHookCommand({ harness: 'codex', root, options: a, cli }),
    gateHookCommand({ harness: 'codex', root, options: b, cli }),
  );
  const lines = [];
  await installHooksCommand(
    { root, harness: 'codex', options: a, flags: { dryRun: false, uninstall: false, json: false } },
    { print: l => lines.push(l) },
  );
  const first = await readFile(join(root, HOOK_FILES.codex), 'utf8');
  assert.equal((await installHooks({ root, harness: 'codex', options: b })).changes[0].action, 'unchanged');
  assert.equal(await readFile(join(root, HOOK_FILES.codex), 'utf8'), first);
  assert.match(lines.join('\n'), /byte-stable/);
  assert.match(
    lines.join('\n'),
    /Optional Codex rule \(not written\)[^]*prefix_rule\(pattern = \["node","checks\/ui\.mjs"\], decision = "allow"/,
  );
  await assert.rejects(access(join(root, '.codex/rules')));
  assert.equal(
    permitHookCommand({ harness: 'antigravity', root, checks: ['node checks/ui.mjs'], cli }),
    permitHookCommand({ harness: 'antigravity', root, checks: ['node checks/ui.mjs'], cli }),
  );
});
test('install refuses junction or symlink components on hook paths and writes nothing outside the project', async t => {
  const root = await project(t),
    outside = await project(t);
  await symlink(outside, join(root, '.claude'), 'junction');
  await assert.rejects(
    installHooks({ root, harness: 'claude', options: { trustChecks: true }, cli: '/v/chalko.mjs' }),
    /symbolic link or junction/,
  );
  assert.deepEqual(await readdir(outside), []);
  await symlink(outside, join(root, '.chalko'), 'junction');
  await assert.rejects(
    installHooks({ root, harness: 'codex', cli: '/v/chalko.mjs' }),
    /symbolic link or junction|installed-permissions/,
  );
  assert.deepEqual(await readdir(outside), []);
});
test('a malformed ownership record stops install and uninstall instead of silently losing rule ownership', async t => {
  for (const bad of ['{not json', '[]', '{"claude":"Bash(x)"}', '{"claude":[1]}']) {
    const root = await project(t);
    await mkdir(join(root, '.chalko'));
    await writeFile(join(root, PERMISSION_RECORD), bad);
    await mkdir(join(root, '.claude'));
    await writeFile(
      join(root, '.claude/settings.local.json'),
      '{"permissions":{"allow":["Bash(node checks/ui.mjs)"]}}',
    );
    for (const uninstall of [false, true])
      await assert.rejects(
        installHooks({ root, harness: 'claude', uninstall, cli: '/v/chalko.mjs' }),
        /installed-permissions\.json/,
      );
    assert.equal(
      await readFile(join(root, '.claude/settings.local.json'), 'utf8'),
      '{"permissions":{"allow":["Bash(node checks/ui.mjs)"]}}',
    );
  }
});
test('trusted installs pre-approve the built-in rendered UI check so the agent can verify a UI fix itself', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-ui-hooks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>x</title><main><h1>x</h1></main>');
  const { browserUnavailable } = await import('../scripts/chalko/ui-check.mjs');
  if (browserUnavailable()) {
    t.skip('no browser');
    return;
  }
  const { fileURLToPath } = await import('node:url');
  const ui = [
    'node',
    fileURLToPath(new URL('../scripts/chalko/ui-check.mjs', import.meta.url)).replaceAll('\\', '/'),
    '--root',
    '.',
  ].join(' ');
  const claude = await installHooks({
    root,
    harness: 'claude',
    options: { trustChecks: true },
    dryRun: true,
    cli: '/v/chalko.mjs',
  });
  assert.ok(claude.changes[0].allow.includes('Bash(' + ui + ')'), JSON.stringify(claude.changes[0].allow));
  // A project path with non-ASCII letters (for example `Sağlık App`) is pre-approved too: the command names the root as ".".
  const turkish = await mkdtemp(join(tmpdir(), 'chalko-sağlık-'));
  t.after(() => rm(turkish, { recursive: true, force: true }));
  await writeFile(join(turkish, 'index.html'), '<!doctype html><title>x</title><main><h1>x</h1></main>');
  const local = await installHooks({
    root: turkish,
    harness: 'claude',
    options: { trustChecks: true },
    dryRun: true,
    cli: '/v/chalko.mjs',
  });
  assert.ok(local.changes[0].allow.includes('Bash(' + ui + ')'), JSON.stringify(local.changes[0].allow));
  assert.ok(
    !local.readiness.warnings.some(w => /cannot be pre-approved/.test(w)),
    JSON.stringify(local.readiness.warnings),
  );
  const ag = await installHooks({
    root,
    harness: 'antigravity',
    options: { trustChecks: true },
    dryRun: true,
    cli: '/v/chalko.mjs',
  });
  assert.ok(decodeArgs(ag.changes[0].permit).includes(ui), ag.changes[0].permit);
  const untrusted = await installHooks({ root, harness: 'claude', options: {}, dryRun: true, cli: '/v/chalko.mjs' });
  assert.ok(
    !(untrusted.changes[0].allow ?? []).some(r => r.includes('ui-check.mjs')),
    'never pre-approved without --trust-checks',
  );
});
test('install reports what the gate can and cannot check before any hook runs', async t => {
  const mk = async () => {
    const r = await mkdtemp(join(tmpdir(), 'chalko-ready-'));
    t.after(() => rm(r, { recursive: true, force: true }));
    return r;
  };
  const bare = await mk();
  await writeFile(
    join(bare, 'package.json'),
    JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node -e 0' } }),
  );
  await writeFile(join(bare, 'app.jsx'), 'export const a=1;\n');
  const r1 = await projectReadiness(bare, { options: {} });
  assert.equal(r1.git, false);
  assert.equal(r1.ui.kind, 'none');
  for (const re of [/--trust-checks/, /Frontend stack detected but no rendered UI target/, /No Git repository/])
    assert.ok(
      r1.warnings.some(w => re.test(w)),
      re + ' in ' + r1.warnings.join(' | '),
    );
  const dry = await installHooks({ root: bare, harness: 'claude', dryRun: true, cli: '/v/chalko.mjs' });
  assert.deepEqual(dry.readiness.warnings, r1.warnings, 'dry run reports too');
  await assert.rejects(access(join(bare, '.claude')), { code: 'ENOENT' });
  const ok = await mk();
  await writeFile(join(ok, 'package.json'), JSON.stringify({ scripts: { test: 'node -e 0' } }));
  await writeFile(join(ok, 'index.html'), '<!doctype html><title>x</title><main><h1>x</h1></main>');
  const { execFile } = await import('node:child_process'),
    git = (...a) =>
      new Promise((y, n) =>
        execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', ok, ...a], e => (e ? n(e) : y())),
      );
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'init');
  const r2 = await projectReadiness(ok, { options: { trustChecks: true }, lines: [] });
  assert.equal(r2.git, true);
  assert.equal(r2.ui.kind, 'static');
  assert.ok(
    !r2.warnings.some(w => /Frontend stack|No Git|--trust-checks without|No required checks/.test(w)),
    r2.warnings.join(' | '),
  );
  const removed = await installHooks({ root: ok, harness: 'claude', uninstall: true, cli: '/v/chalko.mjs' });
  assert.equal(removed.readiness, null);
});
test('readiness names test scripts that no required check runs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-test-scripts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:accounts': 'node --test server',
        'test:watch': 'vitest',
        'test:all': 'npm test',
        'test:coverage': 'vitest --coverage',
        lint: 'eslint .',
      },
    }),
  );
  assert.deepEqual(await unrunTestScripts(root, [{ command: ['npm', '--ignore-scripts', 'run', 'test'] }]), [
    'test:accounts',
    'test:all',
  ]);
  assert.deepEqual(
    await unrunTestScripts(root, [
      { command: ['npm', '--ignore-scripts', 'run', 'test'] },
      { command: ['npm', '--ignore-scripts', 'run', 'test:accounts'] },
      { command: ['npm', '--ignore-scripts', 'run', 'test:all'] },
    ]),
    [],
  );
  const r = await projectReadiness(root, { options: { trustChecks: true } });
  assert.ok(
    r.warnings.some(
      w =>
        /Test scripts the gate does not run: test:accounts, test:all/.test(w) &&
        /"command":\["npm","--ignore-scripts","run","test:accounts"\]/.test(w),
    ),
    JSON.stringify(r.warnings),
  );
  await writeFile(join(root, 'package.json'), 'not json');
  assert.deepEqual(await unrunTestScripts(root, []), []);
});

test('doctor reports a hook installed under the former VYRUN name with the command that replaces it', async t => {
  const root = await project(t);
  const slashRoot = root.replaceAll(String.fromCharCode(92), '/');
  const legacy = 'node /old/scripts/vyrun.mjs gate --harness claude --root ' + JSON.stringify(slashRoot);
  const health = await inspectInstalledHook(root, 'claude', {
    contentOverride: JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: legacy }] }] } }),
    deps: { pathExists: async () => false },
  });
  assert.equal(health.installed, true);
  assert.equal(health.parsed.legacy, true);
  assert.ok(health.issues.some(issue => /former name VYRUN/.test(issue) && /install-hooks/.test(issue)));
  const antigravity = await inspectInstalledHook(root, 'antigravity', {
    contentOverride: JSON.stringify({
      'vyrun-gate': {
        Stop: [
          {
            type: 'command',
            command: 'node /old/scripts/vyrun.mjs gate --harness antigravity --root ' + JSON.stringify(slashRoot),
          },
        ],
      },
    }),
    deps: { pathExists: async () => false },
  });
  assert.equal(antigravity.installed, true);
  assert.ok(antigravity.issues.some(issue => /former name VYRUN/.test(issue)));
});

test('install-hooks warns that an incomplete CLI task keeps the gate from checking stops', async t => {
  const root = await project(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  assert.equal(await gateTakeoverNote(root), null);
  await createTask(root, 'audit', { checksOnly: true });
  assert.match(await gateTakeoverNote(root), /Stop hook will not check this project.*archive/);
  const dry = await installHooks({ root, harness: 'claude', dryRun: true, options: {} });
  assert.match(dry.followUps[0], /archive/);
  const removing = await installHooks({ root, harness: 'claude', dryRun: true, uninstall: true });
  assert.ok(!removing.followUps.some(note => /archive/.test(note)));
});
