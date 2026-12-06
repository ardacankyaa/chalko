import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCommand } from '../scripts/chalko/process.mjs';
test('the actual package test command includes nested authored tests and excludes archived runtime tests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-test-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ private: true, type: 'module', scripts: { test: original.scripts.test } }),
  );
  // The command preloads the owner-data isolation module; the copy keeps the command runnable unchanged.
  await mkdir(join(root, 'test/support'), { recursive: true });
  await writeFile(
    join(root, 'test/support/isolate-owner-data.mjs'),
    await readFile(new URL('./support/isolate-owner-data.mjs', import.meta.url)),
  );
  for (const [file, name, fail] of [
    ['test/root.test.mjs', 'AUTHORED_ROOT', false],
    ['test/nested/deep.test.mjs', 'AUTHORED_NESTED', false],
    ['artifacts/retained-runtime/test/archive.test.mjs', 'ARCHIVE_MUST_NOT_RUN', true],
  ]) {
    await mkdir(join(root, file, '..'), { recursive: true });
    await writeFile(
      join(root, file),
      "import test from 'node:test';import assert from 'node:assert/strict';test('" +
        name +
        "',()=>{assert.equal(" +
        fail +
        ',false);});',
    );
  }
  const result = await runCommand({
    command: [
      process.execPath,
      '--input-type=module',
      '-e',
      "import {execFileSync} from 'node:child_process';delete process.env.NODE_TEST_CONTEXT;try{execFileSync(process.execPath,['--run','test'],{stdio:'inherit',windowsHide:true});}catch(e){process.exitCode=e.status??1;}",
    ],
    cwd: root,
    timeoutMs: 10000,
    maxOutputBytes: 16000,
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.output, /AUTHORED_ROOT/);
  assert.match(result.output, /AUTHORED_NESTED/);
  assert.doesNotMatch(result.output, /ARCHIVE_MUST_NOT_RUN/);
});
