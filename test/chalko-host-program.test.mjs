import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute, sep, delimiter } from 'node:path';
import { resolveHostProgram } from '../scripts/chalko/host-program.mjs';
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-host-path-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  const project = join(base, 'project'),
    host = join(base, 'trusted tools');
  await mkdir(project);
  await mkdir(host);
  const name = process.platform === 'win32' ? 'fixture.exe' : 'fixture';
  for (const dir of [project, host]) await writeFile(join(dir, name), 'controlled resolution fixture', { mode: 0o700 });
  return { project, host, name };
}
test('empty and relative PATH entries cannot implicitly select project code', async t => {
  const { project, host, name } = await fixture(t);
  const found = await resolveHostProgram(name, { cwd: project, searchPath: ['.', '', host].join(delimiter) });
  assert.equal(found, await realpath(join(host, name)));
  await assert.rejects(() => resolveHostProgram(name, { cwd: project, searchPath: ['.', ''].join(delimiter) }), {
    code: 'ENOENT',
  });
});
test('an explicitly supplied relative executable remains intentional caller input', async t => {
  const { project, name } = await fixture(t);
  assert.equal(
    await resolveHostProgram('./' + name, { cwd: project, searchPath: '' }),
    await realpath(join(project, name)),
  );
});
test('directories and Windows command scripts are never mistaken for native executables', async t => {
  const { project, host } = await fixture(t);
  await mkdir(join(host, process.platform === 'win32' ? 'directory.exe' : 'directory'));
  await assert.rejects(
    () =>
      resolveHostProgram(process.platform === 'win32' ? 'directory.exe' : 'directory', {
        cwd: project,
        searchPath: host,
      }),
    { code: 'ENOENT' },
  );
  if (process.platform === 'win32') {
    await writeFile(join(host, 'script.cmd'), '@echo off');
    await assert.rejects(() => resolveHostProgram('script.cmd', { cwd: project, searchPath: host }), {
      code: 'ENOENT',
    });
  }
});
test('a provider CLI missing from PATH is found through the harness: CLAUDE_CODE_EXECPATH, then the app bundles', async t => {
  if (process.platform !== 'win32') {
    t.skip('Windows layout');
    return;
  }
  const { resolveHostProgram } = await import('../scripts/chalko/host-program.mjs');
  const local = await mkdtemp(join(tmpdir(), 'chalko-providers-'));
  t.after(() => rm(local, { recursive: true, force: true }));
  const put = async path => {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, 'binary');
    return realpath(path);
  };
  const older = await put(join(local, 'Claude-Data', 'claude_x', 'claude-code', '2.1.9', 'aaa', 'claude.exe')),
    newer = await put(join(local, 'Claude-Data', 'claude_x', 'claude-code', '2.1.317', 'bbb', 'claude.exe'));
  const exec = await put(join(local, 'exec', 'claude.exe')),
    decoy = await put(join(local, 'exec', 'evil.exe')),
    codex = await put(join(local, 'OpenAI', 'Codex', 'bin', 'f71a', 'codex.exe'));
  assert.equal(
    await resolveHostProgram('claude', { searchPath: '', env: { CLAUDE_CODE_EXECPATH: exec, LOCALAPPDATA: local } }),
    exec,
    'the running Claude Code executable comes first',
  );
  assert.equal(
    await resolveHostProgram('claude', { searchPath: '', env: { CLAUDE_CODE_EXECPATH: decoy, LOCALAPPDATA: local } }),
    newer,
    'only an executable named claude is trusted from the environment; then the newest bundle',
  );
  assert.notEqual(newer, older);
  assert.equal(await resolveHostProgram('codex', { searchPath: '', env: { LOCALAPPDATA: local } }), codex);
  await assert.rejects(
    resolveHostProgram('git', { searchPath: '', env: { CLAUDE_CODE_EXECPATH: exec, LOCALAPPDATA: local } }),
    { code: 'ENOENT' },
    'other programs never use the fallbacks',
  );
});
