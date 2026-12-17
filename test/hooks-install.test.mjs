import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANTIGRAVITY_GROUP, HOOK_FILES, hookCommands, installHooks, isChalkoCommand } from '../src/hooks/install.mjs';
import { INSTALL_RECORD } from '../src/state/config-pin.mjs';
import { openProjectState } from '../src/state/store.mjs';
import { parseGateOptions } from '../src/gate/options.mjs';
import { runStop } from '../src/gate/hook.mjs';

const CLI = join(tmpdir(), 'chalko', 'bin', 'chalko.mjs');
const NODE = process.execPath;
const OLD_CLI = '/opt/chalko/scripts/chalko.mjs';

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-install-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const json = async (root, file) => JSON.parse(await readFile(join(root, file), 'utf8'));
const put = async (root, file, data) => {
  await mkdir(join(root, file, '..'), { recursive: true });
  await writeFile(join(root, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
};
const options = (...argv) => parseGateOptions(['--harness', 'claude', ...argv]).options;
const install = (root, extra = {}) =>
  installHooks({
    root,
    harnesses: ['claude', 'codex', 'antigravity'],
    options: options(),
    cli: CLI,
    node: NODE,
    ...extra,
  });
const chalkoCommands = groups =>
  (groups ?? []).flatMap(group => group.hooks).filter(hook => isChalkoCommand(hook.command));
const userHook = { type: 'command', command: 'echo user' };

test('install replaces 1.x gate, snapshot, guard and permit entries and leaves no duplicate', async t => {
  const root = await project(t);
  await put(root, HOOK_FILES.claude, {
    model: 'keep-me',
    hooks: {
      Stop: [
        { hooks: [{ type: 'command', command: NODE + ' ' + OLD_CLI + ' gate --harness claude --root /x' }, userHook] },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            { type: 'command', command: NODE + ' ' + OLD_CLI + ' gate --harness claude --root /x --capture-baseline' },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: 'Bash|PowerShell',
          hooks: [{ type: 'command', command: NODE + ' ' + OLD_CLI + ' guard --harness claude' }],
        },
      ],
    },
  });
  await put(root, HOOK_FILES.antigravity, {
    [ANTIGRAVITY_GROUP]: {
      PreToolUse: [
        { matcher: 'run_command', hooks: [{ type: 'command', command: 'x/chalko.mjs permit --harness antigravity' }] },
      ],
      Stop: [{ type: 'command', command: 'x/chalko.mjs gate --harness antigravity --args e30' }],
    },
    other: { Stop: [] },
  });

  for (let i = 0; i < 2; i++) {
    const result = await install(root);
    if (i === 1)
      assert.deepEqual(
        result.changes.map(change => change.action),
        ['unchanged', 'unchanged', 'unchanged'],
      );
  }
  const claude = await json(root, HOOK_FILES.claude);
  assert.equal(claude.model, 'keep-me');
  assert.deepEqual(Object.keys(claude.hooks).sort(), ['Stop', 'UserPromptSubmit']);
  assert.equal(chalkoCommands(claude.hooks.Stop).length, 1);
  assert.match(chalkoCommands(claude.hooks.Stop)[0].command, /bin\/chalko\.mjs gate --harness claude --root /);
  assert.ok(
    claude.hooks.Stop.some(group => group.hooks.includes(userHook) || group.hooks.some(h => h.command === 'echo user')),
  );
  assert.equal(chalkoCommands(claude.hooks.UserPromptSubmit).length, 1);
  assert.match(chalkoCommands(claude.hooks.UserPromptSubmit)[0].command, / --prompt-snapshot$/);

  const antigravity = await json(root, HOOK_FILES.antigravity);
  assert.deepEqual(Object.keys(antigravity).sort(), [ANTIGRAVITY_GROUP, 'other']);
  assert.deepEqual(Object.keys(antigravity[ANTIGRAVITY_GROUP]), ['Stop']);
  assert.equal(antigravity[ANTIGRAVITY_GROUP].Stop.length, 1);

  const codex = await json(root, HOOK_FILES.codex);
  const stop = chalkoCommands(codex.hooks.Stop)[0];
  assert.equal(stop.commandWindows, stop.command);
});

test('Chalko recognizes its encoded Windows Antigravity commands from 1.x and 2.0', () => {
  const script = (sub, extra = '') =>
    "& 'C:/node.exe' 'C:/a b/scripts/chalko.mjs' '" +
    sub +
    "' '--harness' 'antigravity'" +
    extra +
    " '--args' 'e30'\nexit $LASTEXITCODE";
  const encode = text =>
    'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' +
    Buffer.from(text, 'utf16le').toString('base64');
  assert.ok(isChalkoCommand(encode(script('gate'))));
  assert.ok(isChalkoCommand(encode(script('permit', " '--deny-unlisted'"))));
  assert.ok(!isChalkoCommand(encode("& 'C:/node.exe' 'C:/other.mjs'\nexit $LASTEXITCODE")));
  assert.ok(!isChalkoCommand('node my-chalko-wrapper.js gate'));
  const fresh = hookCommands({
    harness: 'antigravity',
    root: 'C:/proj',
    cli: 'C:/Program Files/chalko/bin/chalko.mjs',
    node: 'C:/node/node.exe',
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
  });
  assert.match(fresh.stop, /-EncodedCommand /);
  assert.ok(isChalkoCommand(fresh.stop));
  // The target platform's path rules decide, whatever the host is.
  const posixHook = { harness: 'claude', root: '/proj', cli: '/opt/chalko/bin/chalko.mjs', node: '/usr/bin/node' };
  assert.match(
    hookCommands({ ...posixHook, platform: 'linux' }).stop,
    /^\/usr\/bin\/node \/opt\/chalko\/bin\/chalko\.mjs gate/,
  );
  assert.throws(() => hookCommands({ ...posixHook, node: 'C:/node/node.exe', platform: 'linux' }), /absolute/);
});

test('the prompt snapshot command does not change with gate options', () => {
  const a = hookCommands({ harness: 'codex', root: '/p', options: options(), cli: CLI, node: NODE });
  const b = hookCommands({
    harness: 'codex',
    root: '/p',
    options: options('--trust-checks', '--max-rounds', '5'),
    cli: CLI,
    node: NODE,
  });
  assert.equal(a.prompt, b.prompt);
  assert.notEqual(a.stop, b.stop);
  assert.match(b.stop, /--max-rounds 5 --trust-checks$/);
  assert.doesNotMatch(a.stop, /--max-rounds/, 'defaults are left out');
});

test('a dry run writes nothing, not even the config pin', async t => {
  const root = await project(t);
  const result = await install(root, { dryRun: true });
  assert.deepEqual(await readdir(root), []);
  assert.equal(await (await openProjectState(root)).read(INSTALL_RECORD), null);
  for (const change of result.changes) {
    assert.equal(change.action, 'created');
    const commands = JSON.stringify(JSON.parse(change.content)).match(/"command":"(?:[^"\\]|\\.)*"/g);
    assert.ok(commands.map(item => JSON.parse(item.slice(10))).some(isChalkoCommand), change.file);
  }
});

test('uninstall removes only Chalko entries and keeps the pin while a harness is still installed', async t => {
  const root = await project(t);
  await put(root, HOOK_FILES.codex, { hooks: { Stop: [{ hooks: [userHook] }] } });
  await install(root);
  const state = await openProjectState(root);
  await installHooks({ root, harnesses: ['claude'], uninstall: true, cli: CLI, node: NODE });
  await assert.rejects(readFile(join(root, HOOK_FILES.claude)), { code: 'ENOENT' });
  assert.ok((await state.read(INSTALL_RECORD))?.config, 'codex and antigravity still need the pin');
  await installHooks({ root, harnesses: ['codex', 'antigravity'], uninstall: true, cli: CLI, node: NODE });
  assert.deepEqual(await json(root, HOOK_FILES.codex), { hooks: { Stop: [{ hooks: [userHook] }] } });
  await assert.rejects(readFile(join(root, HOOK_FILES.antigravity)), { code: 'ENOENT' });
  assert.equal(await state.read(INSTALL_RECORD), null);
});

test('Claude allow rules: exact rules for trusted checks, user rules kept, 1.x ownership carried over', async t => {
  const root = await project(t);
  const npmTest = 'npm --ignore-scripts run test';
  const discoverProject = async () => ({
    checks: [
      { id: 'test', command: npmTest.split(' '), cwd: root },
      { id: 'odd', command: ['sh', '-c', 'rm -rf $HOME'], cwd: root },
      { id: 'elsewhere', command: ['npm', 'test'], cwd: join(root, 'pkg') },
    ],
  });
  await put(root, HOOK_FILES.claude, { permissions: { allow: ['Bash(ls)', 'Bash(old-check)'] } });
  await put(root, '.chalko/installed-permissions.json', { schema: 1, claude: ['Bash(old-check)'] });
  const result = await installHooks({
    root,
    harnesses: ['claude', 'codex'],
    options: options('--trust-checks'),
    cli: CLI,
    node: NODE,
    discoverProject,
  });
  assert.deepEqual(result.checks, [npmTest]);
  assert.match(result.codexRules, /prefix_rule\(pattern = \["npm","--ignore-scripts","run","test"\]/);
  assert.deepEqual((await json(root, HOOK_FILES.claude)).permissions.allow, [
    'Bash(ls)',
    'Bash(' + npmTest + ')',
    'PowerShell(' + npmTest + ')',
  ]);
  await assert.rejects(readFile(join(root, '.chalko/installed-permissions.json')), { code: 'ENOENT' });
  await installHooks({ root, harnesses: ['claude'], uninstall: true, cli: CLI, node: NODE });
  assert.deepEqual(await json(root, HOOK_FILES.claude), { permissions: { allow: ['Bash(ls)'] } });
});

test('install pins chalko.config.json, and a later edit blocks the gate until the next install', async t => {
  const root = await project(t);
  await put(root, 'package.json', { name: 'p', scripts: { test: 'node --test' } });
  await install(root);
  const stopOptions = { ...options(), requireTests: false };
  const stop = () =>
    runStop({
      harness: 'claude',
      input: { hook_event_name: 'Stop', cwd: root, session_id: 's' },
      root,
      options: stopOptions,
    });
  assert.notEqual((await stop()).status, 'Blocked');
  await put(root, 'chalko.config.json', { checks: [{ id: 'mine', command: ['node', '-e', '1'] }] });
  assert.equal((await stop()).status, 'Blocked');
  await install(root);
  assert.notEqual((await stop()).status, 'Blocked');
});

test('install refuses a linked hook folder and a Codex config with inline hooks', async t => {
  const root = await project(t);
  const elsewhere = await project(t);
  await symlink(elsewhere, join(root, '.claude'), 'junction');
  await assert.rejects(install(root), /link on the hook path/);
  assert.deepEqual(await readdir(elsewhere), []);
  const other = await project(t);
  await put(other, '.codex/config.toml', '[[hooks.Stop]]\ncommand = "x"\n');
  await assert.rejects(installHooks({ root: other, harnesses: ['codex'], cli: CLI, node: NODE }), /inline|\[hooks\]/);
});
