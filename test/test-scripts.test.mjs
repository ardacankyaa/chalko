import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertNotBrowser,
  isBrowserCommandLine,
  isBrowserExecutable,
  leadingProgram,
} from './support/forbid-browser.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;

// Split a package.json script into tokens, honouring double quotes (the globs are quoted so the shell leaves them to node --test).
const tokens = cmd => [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);
// The files node --test would select for a pattern: node implements both with the same internal glob.
const select = pattern =>
  globSync(pattern, { cwd: root })
    .map(f => f.replaceAll('\\', '/'))
    .sort();
const base = ['node', '--import', './test/support/isolate-owner-data.mjs'];
const expected = {
  test: [...base, '--test', '--test-concurrency=4', 'test/**/*.test.mjs'],
  'test:unit': [
    ...base,
    '--import',
    './test/support/forbid-browser.mjs',
    '--test',
    '--test-concurrency=4',
    'test/*.test.mjs',
  ],
  'test:e2e': [...base, '--test', '--test-concurrency=4', 'test/e2e/**/*.test.mjs'],
};

test('test, test:unit and test:e2e use exactly the expected arguments: shared imports and concurrency, the documented globs and nothing else', () => {
  for (const [name, args] of Object.entries(expected)) assert.deepEqual(tokens(scripts[name]), args, name);
});

test('unit and e2e globs select every test file exactly once', () => {
  const everything = select('test/**/*.test.mjs'),
    unit = select('test/*.test.mjs'),
    e2e = select('test/e2e/**/*.test.mjs');
  assert.ok(e2e.length > 0 && unit.length > 0);
  assert.deepEqual(
    unit.filter(f => e2e.includes(f)),
    [],
  );
  assert.deepEqual(
    [...unit, ...e2e].sort(),
    everything,
    'test files outside test/*.test.mjs and test/e2e/ run in neither suite',
  );
});

test('forbid-browser matches the executable for direct calls and only the leading program for command lines', () => {
  for (const f of [
    'chrome',
    'chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/opt/chromium/chromium',
    'msedge.exe',
    '/x/headless_shell',
    '/x/chrome-headless-shell',
  ])
    assert.equal(isBrowserExecutable(f), true, f);
  // A path with a space is one executable: its basename decides, not a word inside it.
  for (const f of ['node', process.execPath, 'git', 'chromedriver-notes.txt', '/tmp/chrome tools/node', '', undefined])
    assert.equal(isBrowserExecutable(f), false, String(f));
  assert.equal(leadingProgram(`'/usr/bin/chromium' --version`), '/usr/bin/chromium');
  assert.equal(
    leadingProgram('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --headless'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  );
  for (const c of [
    `'/usr/bin/chromium' --version`,
    '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --headless',
    '  chrome --x',
  ])
    assert.equal(isBrowserCommandLine(c), true, c);
  for (const c of ['echo /tmp/chrome', 'node chrome.mjs', '"/tmp/chrome tools/node" x'])
    assert.equal(isBrowserCommandLine(c), false, c);
  assert.throws(() => assertNotBrowser('/x/chrome'), /move it to test\/e2e\//);
  assert.throws(() => assertNotBrowser('chrome --x', { shell: true }), /move it to test\/e2e\//);
  assert.doesNotThrow(() => assertNotBrowser(process.execPath));
});

const PRELOAD = pathToFileURL(join(root, 'test/support/forbid-browser.mjs')).href;
// Runs the probe from a temp file (not -e), so its source never has to survive command-line quoting.
const runProbe = (source, preload = true) => {
  const dir = mkdtempSync(join(tmpdir(), 'chalko-forbid-browser-probe-'));
  try {
    const file = join(dir, 'probe.mjs');
    writeFileSync(file, source);
    const r = spawnSync(process.execPath, [...(preload ? ['--import', PRELOAD] : []), file], { encoding: 'utf8' });
    assert.equal(r.status, 0, String(r.error ?? '') + r.stderr);
    return JSON.parse(r.stdout.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('with the preload, child_process throws for browser executables and runs everything else', () => {
  const out = runProbe(`
    import cp, { spawn } from 'node:child_process';
    import { promisify } from 'node:util';
    const attempts = {
      spawn: () => cp.spawn('/nonexistent/chrome', ['--headless']),
      namedSpawn: () => spawn('msedge.exe'),
      spawnSync: () => cp.spawnSync('chromium'),
      execFile: () => cp.execFile('headless_shell', () => {}),
      execFileSync: () => cp.execFileSync('chrome.exe'),
      promisified: () => promisify(cp.execFile)('chrome'),
      execQuotedSingle: () => cp.execSync("'/usr/bin/chromium' --version"),
      execQuotedDouble: () => cp.exec('"C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe" --headless', () => {}),
      shellTrue: () => cp.spawnSync('chrome', ['--headless'], { shell: true }),
      shellTrueQuoted: () => cp.spawnSync('"/opt/my tools/chrome"', { shell: true }),
      execFileShellTrue: () => cp.execFileSync('chromium', { shell: true }),
      forkExecPath: () => cp.fork('worker.mjs', { execPath: '/x/chrome' }),
      forkArgsExecPath: () => cp.fork('worker.mjs', ['a'], { execPath: '/x/chrome.exe' }),
      execEcho: () => cp.execSync('echo /tmp/chrome'),
      spaceInPath: () => cp.spawnSync('/tmp/chrome tools/node'),
      shellTrueEcho: () => cp.spawnSync('echo', ['chrome'], { shell: true }),
      forkChromeScript: () => cp.fork('./chrome', { silent: true }).kill(),
      forkNodeExecPath: () => cp.fork('./chrome', { execPath: process.execPath, silent: true }).kill(),
    };
    const out = {};
    for (const [k, fn] of Object.entries(attempts)) {
      try { await fn(); out[k] = 'allowed'; } catch (e) { out[k] = /move it to test\\/e2e\\//.test(e.message) ? 'blocked' : 'allowed'; }
    }
    out.node = cp.execFileSync(process.execPath, ['-e', 'process.stdout.write("ok")']).toString();
    console.log(JSON.stringify(out));
  `);
  const blocked = [
    'spawn',
    'namedSpawn',
    'spawnSync',
    'execFile',
    'execFileSync',
    'promisified',
    'execQuotedSingle',
    'execQuotedDouble',
    'shellTrue',
    'shellTrueQuoted',
    'execFileShellTrue',
    'forkExecPath',
    'forkArgsExecPath',
  ];
  const allowed = ['execEcho', 'spaceInPath', 'shellTrueEcho', 'forkChromeScript', 'forkNodeExecPath'];
  assert.deepEqual(out, {
    ...Object.fromEntries(blocked.map(k => [k, 'blocked'])),
    ...Object.fromEntries(allowed.map(k => [k, 'allowed'])),
    node: 'ok',
  });
});

test('the preload keeps each wrapped function name and length', () => {
  const probe = `
    import cp from 'node:child_process';
    console.log(JSON.stringify(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'].map(n => [n, cp[n].name, cp[n].length])));
  `;
  const plain = runProbe(probe, false);
  assert.equal(plain.length, 7);
  assert.deepEqual(runProbe(probe), plain);
});
