import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseArguments } from '../scripts/chalko.mjs';
import { createTask, saveTask } from '../scripts/chalko/harness.mjs';
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
test('CLI exposes tier-specific effort without losing a model when flag order changes', () => {
  const expected = {
    standard: { model: 'standard-model', effort: 'medium' },
    fast: { model: 'fast-model', effort: 'low' },
    deep: { model: 'deep-model', effort: 'high' },
  };
  for (const args of [
    [
      '--model',
      'standard-model',
      '--effort',
      'medium',
      '--fast-model',
      'fast-model',
      '--fast-effort',
      'low',
      '--deep-model',
      'deep-model',
      '--deep-effort',
      'high',
    ],
    [
      '--deep-effort',
      'high',
      '--fast-effort',
      'low',
      '--effort',
      'medium',
      '--deep-model',
      'deep-model',
      '--fast-model',
      'fast-model',
      '--model',
      'standard-model',
    ],
  ])
    assert.deepEqual(parseArguments(['fix', '.', ...args]).options.models, expected);
  for (const args of [
    ['fix', '.', '--effort', 'ultracode'],
    ['fix', '.', '--deep-effort'],
    ['status', '.', '--effort', 'high'],
    ['doctor', '.', '--fast-effort', 'low'],
  ])
    assert.throws(() => parseArguments(args));
});
test('actual quota-wait resume preserves the other half of each saved model profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-cli-model-'));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(root));
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'app.mjs'), 'export const value=1;\n');
  const models = {
    standard: { model: 'routine-model', effort: 'medium' },
    deep: { model: 'original-deep-model', effort: 'low' },
    fast: { model: 'small-model', effort: 'low' },
  };
  const state = await createTask(root, 'audit', { adapter: 'claude', models });
  state.status = 'waiting_limit';
  state.resumeAfterQuota = true;
  state.retryAt = new Date(Date.now() + 600000).toISOString();
  await saveTask(state);
  const invoke = async args => {
    try {
      return await exec(process.execPath, [cli, 'resume', root, '--json', ...args], {
        cwd: tmpdir(),
        windowsHide: true,
        timeout: 20000,
        maxBuffer: 200000,
      });
    } catch (e) {
      if (e.code === 2) return e;
      throw e;
    }
  };
  await invoke(['--deep-model', 'replacement-model']);
  let saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.deepEqual(saved.options.models.deep, { model: 'replacement-model', effort: 'low' });
  await invoke(['--deep-effort', 'medium']);
  saved = JSON.parse(await readFile(join(root, '.chalko/task.json'), 'utf8'));
  assert.deepEqual(saved.options.models.deep, { model: 'replacement-model', effort: 'medium' });
  assert.deepEqual(saved.options.models.standard, models.standard);
  assert.deepEqual(saved.options.models.fast, models.fast);
  assert.equal(saved.calls, 0);
  assert.equal(saved.retryAt, state.retryAt);
  assert.equal(saved.status, 'waiting_limit');
});
