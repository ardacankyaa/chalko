import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/cli/init.mjs';
import { discover } from '../src/project/discovery.mjs';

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
