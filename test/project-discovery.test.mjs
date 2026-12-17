import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from '../src/project/discovery.mjs';

async function project(t, config) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-discovery-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node --test' } }));
  await writeFile(join(root, 'AGENTS.md'), '# Rules\n');
  if (config !== undefined) await writeFile(join(root, 'chalko.config.json'), JSON.stringify(config));
  return root;
}

test('configured checks join the discovered ones and replace one with the same id', async t => {
  const root = await project(t);
  const found = (await discover(root)).checks.map(check => check.id);
  assert.ok(found.includes('test'));
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'test', command: ['node', '--test', 'spec'] },
        { id: 'lint', command: ['node', 'lint.mjs'] },
      ],
    }),
  );
  const checks = (await discover(root)).checks;
  const test = checks.find(check => check.id === 'test');
  assert.deepEqual(test.command, ['node', '--test', 'spec']);
  // A person configured it, so it is required.
  assert.equal(test.required, true);
  assert.equal(test.cwd, root);
  assert.ok(checks.some(check => check.id === 'lint' && check.source === 'config'));
});

test('a configured check runs in a real folder inside the project', async t => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'chalko-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const root = await project(t, { checks: [{ id: 'web', command: ['npm', 'test'], cwd: 'web' }] });
  await assert.rejects(discover(root), /does not exist/);
  await symlink(outside, join(root, 'web'), 'junction');
  await assert.rejects(discover(root), /symbolic link or junction/);
  await rm(join(root, 'web'));
  await mkdir(join(root, 'web'));
  assert.equal((await discover(root)).checks.find(check => check.id === 'web').cwd, join(root, 'web'));
  for (const cwd of ['../x', '/abs', 'a\\b', 'a/./b', 'C:x'])
    await assert.rejects(
      discover(await project(t, { checks: [{ id: 'web', command: ['npm', 'test'], cwd }] })),
      /working directory/,
    );
});

test('malformed checks, criteria files or config are refused', async t => {
  for (const config of [
    [],
    { checks: {} },
    { checks: [{ id: 'a', command: [] }] },
    { checks: [{ id: '../a', command: ['x'] }] },
    {
      checks: [
        { id: 'a', command: ['x'] },
        { id: 'a', command: ['y'] },
      ],
    },
    { criteriaFiles: 'TASK.md' },
  ])
    await assert.rejects(discover(await project(t, config)), Error, JSON.stringify(config));
  await assert.rejects(discover(await project(t, { criteriaFiles: ['missing.md'] })), /inventoried/);
  const root = await project(t);
  await writeFile(join(root, 'chalko.config.json'), '{ not json');
  await assert.rejects(discover(root), /not valid JSON/);
});

test('an unknown key is refused by name, at the top level and in a check, so a typo never looks like a setting', async t => {
  await assert.rejects(discover(await project(t, { cheks: [] })), /Unknown key cheks in chalko\.config\.json/);
  // Chalko 1.x keys are not carried over silently.
  await assert.rejects(discover(await project(t, { criteria: [] })), /Unknown key criteria/);
  await assert.rejects(
    discover(await project(t, { checks: [{ id: 'lint', command: ['node', 'lint.mjs'], required: false }] })),
    /Unknown key required in check lint/,
  );
  const known = await discover(
    await project(t, { $schema: './node_modules/@ardacankyaa/chalko/chalko.schema.json', security: true }),
  );
  assert.equal(known.security, true);
});

test('criteria files are the instruction files plus the configured ones', async t => {
  const root = await project(t, { criteriaFiles: ['docs/spec.md'] });
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'spec.md'), '# Spec\n');
  assert.deepEqual((await discover(root)).criteriaFiles, ['AGENTS.md', 'docs/spec.md']);
});

test('a config that is a link is refused even without an install pin', async t => {
  const root = await project(t);
  const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'chalko-config-target-')));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  // A directory junction needs no privileges on Windows; lstat reports it as a link like any symlink.
  await symlink(elsewhere, join(root, 'chalko.config.json'), 'junction');
  await assert.rejects(discover(root), /is a link/);
  await rm(join(root, 'chalko.config.json'));
  await mkdir(join(root, 'chalko.config.json'));
  await assert.rejects(discover(root), /not a regular file/);
  await rm(join(root, 'chalko.config.json'), { recursive: true });
  await writeFile(join(root, 'chalko.config.json'), ' '.repeat(1024 * 1024 + 1));
  await assert.rejects(discover(root), /at most 1 MiB/);
});
