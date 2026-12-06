import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { readScopeContext } from '../scripts/chalko/context.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const value=1;\n');
  await writeFile(join(root, 'other.js'), 'export const other=2;\n');
  return { root, manifest: await inspectRepository(root) };
}
test('inline context supplies exact assigned source with matching hashes and explicit omitted paths', async t => {
  const { root, manifest } = await fixture(t),
    job = { files: ['app.js'] };
  const result = await readScopeContext({ root, manifest }, job);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].content, 'export const value=1;\n');
  assert.equal(result.files[0].hash, manifest.fileHashes['app.js']);
  assert.deepEqual(result.omitted, []);
  assert.deepEqual((await readScopeContext({ root, manifest }, job, { maxBytes: 1 })).omitted, ['app.js']);
});
test('inline context cannot disclose unassigned secret or changed source as trusted snapshot', async t => {
  const { root, manifest } = await fixture(t);
  await writeFile(join(root, '.env'), 'TOKEN=private');
  await assert.rejects(() => readScopeContext({ root, manifest }, { files: ['.env'] }), /scope/);
  await writeFile(join(root, 'app.js'), 'export const value=2;');
  await assert.rejects(() => readScopeContext({ root, manifest }, { files: ['app.js'] }), /changed/);
});
test('context rejects symlink replacements and escaping inventory paths', async t => {
  const { root, manifest } = await fixture(t);
  await assert.rejects(() => readScopeContext({ root, manifest }, { files: ['../outside.js'] }), /scope/);
  await rm(join(root, 'app.js'));
  try {
    await symlink(join(root, 'other.js'), join(root, 'app.js'));
  } catch (e) {
    if (['EPERM', 'EACCES'].includes(e.code)) return;
    throw e;
  }
  await assert.rejects(() => readScopeContext({ root, manifest }, { files: ['app.js'] }), /link/);
});
test('agent credentials, local agent settings and nested agent worktrees stay out of the review inventory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-private-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const value=1;\n');
  for (const [dir, file] of [
    ['.claude', 'settings.local.json'],
    ['.claude', 'settings.json'],
    ['.codex', 'config.toml'],
    ['.codex', 'auth.json'],
    ['.gemini', 'oauth_creds.json'],
    ['.claude/worktrees/copy', 'app.js'],
    ['.codex/sessions/s1', 'log.js'],
  ]) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, file), '{"secret":"x"}\n');
  }
  await mkdir(join(root, '.claude/skills/review'), { recursive: true });
  await writeFile(join(root, '.claude/skills/review/SKILL.md'), '# Skill\n');
  const manifest = await inspectRepository(root);
  assert.ok(manifest.files.includes('app.js'));
  assert.ok(manifest.files.includes('.claude/skills/review/SKILL.md'));
  assert.ok(
    !manifest.files.some(f => /settings|config\.toml|auth\.json|oauth_creds|worktrees|sessions/.test(f)),
    manifest.files.join(','),
  );
});
