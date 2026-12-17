import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile, rm, unlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep, delimiter } from 'node:path';
import { runCommand } from '../src/platform/process.mjs';
import { inspectRepository } from '../src/project/repository.mjs';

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
  await writeFile(
    source,
    // A stand-in git that leaves a mark where it ran, so the test can tell which copy the inventory started.
    'using System;using System.IO;class Fixture{static int Main(string[] a){File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"invoked.txt"),"controlled CLI fixture");if(Array.IndexOf(a,"ls-files")>=0)return 0;if(Array.IndexOf(a,"rev-parse")>=0)return 128;return 0;}}',
  );
  const compiler = join(process.env.SystemRoot || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const c = await runCommand({
    command: [compiler, '/nologo', '/target:exe', '/out:' + binary, source],
    cwd: base,
    timeoutMs: 20000,
  });
  assert.equal(c.status, 'passed', c.output);
  for (const dir of [trusted, project]) await copyFile(binary, join(dir, 'git.exe'));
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
