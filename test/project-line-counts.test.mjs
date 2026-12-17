import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository, lineCount } from '../src/project/repository.mjs';

test('line counts follow editor numbering', () => {
  assert.equal(lineCount(Buffer.from('')), 0);
  assert.equal(lineCount(Buffer.from('a')), 1);
  assert.equal(lineCount(Buffer.from('a\n')), 1);
  assert.equal(lineCount(Buffer.from('a\nb')), 2);
  assert.equal(lineCount(Buffer.from('a\r\nb\r\n')), 2);
});

test("the repository inventory records each file's line count", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-lines-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), 'export const a=1;\nexport const b=2;\nexport const c=3;\n');
  await writeFile(join(root, 'one.mjs'), 'export const d=4;');
  const manifest = await inspectRepository(root);
  assert.deepEqual(manifest.fileLineCounts, { 'app.mjs': 3, 'one.mjs': 1 });
});
