import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectRepository, fingerprint } from '../scripts/chalko/repository.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-discovery-boundary-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  const put = async (p, s) => {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), s);
  };
  return { root, put };
}
test('authored CLI scripts in bin are inventoried without requiring Git', async t => {
  const { root, put } = await fixture(t);
  await put('bin/chalko.mjs', 'export const mode="audit";\n');
  await put('bin/tool.exe', Buffer.from([0, 1, 2]));
  const r = await inspectRepository(root);
  assert.ok(r.files.includes('bin/chalko.mjs'));
  assert.ok(!r.files.includes('bin/tool.exe'));
  await put('bin/chalko.mjs', 'export const mode="fix";\n');
  assert.notEqual(await fingerprint(root), r.revision);
});
test('tracked source under ambiguous output names participates in review and revision', async t => {
  const { root, put } = await fixture(t);
  execFileSync('git', ['init', '-q', root]);
  for (const folder of ['build', 'out', 'target', 'obj']) {
    await put(folder + '/source.mjs', 'export const value=1;\n');
    execFileSync('git', ['-C', root, 'add', '-f', folder + '/source.mjs']);
  }
  await put('build/generated.mjs', 'untracked generated output');
  await put('dist/generated.mjs', 'generated output');
  await put('node_modules/pkg/private.mjs', 'dependency');
  execFileSync('git', ['-C', root, 'add', '-f', 'node_modules/pkg/private.mjs']);
  const r = await inspectRepository(root);
  for (const folder of ['build', 'out', 'target', 'obj']) assert.ok(r.files.includes(folder + '/source.mjs'), folder);
  assert.ok(!r.files.includes('build/generated.mjs'));
  assert.ok(!r.files.includes('dist/generated.mjs'));
  assert.ok(!r.files.some(p => p.startsWith('node_modules/')));
  assert.ok(
    r.excludedDirectories.some(e => e.path === 'node_modules' && e.reason === 'dependency_private_or_generated'),
  );
  assert.ok(r.excludedDirectories.some(e => e.path === 'dist'));
  assert.match(r.digest, /Excluded directories \(not reviewed\)/);
  await put('build/source.mjs', 'export const value=2;\n');
  assert.notEqual(await fingerprint(root), r.revision);
});
test('Git discovery does not invoke a project-configured fsmonitor helper', async t => {
  const { root, put } = await fixture(t);
  execFileSync('git', ['init', '-q', root]);
  await put('main.mjs', 'export const value=1;');
  execFileSync('git', ['-C', root, 'add', 'main.mjs']);
  const marker = join(root, 'fsmonitor-ran.txt'),
    helper = join(root, 'monitor.cjs');
  await put(
    'monitor.cjs',
    "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'invoked');process.stdout.write('token\\0');",
  );
  const command =
    JSON.stringify(process.execPath.replaceAll('\\', '/')) + ' ' + JSON.stringify(helper.replaceAll('\\', '/'));
  execFileSync('git', ['-C', root, 'config', 'core.fsmonitor', command]);
  const result = await inspectRepository(root);
  assert.ok(result.files.includes('main.mjs'));
  await assert.rejects(access(marker), { code: 'ENOENT' });
  assert.equal(execFileSync('git', ['-C', root, 'config', 'core.fsmonitor'], { encoding: 'utf8' }).trim(), command);
});
