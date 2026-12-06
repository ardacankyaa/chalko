import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chalkoCommand, quoteHintArg } from '../scripts/chalko/command-hint.mjs';
import { createTask, saveTask } from '../scripts/chalko/harness.mjs';
import { buildIntegration, buildSetupGuide } from '../src/integration.mjs';
const cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url)),
  exec = promisify(execFile);
const { CHALKO_COMMAND: _, ...cleanEnv } = process.env;
async function invoke(args, env = cleanEnv) {
  try {
    return {
      code: 0,
      ...(await exec(process.execPath, [cli, ...args], { env, timeout: 20000, maxBuffer: 300000, windowsHide: true })),
    };
  } catch (e) {
    return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko command hint '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'hint-fixture', scripts: { test: 'node -e "0"' } }),
  );
  return root;
}

test('hint prefix: global bins print chalko; source checkouts, npx cache runs and project-local bins print the script by absolute, quoted path', () => {
  const dev = '/home/me/My Tools/CHALKO/scripts/chalko.mjs',
    env = {};
  assert.equal(
    chalkoCommand({ env, argv1: dev, cli: dev, platform: 'linux' }),
    "node '/home/me/My Tools/CHALKO/scripts/chalko.mjs'",
  );
  assert.equal(
    chalkoCommand({
      env,
      argv1: '/opt/CHALKO/scripts/chalko.mjs',
      cli: '/opt/CHALKO/scripts/chalko.mjs',
      platform: 'linux',
    }),
    'node /opt/CHALKO/scripts/chalko.mjs',
  );
  assert.equal(
    chalkoCommand({
      env,
      argv1: 'C:\\CHALKO\\scripts\\chalko.mjs',
      cli: 'C:\\CHALKO\\scripts\\chalko.mjs',
      platform: 'win32',
    }),
    'node "C:\\CHALKO\\scripts\\chalko.mjs"',
    'Windows paths are always quoted',
  );
  // A test runner or other tool under node_modules importing the CLI is not the chalko bin.
  assert.equal(
    chalkoCommand({ env, argv1: '/p/node_modules/.bin/some-runner', cli: dev, platform: 'linux' }),
    "node '" + dev + "'",
  );
  for (const argv1 of [
    '/usr/local/bin/chalko',
    'C:\\Users\\a\\AppData\\Roaming\\npm\\chalko.cmd',
    'C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\chalko\\scripts\\chalko.mjs',
  ])
    assert.equal(chalkoCommand({ env, argv1, cli: dev, platform: 'linux' }), 'chalko', argv1);
  assert.equal(
    chalkoCommand({
      env,
      argv1: '/x/test.mjs',
      cli: '/usr/lib/node_modules/chalko/scripts/chalko.mjs',
      platform: 'linux',
    }),
    'chalko',
    'installed package location',
  );
  // Bare chalko is on PATH only when installed globally or linked. npx cache runs and project-local bins get the absolute script, never
  // `npx chalko`: the package is unpublished, so npx could fetch and execute an unrelated registry package of that name.
  const npxCli = '/home/me/.npm/_npx/1a2b3c/node_modules/chalko/scripts/chalko.mjs',
    localCli = '/p/node_modules/chalko/scripts/chalko.mjs';
  for (const argv1 of ['/home/me/.npm/_npx/1a2b3c/node_modules/.bin/chalko', '/x/test.mjs'])
    assert.equal(chalkoCommand({ env, argv1, cli: npxCli, platform: 'linux' }), 'node ' + npxCli, argv1);
  assert.equal(
    chalkoCommand({
      env,
      argv1: 'C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\1a2b3c\\node_modules\\chalko\\scripts\\chalko.mjs',
      cli: 'C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\1a2b3c\\node_modules\\chalko\\scripts\\chalko.mjs',
      platform: 'win32',
    }),
    'node "C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\1a2b3c\\node_modules\\chalko\\scripts\\chalko.mjs"',
  );
  assert.equal(
    chalkoCommand({
      env,
      argv1: '/home/me/.npm/_npx/1a2b3c/node_modules/.bin/chalko',
      cli: '/home/me/.npm/_npx/My Cache/node_modules/chalko/scripts/chalko.mjs',
      platform: 'linux',
    }),
    "node '/home/me/.npm/_npx/My Cache/node_modules/chalko/scripts/chalko.mjs'",
  );
  for (const argv1 of ['/p/node_modules/.bin/chalko', 'C:\\p\\node_modules\\.bin\\chalko.cmd'])
    assert.equal(chalkoCommand({ env, argv1, cli: localCli, platform: 'linux' }), 'node ' + localCli, argv1);
  for (const argv1 of [
    dev,
    '/usr/local/bin/chalko',
    '/p/node_modules/.bin/chalko',
    '/home/me/.npm/_npx/1a2b3c/node_modules/.bin/chalko',
    'C:\\p\\node_modules\\.bin\\chalko.cmd',
    '/x/test.mjs',
  ])
    for (const cli of [dev, npxCli, localCli, '/usr/lib/node_modules/chalko/scripts/chalko.mjs'])
      for (const platform of ['linux', 'win32'])
        assert.ok(
          !/\bnpx\b/.test(chalkoCommand({ env, argv1, cli, platform })),
          'no generated hint uses npx: ' + argv1 + ' ' + cli,
        );
  assert.equal(
    chalkoCommand({ env: { CHALKO_COMMAND: ' /opt/bin/chalko ' }, argv1: dev, cli: dev, platform: 'linux' }),
    '/opt/bin/chalko',
    'explicit override',
  );
  assert.equal(
    chalkoCommand({ env: { CHALKO_COMMAND: 'chalko\nrm -rf /' }, argv1: dev, cli: dev, platform: 'linux' }),
    "node '" + dev + "'",
    'multi-line override is ignored',
  );
  const posix = { platform: 'linux' },
    win = { platform: 'win32' };
  assert.equal(quoteHintArg('/srv/app', posix), '/srv/app');
  assert.equal(quoteHintArg('/srv/my app', posix), "'/srv/my app'");
  assert.equal(quoteHintArg('/srv/a&b', posix), "'/srv/a&b'");
  assert.equal(
    quoteHintArg('/srv/$(id) `x` $HOME', posix),
    "'/srv/$(id) `x` $HOME'",
    'POSIX single quotes block command substitution and expansion',
  );
  assert.equal(quoteHintArg("/srv/Bob's app", posix), "'/srv/Bob'\"'\"'s app'");
  assert.equal(quoteHintArg('C:\\app', win), '"C:\\app"');
  assert.equal(quoteHintArg('C:\\', win), '"C:\\\\"', 'a trailing backslash must not escape the closing quote');
  assert.equal(quoteHintArg('C:\\My App\\', win), '"C:\\My App\\\\"');
});
test('CLI hints are runnable from the target project, not only from the CHALKO checkout', async t => {
  const root = await fixture(t),
    expected = chalkoCommand({ env: {}, argv1: cli, cli }),
    q = quoteHintArg(root);
  assert.notEqual(expected, 'chalko');
  assert.ok(expected.startsWith('node '));
  const missing = await invoke(['status', root]);
  assert.equal(missing.code, 1);
  assert.ok(missing.stderr.includes(expected + ' preflight ' + q), missing.stderr);
  assert.ok(missing.stderr.includes(expected + ' audit ' + q + ' --checks-only --trust-checks'));
  assert.ok(!missing.stderr.includes('node scripts/chalko.mjs'));
  const doctor = await invoke(['doctor', root, '--agent', 'cursor']);
  assert.ok(doctor.stderr.includes(expected + ' preflight <folder>'), doctor.stderr);
  const preview = await invoke(['preflight', root, '--agent', 'claude']);
  assert.equal(preview.code, 0, preview.stderr);
  assert.ok(
    preview.stdout.includes('- Checks only: ' + expected + ' audit ' + q + ' --checks-only --trust-checks'),
    preview.stdout,
  );
  assert.ok(!preview.stdout.includes('node scripts/chalko.mjs'));
  const s = await createTask(root, 'audit', { checksOnly: true, trustChecks: true });
  s.status = 'paused';
  await saveTask(s);
  const paused = await invoke(['status', root]);
  assert.ok(
    paused.stdout.includes('Continue with: ' + expected + ' resume ' + q + ' --checks-only --trust-checks'),
    paused.stdout,
  );
  const overridden = await invoke(['status', root], { ...cleanEnv, CHALKO_COMMAND: 'chalko' });
  assert.ok(overridden.stdout.includes('Continue with: chalko resume ' + q), overridden.stdout);
});
test('setup guide leads with the chalko command and gives the checkout script by absolute path', () => {
  const bundle = buildIntegration({
      harness: 'antigravity',
      hubRoot: 'C:/Tools/My CHALKO',
      projectRoot: 'C:/Projects/Shop App',
    }),
    guide = buildSetupGuide(bundle);
  assert.ok(guide.includes("\nchalko preflight 'C:/Projects/Shop App'\n"));
  assert.ok(guide.includes("\nnode 'C:/Tools/My CHALKO/scripts/chalko.mjs' preflight 'C:/Projects/Shop App'\n"));
  assert.ok(
    guide.includes("\nchalko install-hooks 'C:/Projects/Shop App' --harness antigravity --trust-checks --dry-run\n"),
  );
  assert.ok(!guide.includes('node scripts/chalko.mjs'));
  const unix = buildSetupGuide(
    buildIntegration({ harness: 'claude', hubRoot: "/opt/Bob's CHALKO", projectRoot: '/srv/app' }),
  );
  assert.ok(unix.includes(`\nnode '/opt/Bob'"'"'s CHALKO/scripts/chalko.mjs' preflight '/srv/app'\n`));
  assert.ok(
    buildSetupGuide({ ...bundle, hubRoot: undefined }).includes('node <CHALKO folder>/scripts/chalko.mjs preflight'),
  );
});
