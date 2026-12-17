import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../src/project/repository.mjs';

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
