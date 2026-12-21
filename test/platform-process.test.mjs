import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundedOutput, checkEnvironment, executableCommand, runCommand } from '../src/platform/process.mjs';

async function folder(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-process-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

async function eventually(check, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await new Promise(done => setTimeout(done, 100));
  }
}

const portFree = port =>
  new Promise(done => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });

// A dev server the check starts: it listens on a port, makes a folder its working directory (Windows then refuses to remove
// that folder) and runs until it is stopped. It inherits the check's output, as most forgotten servers do.
// On Windows Node puts the children it starts in a job that ends with their parent, which would stop the server without Chalko.
// A check written in another language has no such job, so the fixture leaves it (detached); on POSIX detached would start a new
// session instead, which is not what a forgotten server does.
const SERVER = `
import { createServer } from 'node:net';
import { writeFileSync } from 'node:fs';
const [info, locked] = process.argv.slice(2);
process.chdir(locked);
const server = createServer().listen(0, '127.0.0.1', () => {
  writeFileSync(info, JSON.stringify({ pid: process.pid, port: server.address().port }));
  console.log('server ready');
});
setInterval(() => {}, 1000);
`;
const CHECK = `
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const [server, info, locked, mode] = process.argv.slice(2);
spawn(process.execPath, [server, info, locked], { stdio: 'inherit', detached: process.platform === 'win32' });
const ready = setInterval(() => {
  if (!existsSync(info)) return;
  clearInterval(ready);
  if (mode === 'exit') process.exit(0);
  setInterval(() => {}, 1000);
}, 50);
`;

async function leftBehind(t, mode, timeoutMs) {
  const root = await folder(t);
  const locked = join(root, 'locked');
  await mkdir(locked);
  await writeFile(join(root, 'server.mjs'), SERVER);
  await writeFile(join(root, 'check.mjs'), CHECK);
  const info = join(root, 'server.json');
  const started = Date.now();
  const result = await runCommand({
    command: ['node', join(root, 'check.mjs'), join(root, 'server.mjs'), info, locked, mode],
    cwd: root,
    timeoutMs,
  });
  const { pid, port } = JSON.parse(await readFile(info, 'utf8'));
  return { result, pid, port, locked, elapsed: Date.now() - started };
}

async function assertReleased({ pid, port, locked }) {
  assert.ok(await eventually(() => !alive(pid)), 'the server process is gone');
  assert.ok(await eventually(() => portFree(port)), 'its port is free');
  await rm(locked, { recursive: true, maxRetries: 10, retryDelay: 100 });
}

test('a check that times out is stopped with the server it started', async t => {
  const run = await leftBehind(t, 'wait', 4000);
  assert.equal(run.result.status, 'failed');
  assert.match(run.result.reason, /Timed out/);
  assert.match(run.result.output, /server ready/);
  await assertReleased(run);
});

test('a check that exits and leaves a server running does not wait for the timeout, and the server is stopped', async t => {
  const run = await leftBehind(t, 'exit', 60000);
  assert.equal(run.result.status, 'passed');
  assert.equal(run.result.exitCode, 0);
  assert.ok(run.elapsed < 30000, 'returned after ' + run.elapsed + ' ms');
  await assertReleased(run);
});

test('output over the limit stops the command', async t => {
  const root = await folder(t);
  const result = await runCommand({
    command: ['node', '-e', 'setInterval(() => process.stdout.write("x".repeat(1000)), 1)'],
    cwd: root,
    maxOutputBytes: 10000,
  });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Output exceeded 10000 bytes/);
  assert.ok(result.output.length <= 10000);
});

test('a command that keeps its output ends runs past the limit and keeps the start, the end and the lines asked for', async t => {
  const root = await folder(t);
  // 1.5 MB: a first line, a summary line well inside the part left out, and a last line.
  const script =
    "const line = 'x'.repeat(99) + '\\n';\n" +
    "process.stdout.write('first line\\n');\n" +
    'for (let i = 0; i < 15000; i++) process.stdout.write(i === 8000 ? "# pass 7\\n" : line);\n' +
    "process.stdout.write('last line\\n');\n";
  await writeFile(join(root, 'loud.mjs'), script);
  const result = await runCommand({
    command: ['node', 'loud.mjs'],
    cwd: root,
    keepOutputEnds: true,
    keepLines: /^# pass \d/,
  });
  assert.equal(result.status, 'passed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.reason, null);
  assert.ok(result.output.startsWith('first line\n'));
  assert.ok(result.output.endsWith('last line\n'));
  assert.match(result.output, /\[Chalko left out \d+ bytes of output here\]\n# pass 7\n/);
  assert.ok(
    Buffer.byteLength(result.output) < 1024 * 1024 + 1000,
    'kept ' + Buffer.byteLength(result.output) + ' bytes',
  );
});

test('kept output ends hold their halves, and a short output is kept whole', () => {
  const short = boundedOutput(100);
  short.push(Buffer.from('a\nb\n'));
  assert.equal(short.text(), 'a\nb\n');
  const long = boundedOutput(10, /^keep/);
  for (const piece of ['01234', '56789', '\nskip\nkeep me\nlo', 'st\nABCDE']) long.push(Buffer.from(piece));
  assert.equal(long.omitted, 24);
  assert.equal(long.text(), '01234\n[Chalko left out 24 bytes of output here]\nkeep me\nABCDE');
});

test('kept output ends never cut a character, whether or not output is left out', () => {
  // ℹ is three bytes; the head's five end after the first of them.
  const whole = boundedOutput(10);
  for (const piece of ['abcdℹ', 'z']) whole.push(Buffer.from(piece));
  assert.equal(whole.text(), 'abcdℹz');
  // With output left out, the head ends before the ℹ it would cut and the tail starts after the one it would.
  const ends = boundedOutput(10);
  for (const piece of ['abcdℹ', 'x'.repeat(20), 'ℹend']) ends.push(Buffer.from(piece));
  assert.equal(ends.text(), 'abcd\n[Chalko left out 26 bytes of output here]\nend');
});

test('a line to keep is kept whole when a kept end, or a chunk inside one of its characters, cuts it', () => {
  // The head's six bytes end inside the first line to keep, a chunk inside the ℹ of the second, the tail's six inside the third.
  const bytes = Buffer.from('a\nkeep 1\n' + 'x'.repeat(10) + '\nkeep ℹ 2\n' + 'y'.repeat(10) + '\nkeep 3\nzz');
  const cut = bytes.indexOf('ℹ') + 1;
  const output = boundedOutput(12, /^keep/);
  output.push(bytes.subarray(0, cut));
  output.push(bytes.subarray(cut));
  assert.equal(output.text(), 'a\n\n[Chalko left out 43 bytes of output here]\nkeep 1\nkeep ℹ 2\nkeep 3\nzz');
});

test('a command passes input, reports its exit code, and a missing program is blocked', async t => {
  const root = await folder(t);
  const echo = await runCommand({
    command: ['node', '-e', 'process.stdin.pipe(process.stdout)'],
    cwd: root,
    input: 'héllo',
  });
  assert.deepEqual([echo.status, echo.exitCode, echo.output], ['passed', 0, 'héllo']);
  const failing = await runCommand({ command: ['node', '-e', 'process.exit(3)'], cwd: root });
  assert.deepEqual([failing.status, failing.exitCode], ['failed', 3]);
  const missing = await runCommand({ command: ['chalko-no-such-program'], cwd: root });
  assert.equal(missing.status, 'blocked');
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    (await runCommand({ command: ['node', '-e', ''], cwd: root, signal: aborted.signal })).status,
    'blocked',
  );
});

test('a parsed output can keep standard error apart, and a larger input can be allowed', async t => {
  const root = await folder(t);
  const script =
    'process.stdin.on("data", () => {}).on("end", () => { for (let i = 0; i < 200; i++) { process.stdout.write("{\\"n\\":" + i + "}\\n"); process.stderr.write("noise ".repeat(50)); } })';
  const big = 'x'.repeat(100 * 1024);
  const merged = await runCommand({ command: ['node', '-e', script], cwd: root, input: big });
  assert.equal(merged.status, 'blocked');
  assert.match(merged.reason, /at most 64 KiB/);
  const apart = await runCommand({
    command: ['node', '-e', script],
    cwd: root,
    input: big,
    maxInputBytes: 200 * 1024,
    separateErrors: true,
  });
  assert.equal(apart.status, 'passed', apart.reason);
  assert.deepEqual(
    apart.output
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).n),
    [...Array(200).keys()],
  );
  assert.match(apart.errors, /^noise /);
});

test('checks get host paths and locale, not credentials or Node preload options', () => {
  const env = checkEnvironment(
    {
      PATH: ['relative/bin', join(tmpdir(), 'bin')].join(process.platform === 'win32' ? ';' : ':'),
      HOME: '/home/me',
      LANG: 'en_US.UTF-8',
      ANTHROPIC_API_KEY: 'secret',
      OPENAI_API_KEY: 'secret',
      GITHUB_TOKEN: 'secret',
      NODE_OPTIONS: '--require ./steal.js',
      CHALKO_GATE_ACTIVE: '1',
    },
    process.platform,
  );
  assert.deepEqual(Object.keys(env).sort(), ['CHALKO_GATE_ACTIVE', 'HOME', 'LANG', 'PATH']);
  assert.equal(env.PATH, join(tmpdir(), 'bin'));
  assert.deepEqual(executableCommand(['node', 'x.js']), [process.execPath, 'x.js']);
  assert.throws(() => executableCommand([]), /nonempty/);
});
