import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import * as runtime from '../scripts/chalko/process.mjs';
const { runCommand, stopAllProcesses, validationEnvironment } = runtime;
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import { mkdtemp, access, rm, realpath, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep, relative, isAbsolute, delimiter } from 'node:path';

before(async () => {
  const warm = await runCommand({ command: ['node', '-e', 'process.exit(0)'], cwd: process.cwd(), timeoutMs: 15000 });
  assert.equal(warm.status, 'passed', warm.reason);
});

async function validationFixture(t) {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(join(parent, 'chalko-validation-env-'));
  t.after(async () => {
    const actual = await realpath(root),
      rel = relative(parent, actual);
    assert.ok(rel.startsWith('chalko-validation-env-') && !rel.includes(sep) && !isAbsolute(rel));
    await rm(actual, { recursive: true, force: true });
  });
  return root;
}

test('project checks receive an allowlisted environment while other subprocesses retain their credentials', async t => {
  const root = await validationFixture(t),
    synthetic = {
      CHALKO_API_KEY: 'fixture',
      CHALKO_BRIDGE_TOKEN: 'fixture',
      ANTHROPIC_API_KEY: 'fixture',
      NODE_OPTIONS: '--no-warnings',
      NODE_ENV: 'test',
      LC_ALL: 'C',
    };
  const original = Object.fromEntries(Object.keys(synthetic).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, synthetic);
  const check = [
    'node',
    '-e',
    "const p=process.env;const keys=['CHALKO_API_KEY','CHALKO_BRIDGE_TOKEN','ANTHROPIC_API_KEY','NODE_OPTIONS'];if(keys.some(k=>k in p)||p.NODE_ENV!=='test'||p.LC_ALL!=='C'||!p.PATH)process.exitCode=1;",
  ];
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ checks: [{ id: 'clean-env', command: check }] }));
  const task = await createTask(root, 'audit', { trustChecks: true, checksOnly: true });
  await runTask(task);
  assert.equal(task.evidence.find(item => item.checkId === 'clean-env')?.status, 'passed');
  const generic = await runCommand({
    command: ['node', '-e', 'if(!process.env.CHALKO_API_KEY)process.exitCode=1'],
    cwd: root,
  });
  assert.equal(generic.status, 'passed', generic.reason);
});

test('validation PATH retains absolute host entries and strips relative or empty entries', () => {
  const absolute = resolve(tmpdir(), 'chalko-toolchain');
  const pathValue = [
    '',
    '.',
    join('relative', 'bin'),
    process.platform === 'win32' ? '"' + absolute + '"' : absolute,
  ].join(delimiter);
  const env = validationEnvironment({
    [process.platform === 'win32' ? 'Path' : 'PATH']: pathValue,
    NODE_ENV: 'test',
    NODE_OPTIONS: '--no-warnings',
    CHALKO_API_KEY: 'fixture',
  });
  assert.deepEqual(env, { PATH: absolute, NODE_ENV: 'test' });
});

test(
  'Windows npm entrypoint resolution ignores project-relative PATH directories',
  { skip: process.platform !== 'win32' },
  async t => {
    const root = await validationFixture(t),
      relativeBin = join('planted', 'node_modules', 'npm', 'bin');
    await mkdir(join(root, relativeBin), { recursive: true });
    await writeFile(join(root, relativeBin, 'npm-cli.js'), 'throw Error("project npm was selected");');
    const module = new URL('../scripts/chalko/process.mjs', import.meta.url).href;
    const source =
      'import assert from "node:assert/strict";import {executableCommand} from ' +
      JSON.stringify(module) +
      ';process.execPath=' +
      JSON.stringify(join(root, 'node.exe')) +
      ';process.env.PATH=";planted;.";assert.throws(()=>executableCommand(["npm","--version"]),/entrypoint not found/);';
    const result = await runCommand({ command: ['node', '--input-type=module', '-e', source], cwd: root });
    assert.equal(result.status, 'passed', result.output || result.reason);
  },
);

test('command timeout terminates descendants instead of waiting for their inherited pipes', async () => {
  const source =
    "const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setTimeout(()=>{},1800)'],{stdio:'inherit',windowsHide:true});setInterval(()=>{},1000);";
  const started = Date.now();
  const result = await runCommand({ command: ['node', '-e', source], cwd: process.cwd(), timeoutMs: 120 });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'Command timeout');
  assert.ok(
    Date.now() - started < 1400,
    'Timed-out descendants kept the command alive beyond the bounded termination grace',
  );
});

test('output budget terminates a running command and preserves an explicit failure', async () => {
  const source = "process.stdout.write('x'.repeat(8192));setInterval(()=>{},1000);";
  const result = await runCommand({
    command: ['node', '-e', source],
    cwd: process.cwd(),
    timeoutMs: 3000,
    maxOutputBytes: 128,
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'Output budget exceeded');
  assert.ok(Buffer.byteLength(result.output) <= 128);
});

test('successful execution retains actual output, exit code and timestamps', async () => {
  const result = await runCommand({ command: ['node', '-e', "console.log('executed')"], cwd: process.cwd() });
  assert.equal(result.status, 'passed');
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /executed/);
  assert.ok(Number.isFinite(Date.parse(result.startedAt)));
  assert.ok(Date.parse(result.finishedAt) >= Date.parse(result.startedAt));
});

test('timeout stops descendant mutations after the immediate command process exits', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'chalko-process-'));
  try {
    const marker = join(folder, 'late-write.txt');
    const descendant =
      "setTimeout(()=>require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'unexpected mutation'),550);";
    const source =
      "require('node:child_process').spawn(process.execPath,['-e'," +
      JSON.stringify(descendant) +
      "],{stdio:'inherit',windowsHide:true});setInterval(()=>{},1000);";
    const result = await runCommand({ command: ['node', '-e', source], cwd: process.cwd(), timeoutMs: 150 });
    assert.equal(result.reason, 'Command timeout');
    await new Promise(done => setTimeout(done, 900));
    await assert.rejects(
      access(marker),
      { code: 'ENOENT' },
      'A descendant survived the command timeout and wrote to disk',
    );
  } finally {
    const target = resolve(folder);
    if (!target.startsWith(resolve(tmpdir()) + sep) || !target.split(sep).at(-1).startsWith('chalko-process-'))
      throw Error('Unsafe fixture cleanup');
    await rm(target, { recursive: true, force: true });
  }
});
test('CLI shutdown terminates registered active commands', async () => {
  const running = runCommand({
    command: ['node', '-e', "console.log('started');setInterval(()=>{},1000)"],
    cwd: process.cwd(),
    timeoutMs: 3000,
  });
  await new Promise(done => setTimeout(done, 150));
  await stopAllProcesses();
  const result = await running;
  assert.equal(result.status, 'failed');
  assert.notEqual(result.exitCode, 0);
  assert.ok(Date.parse(result.finishedAt) - Date.parse(result.startedAt) < 1500);
});
test('contained Windows commands preserve spaces, quotes, backslashes and Unicode argv', async () => {
  const values = ['with spaces', 'quote"inside', 'C:\\folder with spaces\\', 'Türkçe'];
  const result = await runCommand({
    command: ['node', '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...values],
    cwd: process.cwd(),
  });
  assert.equal(result.status, 'passed', result.reason);
  assert.deepEqual(JSON.parse(result.output.trim()), values);
});

test(
  'Windows command watchdog stops late mutation even while the host event loop is blocked',
  { skip: process.platform !== 'win32' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'chalko-watchdog-'));
    try {
      const ready = join(root, 'ready.txt'),
        marker = join(root, 'late.txt');
      const command = [
        'node',
        '-e',
        "require('node:fs').writeFileSync('ready.txt','yes');setTimeout(()=>require('node:fs').writeFileSync('late.txt','late'),2000);",
      ];
      const running = runCommand({ command, cwd: root, timeoutMs: 1500 });
      let observed = false;
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        try {
          await access(ready);
          observed = true;
          break;
        } catch {}
        await new Promise(r => setTimeout(r, 10));
      }
      assert.ok(observed, 'payload must actually start before testing host starvation');
      const until = Date.now() + 2500;
      while (Date.now() < until) {}
      const result = await running;
      assert.equal(result.status, 'failed');
      assert.equal(result.reason, 'Command timeout');
      await assert.rejects(access(marker), { code: 'ENOENT' });
    } finally {
      const target = resolve(root);
      if (!target.startsWith(resolve(tmpdir()) + sep) || !target.split(sep).at(-1).startsWith('chalko-watchdog-'))
        throw Error('Unsafe watchdog cleanup');
      await rm(target, { recursive: true, force: true });
    }
  },
);
