import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  decidePermit,
  parseCommandLine,
  checkCommandLines,
  toolCommand,
  formatPermit,
  parsePermitArguments,
  permitCommand,
  permitFailure,
  gitConfigSafe,
} from '../scripts/chalko/permit.mjs';
import { parseArguments } from '../scripts/chalko.mjs';
const ROOT = process.platform === 'win32' ? 'C:\\work\\shop' : '/work/shop';
const checks = ['node checks/ui.mjs', 'node --test', 'npm test'];
const allow = (command, extra = {}) => decidePermit({ command, root: ROOT, checks, gitConfigSafe: true, ...extra });
// Git override fixtures are isolated within this test process. The inherited
// environment may intentionally prohibit auto-approval in the real host.
const inheritedGitKeys =
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG(?:_COUNT|_PARAMETERS|_KEY_\d+|_VALUE_\d+)?|EXTERNAL_DIFF|PAGER)$/i;
function isolateGitConfig(t) {
  const saved = Object.entries(process.env).filter(([key]) => inheritedGitKeys.test(key));
  for (const [key] of saved) delete process.env[key];
  t.after(() => {
    for (const key of Object.keys(process.env)) if (inheritedGitKeys.test(key)) delete process.env[key];
    for (const [key, value] of saved) process.env[key] = value;
  });
}
async function repo(
  t,
  config = '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://example.test/x.git\n',
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko permit ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git/config'), config);
  return root;
}
const event = (root, CommandLine, extra = {}) =>
  Readable.from([
    JSON.stringify({
      toolCall: { name: 'run_command', args: { CommandLine, WaitMsBeforeAsync: 5000, ...extra } },
      conversationId: 'c',
      workspacePaths: [root.replaceAll('\\', '/')],
    }),
  ]);

test('approves exact trusted checks and read-only Git with plain arguments, alone or chained', () => {
  for (const c of [
    'node checks/ui.mjs',
    'node --test',
    'npm test',
    'git status',
    'git status -s',
    'git status --porcelain=v2',
    'git diff',
    'git diff --stat HEAD~1..HEAD -- src/checkout.mjs',
    'git log --oneline -5',
    'git log --pretty=format:"%h %s"',
    'git show HEAD:src/a.mjs',
    'git rev-parse --show-toplevel',
    'git ls-files -o --exclude-standard',
    'git diff -- "*.mjs"',
    'node --test && git status -s',
    'git status; git diff --stat',
    'npm test || git log -1',
  ])
    assert.equal(allow(c).allow, true, c);
  assert.match(allow('node --test && git status -s').reason, /check, git status/);
});
test('everything else gets no approval: extra arguments, other commands, metacharacters, writes and destructive Git', () => {
  for (const c of [
    'node checks/ui.mjs --watch',
    'node',
    "node -e \"require('fs').writeFileSync('x','y')\"",
    'npm install',
    'npm test -- --update',
    'node checks/other.mjs',
    'git push',
    'git push origin main',
    'git reset --hard',
    'git checkout -- .',
    'git commit -m x',
    'git clean -fd',
    'git stash',
    'git branch -D x',
    'git config core.pager x',
    'git fetch',
    'git -c core.pager=x log',
    'git -C .. status',
    'git --git-dir=/x status',
    'git --no-pager log',
    'git diff --output=x.txt',
    'git log --output=out',
    'git diff --ext-diff',
    'git diff --no-index /etc/passwd a',
    'git diff --textconv',
    'git log -O/etc/order',
    'git show -oout',
    'git log --exec=x',
    'git diff /etc/passwd',
    'git diff ../other/file',
    'git show C:/Windows/win.ini',
    'git log ~/x',
    'git log --format=~/x',
    'git diff @args',
    'git status > out.txt',
    'git status 2>&1',
    'git status | tee x',
    'git status & rm x',
    'git log $(rm -rf .)',
    'git log `id`',
    'git log $HOME',
    'git log %PATH%',
    'git diff *.mjs',
    'git log {a,b}',
    'git status # c',
    'git log \\x',
    'node --test && rm -rf .',
    'git status && curl https://x.test',
    'git status;',
    '; git status',
    'git status && ',
    '"git" status',
    'git "status"',
    '"node" --test',
    'node "--test"',
    'git status\nrm x',
    'git status\u00a0-s',
    'cd .. && git status',
    'echo hi',
    '',
  ]) {
    assert.equal(allow(c).allow, false, c);
  }
  for (const c of [
    'git diff --outp=x',
    'git log --out=x',
    'git diff --ext=x',
    'git diff --no-ind a b',
    'git ls-files --exclude-from=/etc/passwd',
    'git diff --relative=../x',
    'git log --since=~/x',
  ])
    assert.equal(allow(c).allow, false, 'abbreviated or outside-path option: ' + c);
  assert.equal(allow('git diff --no-ext-diff --exit-code').allow, true);
  assert.equal(
    allow('git status', { rootEntries: ['git.bat', 'src'] }).allow,
    false,
    'cmd.exe would run git.bat from the project',
  );
  assert.equal(allow('node --test', { rootEntries: ['NODE.CMD'] }).allow, false);
  assert.equal(allow('node --test', { rootEntries: ['node_modules', '.git'] }).allow, true);
  assert.equal(allow('git status', { gitConfigSafe: false }).allow, false, 'unsafe repository config');
  assert.equal(allow('node --test', { root: 'relative' }).allow, false);
});
test('working directory must be the project root', () => {
  assert.equal(allow('git status', { cwd: ROOT }).allow, true);
  assert.equal(allow('git status', { cwd: join(ROOT, 'src') }).allow, false);
  assert.equal(allow('node --test', { cwd: join(ROOT, '..') }).allow, false);
  if (process.platform === 'win32') assert.equal(allow('node --test', { cwd: 'c:/WORK/shop/' }).allow, true);
});
test('command-line parsing keeps quoting explicit and refuses unterminated or escaped input', () => {
  assert.deepEqual(
    parseCommandLine('git log --format="%h %s" && npm test').map(s => s.map(t => t.text)),
    [
      ['git', 'log', '--format=%h %s'],
      ['npm', 'test'],
    ],
  );
  for (const bad of [
    'git log "unterminated',
    'git log "a$b"',
    "git log 'a\\b'",
    'git log "a`b"',
    'a &&& b',
    'x'.repeat(5000),
  ])
    assert.equal(parseCommandLine(bad), null, bad);
});
test('check lines come only from required, unblocked, root-level checks with plain arguments', () => {
  const lines = checkCommandLines(
    [
      { command: ['node', 'checks/ui.mjs'] },
      { command: ['node', '--test'], cwd: ROOT },
      { required: false, command: ['node', 'x.mjs'] },
      { command: ['npm', 'run', 'x'], blockedReason: 'review' },
      { command: ['node', 'a b.mjs'] },
      { command: ['node', '$(x)'] },
      { command: ['npm', 'test'], cwd: join(ROOT, 'pkg') },
      { command: ['node', 'checks/ui.mjs'] },
    ],
    ROOT,
  );
  assert.deepEqual(lines, ['node checks/ui.mjs', 'node --test']);
});
test('harness events and outputs: auto_approve or neutral for Antigravity, allow or {} for Claude and Codex', () => {
  assert.deepEqual(
    toolCommand('antigravity', {
      toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
      workspacePaths: ['/w'],
    }),
    { command: 'git status', cwd: null, workspaces: ['/w'] },
  );
  assert.equal(toolCommand('antigravity', { toolCall: { name: 'write_to_file', args: {} } }), null);
  assert.deepEqual(
    toolCommand('claude', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      cwd: '/w',
    }),
    { command: 'npm test', cwd: '/w', workspaces: [] },
  );
  assert.equal(toolCommand('claude', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: {} }), null);
  assert.equal(
    toolCommand('codex', {
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: ['bash', '-lc', 'git status'] },
      cwd: '/w',
    }).command,
    'git status',
  );
  assert.equal(
    toolCommand('codex', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' } }),
    null,
  );
  assert.deepEqual(formatPermit('antigravity', { allow: true, reason: 'r' }), {
    decision: 'auto_approve',
    reason: 'r',
  });
  assert.deepEqual(formatPermit('antigravity'), { decision: 'allow' });
  assert.deepEqual(formatPermit('claude', { allow: true, reason: 'r' }), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'r' },
  });
  assert.deepEqual(formatPermit('claude'), {});
  assert.deepEqual(formatPermit('codex'), {});
  assert.deepEqual(formatPermit('codex', { allow: true }), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  });
  assert.throws(() => parsePermitArguments(['--harness', 'antigravity']));
  assert.throws(() => parsePermitArguments(['--harness', 'x', '--root', '/r']));
  assert.throws(() => parsePermitArguments(['--harness', 'claude', '--root', '/r', '--check', 'node $(x)']));
  assert.deepEqual(parseArguments(['permit', '--harness', 'claude']), {
    command: 'permit',
    argv: ['--harness', 'claude'],
  });
});
test('repository Git config that can run programs blocks Git approval; missing config fails closed', async t => {
  const root = await repo(t);
  isolateGitConfig(t);
  assert.equal(await gitConfigSafe(root), true);
  for (const bad of [
    '[diff] external = marker\n',
    '[core] fsMonitor = marker\n',
    '[filter "lfs"] process = marker\n',
    '[core]\n\tfsmonitor = ./x.sh\n',
    '[core]\n\tpager = ./x\n',
    '[diff "a"]\n\ttextconv = ./x\n',
    '[alias]\n\tst = !rm\n',
    '[include]\n\tpath = ../x\n',
    '[core]\n\thooksPath = h\n',
    '[core]\n\tworktree = /\n',
    '[pager]\n\tlog = ./x.sh\n',
    '[pager]\n\tdiff = sh -c x\n',
    '[ Pager ]\n\tstatus = x\n',
  ]) {
    await writeFile(join(root, '.git/config'), bad);
    assert.equal(await gitConfigSafe(root), false, bad);
  }
  await writeFile(
    join(root, '.git/config'),
    '[filter "lfs"] required = true\n[submodule "lib"] active = false\n[credential] useHttpPath = true\n',
  );
  assert.equal(await gitConfigSafe(root), true, 'inert keys are accepted in formerly blanket-denied sections');
  await rm(join(root, '.git/config'));
  assert.equal(await gitConfigSafe(root), false, 'a .git directory alone is not configuration evidence');
  const empty = await realpath(await mkdtemp(join(tmpdir(), 'chalko permit none ')));
  t.after(() => rm(empty, { recursive: true, force: true }));
  assert.equal(await gitConfigSafe(empty), false);
});
test('linked worktree checks both its own config and the shared config', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'chalko permit worktree ')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const main = join(parent, 'main'),
    worktree = join(parent, 'linked');
  const git = (...args) => execFileSync('git', args, { cwd: parent, windowsHide: true, stdio: 'pipe' });
  git('init', '-q', main);
  git(
    '-C',
    main,
    '-c',
    'user.name=CHALKO',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'seed',
    '--allow-empty',
  );
  git('-C', main, 'config', 'extensions.worktreeConfig', 'true');
  git('-C', main, 'worktree', 'add', '-q', '--detach', worktree);
  const local = git('-C', worktree, 'rev-parse', '--absolute-git-dir').toString().trim();
  isolateGitConfig(t);
  assert.equal(await gitConfigSafe(worktree), true);
  await writeFile(join(local, 'config.worktree'), '[diff] external = marker\n');
  assert.equal(await gitConfigSafe(worktree), false);
  await writeFile(join(local, 'config.worktree'), '[core] ignorecase = true\n');
  assert.equal(await gitConfigSafe(worktree), true);
  git('-C', main, 'config', 'core.fsmonitor', 'marker');
  assert.equal(await gitConfigSafe(worktree), false);
});
test('inherited Git config overrides veto read-only Git auto-approval', async t => {
  const root = await repo(t),
    args = ['--harness', 'antigravity', '--root', root];
  isolateGitConfig(t);
  assert.equal(await gitConfigSafe(root), true);
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'core.quotepath';
  process.env.GIT_CONFIG_VALUE_0 = 'false';
  assert.equal(await gitConfigSafe(root), false);
  assert.deepEqual(await permitCommand(args, { stdin: event(root, 'git status') }), { decision: 'allow' });
});
test('permit command end to end: approves, stays neutral, never fails open, and logs under .chalko', async t => {
  const root = await repo(t),
    args = ['--harness', 'antigravity', '--root', root, '--check', 'node checks/ui.mjs'];
  isolateGitConfig(t);
  assert.deepEqual(await permitCommand(args, { stdin: event(root, 'git status -s') }), {
    decision: 'auto_approve',
    reason: 'CHALKO permit: git status',
  });
  assert.deepEqual(await permitCommand(args, { stdin: event(root, 'node checks/ui.mjs') }), {
    decision: 'auto_approve',
    reason: 'CHALKO permit: check',
  });
  assert.deepEqual(await permitCommand(args, { stdin: event(root, 'node -e "1"') }), { decision: 'allow' });
  assert.deepEqual(await permitCommand(args, { stdin: event(root, 'git status', { Cwd: join(root, '..') }) }), {
    decision: 'allow',
  });
  assert.deepEqual(await permitCommand(args, { stdin: event(root, 'git status', { Cwd: join(root, 'missing') }) }), {
    decision: 'allow',
  });
  assert.deepEqual(
    await permitCommand(args, {
      stdin: Readable.from([
        JSON.stringify({
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
          workspacePaths: ['/elsewhere'],
        }),
      ]),
    }),
    { decision: 'allow' },
  );
  assert.deepEqual(
    await permitCommand(args, {
      stdin: Readable.from([
        JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }),
      ]),
    }),
    { decision: 'allow' },
    'no cwd or workspace evidence must not imply the installed root',
  );
  assert.deepEqual(await permitCommand(args, { stdin: Readable.from(['{broken']) }), { decision: 'allow' });
  assert.deepEqual(await permitCommand(args, { stdin: Readable.from(['x'.repeat(300000)]) }), { decision: 'allow' });
  assert.deepEqual(
    await permitCommand(['--harness', 'antigravity', '--root', join(root, 'missing')], {
      stdin: event(root, 'git status'),
    }),
    { decision: 'allow' },
  );
  assert.deepEqual(
    await permitCommand(args, {
      stdin: event(root, 'git status'),
      deps: {
        gitConfigSafe: async () => {
          throw Error('boom');
        },
      },
    }),
    { decision: 'allow' },
  );
  assert.deepEqual(
    await permitCommand(['--harness', 'claude', '--root', root], {
      stdin: Readable.from([
        JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'git push' },
          cwd: root,
        }),
      ]),
    }),
    {},
  );
  assert.deepEqual(await permitCommand(['--bogus'], { stdin: event(root, 'git status') }), {});
  const log = (await (await import('node:fs/promises')).readFile(join(root, '.chalko/gate.log'), 'utf8'))
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.ok(log.some(e => e.kind === 'permit' && e.decision === 'approve' && e.command === 'git status -s'));
  assert.ok(log.some(e => e.kind === 'permit' && e.decision === 'neutral' && /not allowlisted/.test(e.reason)));
  assert.ok(log.some(e => e.kind === 'permit' && e.error === 'boom'));
  assert.equal(await (await import('node:fs/promises')).readFile(join(root, '.chalko/.gitignore'), 'utf8'), '*\n');
});
test('with --deny-unlisted an Antigravity agent gets a reasoned denial instead of the default policy; other harnesses are unchanged', async t => {
  const root = await repo(t),
    args = ['--harness', 'antigravity', '--root', root, '--check', 'node checks/ui.mjs', '--deny-unlisted'];
  isolateGitConfig(t);
  assert.equal(parsePermitArguments(args).denyUnlisted, true);
  assert.equal(parsePermitArguments(args.slice(0, -1)).denyUnlisted, false);
  assert.deepEqual(await permitCommand(args, { stdin: event(root, 'git status -s') }), {
    decision: 'auto_approve',
    reason: 'CHALKO permit: git status',
  });
  const denied = await permitCommand(args, { stdin: event(root, 'Get-ChildItem -Recurse | Where-Object { $_.Name }') });
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /only read-only Git and the project checks \(node checks\/ui\.mjs\).*file tools/);
  assert.equal(
    (
      await permitCommand(args, {
        stdin: Readable.from([
          JSON.stringify({
            toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
            workspacePaths: ['/elsewhere'],
          }),
        ]),
      })
    ).decision,
    'allow',
    'another workspace keeps the default policy',
  );
  assert.deepEqual(formatPermit('claude', {}, { denyUnlisted: true }), {}, 'Claude keeps its neutral answer');
  const failed = permitFailure(args);
  assert.equal(failed.decision, 'deny');
  assert.match(failed.reason, /could not verify/);
  for (const stdin of [
    Readable.from(['{broken']),
    Readable.from(['{}']),
    Readable.from([JSON.stringify({ toolCall: { name: 'run_command' } })]),
  ])
    assert.deepEqual(await permitCommand(args, { stdin }), failed);
  assert.deepEqual(
    await permitCommand(args, {
      stdin: event(root, 'git status'),
      deps: {
        gitConfigSafe: async () => {
          throw Error('boom');
        },
      },
    }),
    failed,
  );
  const cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
  const bad = spawnSync(
    process.execPath,
    [cli, 'permit', '--harness', 'antigravity', '--deny-unlisted', '--args', 'invalid'],
    { input: '{}', encoding: 'utf8', windowsHide: true },
  );
  assert.equal(bad.status, 0, bad.stderr);
  assert.deepEqual(JSON.parse(bad.stdout), failed);
});
