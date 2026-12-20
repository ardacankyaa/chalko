import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initPlan, run } from '../src/cli/init.mjs';
import { help as installHelp } from '../src/cli/install-hooks.mjs';
import { help as mcpHelp } from '../src/cli/mcp.mjs';
import { discover } from '../src/project/discovery.mjs';
import { evaluate } from '../src/evaluate/evaluate.mjs';
import { parseGateOptions } from '../src/gate/options.mjs';

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-init-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}
const PACKAGE = JSON.stringify({ name: 'shop', scripts: { test: 'node --test', lint: 'eslint .' } });
const printed = async (root, argv = []) => {
  const lines = [];
  const code = await run([root, ...argv], { print: line => lines.push(line) });
  return { code, text: lines.join('\n') };
};

test('init shows what the gate would run and the install command, and writes nothing', async t => {
  const root = await project(t, {
    'package.json': PACKAGE,
    'index.html': '<h1>Shop</h1>',
    'AGENTS.md': 'Rules.\n',
    '.codex/config.toml': '',
  });
  const { code, text } = await printed(root);
  assert.equal(code, 0);
  assert.match(
    text,
    /^Project checks:\n {2}lint +npm --ignore-scripts run lint\n {2}test +npm --ignore-scripts run test$/m,
  );
  assert.match(text, /^Rendered UI check: serves \., routes \/$/m);
  assert.match(text, /^Security scan: on$/m);
  assert.match(text, /^Criteria files: AGENTS\.md$/m);
  assert.match(text, /^Next: chalko install-hooks --harness codex --trust-checks$/m);
  await assert.rejects(readFile(join(root, 'chalko.config.json')), { code: 'ENOENT' });
});

test('init --write saves the checks found, and the gate then finds the same checks from the config', async t => {
  const root = await project(t, {
    'package.json': PACKAGE,
    'web/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
  });
  const before = (await discover(root)).checks
    .filter(check => !check.builtIn)
    .map(check => [check.id, check.command.join(' ')]);
  const { text } = await printed(root, ['--write']);
  assert.match(text, /Wrote chalko\.config\.json with 3 check\(s\)\./);
  const saved = JSON.parse(await readFile(join(root, 'chalko.config.json'), 'utf8'));
  assert.ok(saved.checks.every(check => !('source' in check)));
  const after = (await discover(root)).checks.filter(check => !check.builtIn);
  assert.deepEqual(
    after.map(check => [check.id, check.command.join(' ')]),
    before,
  );
  assert.ok(after.every(check => check.source === 'config'));
  assert.equal(after.find(check => check.packageDir === 'web')?.cwd, join(root, 'web'));
});

test('init --write never replaces a config, follows no link, and needs checks to save', async t => {
  const root = await project(t, { 'package.json': PACKAGE, 'chalko.config.json': '{"ui":false}\n' });
  await assert.rejects(run([root, '--write'], { print: () => {} }), /chalko\.config\.json already exists/);
  assert.equal(await readFile(join(root, 'chalko.config.json'), 'utf8'), '{"ui":false}\n');
  const linked = await project(t, { 'package.json': PACKAGE });
  const outside = join(await project(t, {}), 'elsewhere.json');
  if (
    await symlink(outside, join(linked, 'chalko.config.json')).then(
      () => true,
      () => false,
    )
  ) {
    await assert.rejects(run([linked, '--write'], { print: () => {} }));
    await assert.rejects(readFile(outside), { code: 'ENOENT' });
  }
  const empty = await project(t, { 'README.md': 'Notes.\n' });
  await assert.rejects(run([empty, '--write'], { print: () => {} }), /no project checks were found/);
  assert.match((await printed(empty)).text, /^Next: chalko install-hooks --harness claude\|codex\|antigravity$/m);
});

test('a page with no other checks still gets --trust-checks, which is what lets the rendered UI check run', async t => {
  const root = await project(t, { 'index.html': '<h1>Shop</h1>', '.claude/settings.json': '{}' });
  const { text } = await printed(root);
  assert.match(text, /^Project checks: none found/m);
  assert.match(text, /^Rendered UI check: serves \., routes \/$/m);
  assert.match(text, /^Next: chalko install-hooks --harness claude --trust-checks$/m);

  // The command as suggested runs the UI check; without --trust-checks it would not run. This is about authorization, not about
  // this machine: whether Chrome and Playwright are installed is left out, and the check runs through a stand-in.
  const gate = parseGateOptions(['--harness', 'claude', '--allow-untested']).options;
  const ran = [];
  const execute = async ({ command }) => (ran.push(command), { status: 'passed', exitCode: 0, output: '' });
  const discoverProject = async dir => {
    const manifest = await discover(dir);
    for (const check of manifest.checks.filter(check => check.id === 'chalko:ui' && check.blockedReason)) {
      assert.match(check.blockedReason, /Chrome|Playwright/);
      delete check.blockedReason;
    }
    return manifest;
  };
  const result = trustChecks =>
    evaluate({ root, baseline: null, options: { ...gate, trustChecks } }, { execute, discoverProject });
  assert.match((await result(false)).coverage.join('\n'), /Project checks were not run/);
  assert.equal(ran.length, 0);
  assert.deepEqual(
    (await result(true)).checks.map(check => check.id),
    ['chalko:ui'],
  );
  assert.equal(ran.length, 1);
});

test('the help for --trust-checks says it also gates the rendered UI check', () => {
  for (const help of [installHelp, mcpHelp])
    assert.match(help.replace(/\s+/g, ' '), /--trust-checks .*the rendered UI check/);
  assert.doesNotMatch(mcpHelp, /only Chalko's own/);
});

test('init --write saves only a config the gate can read back, at the check limit and in folders with spaces', async t => {
  const packages = count =>
    Object.fromEntries([
      ['package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] })],
      ...Array.from({ length: count }, (_, i) => [
        'packages/' + (i === 0 ? 'my app' : 'p' + i) + '/package.json',
        JSON.stringify({ name: 'p' + i, scripts: { test: 'node --test' } }),
      ]),
    ]);
  const fits = await project(t, packages(29));
  const found = (await initPlan(fits)).checks.length;
  assert.ok(found <= 30, String(found));
  await run([fits, '--write'], { print: () => {} });
  const back = (await discover(fits)).checks.filter(check => !check.builtIn);
  assert.equal(back.length, found);
  assert.ok(back.some(check => check.packageDir === 'packages/my app'));

  const over = await project(t, packages(40));
  assert.ok((await initPlan(over)).checks.length > 30);
  await assert.rejects(run([over, '--write'], { print: () => {} }), /at most 30 checks/);
  await assert.rejects(readFile(join(over, 'chalko.config.json')), { code: 'ENOENT' });
});
