import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile, readFile, rm, unlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep, delimiter } from 'node:path';
import { runCommand } from '../scripts/chalko/process.mjs';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { probeCodexLimits } from '../scripts/chalko/codex-limits.mjs';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { runAntigravitySdk } from '../scripts/chalko/antigravity-sdk.mjs';
let base, trusted, project, previousPath;
const windows = { skip: process.platform !== 'win32', timeout: 30000 };
const exists = async path => {
  try {
    await access(path);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
};
before(async () => {
  if (process.platform !== 'win32') return;
  base = await mkdtemp(join(tmpdir(), 'chalko-cli-search-'));
  trusted = join(base, 'trusted tools');
  project = join(base, 'project');
  await mkdir(trusted);
  await mkdir(project);
  const source = join(base, 'fixture.cs'),
    binary = join(base, 'fixture.exe');
  const sdkStop = JSON.stringify({ event: 'result', status: 'blocked', reason: 'antigravity_sdk_version_unsupported' });
  await writeFile(
    source,
    'using System;using System.IO;class Fixture{static int Main(string[] a){File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"invoked.txt"),"controlled CLI fixture");if(Array.IndexOf(a,"-I")>=0)Console.WriteLine(' +
      JSON.stringify(sdkStop) +
      ');else if(Array.IndexOf(a,"ls-files")>=0)return 0;else if(Array.IndexOf(a,"rev-parse")>=0)return 128;else Console.WriteLine("fixture-cli");return 0;}}',
  );
  const compiler = join(process.env.SystemRoot || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const c = await runCommand({
    command: [compiler, '/nologo', '/target:exe', '/out:' + binary, source],
    cwd: base,
    timeoutMs: 20000,
  });
  assert.equal(c.status, 'passed', c.output);
  for (const dir of [trusted, project])
    for (const name of ['codex.exe', 'claude.exe', 'git.exe', 'py.exe']) await copyFile(binary, join(dir, name));
  previousPath = process.env.PATH;
  process.env.PATH = trusted + delimiter + previousPath;
});
after(async () => {
  if (!base) return;
  process.env.PATH = previousPath;
  const r = relative(resolve(tmpdir()), resolve(base));
  assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  if (!base) return;
  for (const folder of [trusted, project])
    try {
      await unlink(join(folder, 'invoked.txt'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
});

test(
  'Windows system-command lookup uses explicit PATH instead of an implicit project executable',
  windows,
  async () => {
    const r = await runCommand({ command: ['codex', '--version'], cwd: project, timeoutMs: 10000 });
    assert.equal(r.status, 'passed');
    assert.equal(await exists(join(project, 'invoked.txt')), false, 'Selected the application-provided codex.exe');
    assert.equal(await exists(join(trusted, 'invoked.txt')), true);
  },
);
test(
  'the native provider launcher cannot select a same-named executable from the audited folder',
  windows,
  async () => {
    const r = await runAgent(
      { adapter: 'claude', root: project, prompt: 'Read-only controlled CLI lookup', timeoutMs: 10000 },
      { inspectVersion: async () => ({ status: 'passed', output: '2.1.302 (Claude Code)' }) },
    );
    assert.equal(r.status, 'blocked', 'Fixture deliberately emits no provider protocol');
    assert.equal(await exists(join(project, 'invoked.txt')), false, 'Selected the application-provided claude.exe');
    assert.equal(await exists(join(trusted, 'invoked.txt')), true);
  },
);
test('the Codex metadata probe resolves its host CLI outside implicit project lookup', windows, async () => {
  const isolationArgs = [
    '--disable',
    'plugins',
    '--disable',
    'apps',
    '--disable',
    'hooks',
    '--config',
    'web_search="disabled"',
  ];
  const r = await probeCodexLimits({ root: project, isolationArgs, timeoutMs: 5000 });
  assert.equal(r.status, 'unavailable', 'Fixture deliberately emits no metadata protocol');
  assert.equal(
    await exists(join(project, 'invoked.txt')),
    false,
    'Quota metadata executed the application-provided codex.exe',
  );
  assert.equal(await exists(join(trusted, 'invoked.txt')), true);
});

test('repository Git discovery cannot execute a project-provided git.exe', windows, async () => {
  const previous = process.cwd();
  try {
    process.chdir(project);
    await inspectRepository(project);
  } finally {
    process.chdir(previous);
  }
  assert.equal(await exists(join(project, 'invoked.txt')), false);
  assert.equal(await exists(join(trusted, 'invoked.txt')), true);
});
test('the optional SDK Python launcher uses the host program instead of project shadowing', windows, async () => {
  const r = await runAntigravitySdk(
    { root: project, prompt: 'Controlled SDK lookup', timeoutMs: 5000 },
    { discover: async () => ({ root: project, files: [] }), protect: async () => [] },
  );
  assert.equal(r.status, 'blocked', 'Fixture deliberately emits no SDK protocol');
  assert.equal(r.providerInvoked, false);
  assert.equal(await exists(join(project, 'invoked.txt')), false);
  assert.equal(await exists(join(trusted, 'invoked.txt')), true);
});
