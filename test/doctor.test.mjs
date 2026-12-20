import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnose, run } from '../src/cli/doctor.mjs';
import { installHooks } from '../src/hooks/install.mjs';
import { parseGateOptions } from '../src/gate/options.mjs';

// The real CLI file, so a freshly installed hook points at a file that exists.
const CLI = fileURLToPath(new URL('../bin/chalko.mjs', import.meta.url));

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-doctor-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const put = async (root, file, data) => {
  await mkdir(join(root, file, '..'), { recursive: true });
  await writeFile(join(root, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
};
const stopHook = command => ({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } });
const offline = (extra = {}) => ({
  git: async () => '',
  discover: async root => ({ root, files: [], checks: [{ id: 'test', command: ['npm', 'test'] }] }),
  browserUnavailable: () => null,
  ...extra,
});
const env = async t => ({ ...process.env, CHALKO_STATE_DIR: join(await project(t), 'state') });
const levels = (found, name) => found.filter(item => item.name === name).map(item => [item.level, item.detail]);

test('a hook left by Chalko 1.x, or one whose CLI file is gone, is a problem with its fix', async t => {
  const root = await project(t);
  await put(
    root,
    '.claude/settings.local.json',
    stopHook('node /opt/chalko/scripts/chalko.mjs gate --harness claude --root .'),
  );
  await put(
    root,
    '.codex/hooks.json',
    stopHook('"' + process.execPath + '" /gone/bin/chalko.mjs gate --harness codex --root .'),
  );
  await put(
    root,
    '.agents/hooks.json',
    stopHook('"' + process.execPath + '" "/gone dir/bin/chalko.mjs" gate --harness antigravity'),
  );
  const found = await diagnose(root, { env: await env(t), deps: offline() });
  assert.deepEqual(levels(found, 'hooks'), [
    ['problem', 'claude: .claude/settings.local.json has a Chalko 1.x hook (gate)'],
    ['problem', 'codex: the hook runs /gone/bin/chalko.mjs, which does not exist'],
    ['problem', 'antigravity: the hook runs /gone dir/bin/chalko.mjs, which does not exist'],
  ]);
  assert.deepEqual(
    found.filter(item => item.name === 'hooks').map(item => item.fix),
    [
      'Run chalko install-hooks --harness claude to replace it.',
      'Run chalko install-hooks --harness codex to replace it.',
      'Run chalko install-hooks --harness antigravity to replace it.',
    ],
  );
  await put(root, '.claude/settings.local.json', stopHook('node /opt/chalko/bin/chalko.mjs guard --harness claude'));
  assert.deepEqual(levels(await diagnose(root, { env: await env(t), deps: offline() }), 'hooks')[0], [
    'problem',
    'claude: .claude/settings.local.json has a Chalko 1.x hook (guard)',
  ]);
});

test('a fresh install is healthy; a changed config and a missing reviewer CLI are problems, and the exit status says so', async t => {
  const root = await project(t);
  const stateEnv = await env(t);
  await put(root, 'chalko.config.json', { checks: [] });
  await installHooks({
    root,
    harnesses: ['claude'],
    options: parseGateOptions(['--harness', 'claude', '--agent', 'codex', '--visual-agent', 'claude']).options,
    cli: CLI,
    node: process.execPath,
    env: stateEnv,
  });
  const lookedUp = [];
  const deps = offline({
    resolveProgram: async name => (
      lookedUp.push(name),
      name === 'codex' ? '/usr/bin/codex' : Promise.reject(Error('missing'))
    ),
  });
  const found = await diagnose(root, { env: stateEnv, deps });
  assert.deepEqual(levels(found, 'hooks'), [['ok', 'claude: .claude/settings.local.json']]);
  assert.deepEqual(levels(found, 'config'), [['ok', 'chalko.config.json matches its pin']]);
  assert.deepEqual(lookedUp, ['codex', 'claude']);
  assert.deepEqual(levels(found, 'reviewer'), [
    ['ok', 'codex: /usr/bin/codex'],
    ['problem', 'the claude CLI the hooks review with is not on PATH'],
  ]);
  await put(root, 'chalko.config.json', { checks: [{ id: 'x', command: ['node', '-e', ''] }] });
  const printed = [];
  const code = await run([root], { print: line => printed.push(line), env: stateEnv, deps });
  assert.equal(code, 2);
  assert.match(
    printed.join('\n'),
    /PROBLEM {2}config {3}chalko\.config\.json changed after install-hooks, so the gate is Blocked\n {18}Review the change/,
  );
});

test('no hooks, no Git and no project checks are warnings; a UI check without a browser is a problem', async t => {
  const root = await project(t);
  const deps = offline({
    git: async () => Promise.reject(Error('not a repository')),
    discover: async () => ({ root, files: [], checks: [{ id: 'chalko:ui', builtIn: true, command: ['node'] }] }),
    browserUnavailable: () => 'Google Chrome is not installed',
  });
  const found = await diagnose(root, { env: await env(t), deps });
  assert.deepEqual(
    found.map(item => [item.name, item.level]),
    [
      ['node', 'ok'],
      ['git', 'warn'],
      ['hooks', 'warn'],
      ['checks', 'warn'],
      ['browser', 'problem'],
    ],
  );
  assert.equal(
    await run([root], { print: () => {}, env: await env(t), deps: { ...deps, browserUnavailable: () => null } }),
    0,
  );
});

test('a UI check that cannot render is reported by doctor, not taken for a working browser', async t => {
  const root = await project(t);
  const ui = extra => ({ id: 'chalko:ui', builtIn: true, command: ['node'], ...extra });
  const diagnosed = async check => {
    const deps = offline({
      discover: async () => ({ root, files: [], checks: [check] }),
      browserUnavailable: () => null,
    });
    return (await diagnose(root, { env: await env(t), deps })).find(
      item => item.name === 'ui' || item.name === 'browser',
    );
  };
  const configured = await diagnosed(
    ui({ blockedReason: 'Nothing to render: ui.static has no index.html', blockedBy: 'target' }),
  );
  assert.deepEqual([configured.name, configured.level], ['ui', 'problem']);
  assert.match(configured.detail, /ui\.static has no index\.html/);
  const found = await diagnosed(
    ui({ coverageGap: 'The rendered UI check did not run: package.json lists vite but it is not installed. Set ui.' }),
  );
  assert.deepEqual([found.name, found.level], ['ui', 'warn']);
  assert.match(found.detail, /^the rendered UI check cannot run: package\.json lists vite/);
  assert.deepEqual([(await diagnosed(ui({}))).name, (await diagnosed(ui({}))).level], ['browser', 'ok']);
});
