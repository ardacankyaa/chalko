import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const launcherUrl = new URL('../scripts/chalko/windows-job.mjs', import.meta.url).href;
const cleanupPath = fileURLToPath(new URL('../scripts/chalko/cleanup-windows-job-temp.ps1', import.meta.url));
const windowsOnly = { skip: process.platform !== 'win32', timeout: 30000 };

async function fixture(t) {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'chalko-cache-test-'));
  t.after(async () => {
    const path = relative(parent, root);
    assert.ok(path && !isAbsolute(path) && !path.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  const temp = join(root, 'temp');
  const local = join(root, 'local');
  await Promise.all([mkdir(temp), mkdir(local)]);
  const env = { ...process.env, TEMP: temp, TMP: temp, LOCALAPPDATA: local };
  const run = async script => {
    const { stdout } = await exec(
      process.execPath,
      ['--input-type=module', '-e', `import {windowsJobLauncher} from ${JSON.stringify(launcherUrl)}; ${script}`],
      { env, windowsHide: true, timeout: 24000 },
    );
    return JSON.parse(stdout);
  };
  return {
    root,
    temp,
    local,
    env,
    run,
    launcher: () => run('console.log(JSON.stringify(await windowsJobLauncher()));'),
  };
}

test('separate Windows hosts reuse one usable launcher without leaving legacy folders', windowsOnly, async t => {
  const { temp, local, launcher, run } = await fixture(t);
  const first = await launcher();
  const second = await run(`
    process.env.SystemRoot = process.env.LOCALAPPDATA;
    console.log(JSON.stringify(await windowsJobLauncher()));
  `);
  assert.equal(first, second);
  assert.ok(first.startsWith(local + sep));
  assert.deepEqual(await readdir(temp), []);
  const { stdout } = await exec(first, ['--inspect-job'], { windowsHide: true });
  assert.equal(typeof JSON.parse(stdout).inJob, 'boolean');
});

test('Windows rejects a damaged cached executable before reusing the path in the same host', windowsOnly, async t => {
  const { run } = await fixture(t);
  const evidence = await run(`
    import {readFile, writeFile} from 'node:fs/promises';
    const first = await windowsJobLauncher();
    const damage = Buffer.from('MZ truncated launcher');
    await writeFile(first, damage);
    const second = await windowsJobLauncher();
    console.log(JSON.stringify({first, second, repaired: !(await readFile(second)).equals(damage)}));
  `);
  assert.equal(evidence.second, evidence.first);
  assert.equal(evidence.repaired, true);
  const { stdout } = await exec(evidence.second, ['--inspect-job'], { windowsHide: true });
  assert.equal(typeof JSON.parse(stdout).inJob, 'boolean');
});

test('Windows rejects changed bytes across hosts even when recompilation is unavailable', windowsOnly, async t => {
  const { launcher, run } = await fixture(t);
  const first = await launcher();
  const changed = await readFile(first);
  changed[2] ^= 1;
  await writeFile(first, changed);
  const failed = await run(`
    process.env.SystemRoot = process.env.LOCALAPPDATA;
    let refused = false;
    try { await windowsJobLauncher(); } catch { refused = true; }
    console.log(JSON.stringify(refused));
  `);
  assert.equal(failed, true);
  assert.ok((await readFile(first)).equals(changed));
});

test('parallel first launches publish a complete shared Windows launcher', windowsOnly, async t => {
  const { temp, local, launcher } = await fixture(t);
  const targets = await Promise.all(Array.from({ length: 4 }, launcher));
  assert.equal(new Set(targets).size, 1);
  await access(targets[0]);
  const { stdout } = await exec(targets[0], ['--inspect-job'], { windowsHide: true });
  assert.equal(typeof JSON.parse(stdout).inJob, 'boolean');
  assert.deepEqual(await readdir(temp), []);
  assert.deepEqual(await readdir(dirname(targets[0])), ['launcher.exe']);
  assert.equal((await readdir(local)).length, 1);
});

test('a forcibly stopped Windows host leaves no temporary launcher directory', windowsOnly, async t => {
  const { temp, env, launcher } = await fixture(t);
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {windowsJobLauncher} from ${JSON.stringify(launcherUrl)};
     console.log(await windowsJobLauncher()); setInterval(() => {}, 1000);`,
    ],
    { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const path = await new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('\n')) resolve(stdout.trim());
    });
    closed.then(() => reject(Error('Windows host exited before preparing the launcher')), reject);
  });
  child.kill('SIGKILL');
  await closed;
  assert.deepEqual(await readdir(temp), []);
  assert.equal(await launcher(), path);
});

test('Windows rejects a cache directory junction without writing to its target', windowsOnly, async t => {
  const { root, local, launcher } = await fixture(t);
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(local, 'CHALKO-job-cache-v1'), 'junction');
  await assert.rejects(launcher, /cache path is not a plain directory/);
  assert.deepEqual(await readdir(outside), []);
});

test('Windows refuses an adjacent CLR configuration even when the executable hash matches', windowsOnly, async t => {
  const { launcher } = await fixture(t);
  const image = await launcher();
  const config = image + '.config';
  await writeFile(config, '<configuration/>');
  await assert.rejects(launcher, /cache directory has unexpected contents/);
  assert.equal(await readFile(config, 'utf8'), '<configuration/>');
});

test('legacy cleanup counts locked directories and preserves junctions and unrelated data', windowsOnly, async t => {
  const { root, temp, env, launcher } = await fixture(t);
  const launcherSource = await readFile(new URL('../scripts/chalko/windows-job.cs', import.meta.url));
  const sourcePrefix = createHash('sha256').update(launcherSource).digest('hex').slice(0, 12);
  const oldLauncher = await readFile(await launcher());
  const legacy = suffix => join(temp, 'chalko-job-' + sourcePrefix + '-' + suffix);
  const stale = legacy('Abc001');
  const locked = legacy('Abc002');
  const recent = legacy('Abc003');
  const unexpected = legacy('Abc004');
  const junction = legacy('Abc005');
  const lookalike = legacy('Abc007');
  const otherOwner = legacy('Abc008');
  const outside = join(root, 'outside');
  const unrelated = legacy('Other123');
  const otherTemp = join(outside, 'chalko-job-' + sourcePrefix + '-Abc006');
  for (const path of [stale, locked, recent, unexpected, outside, unrelated, otherTemp, lookalike]) await mkdir(path);
  for (const path of [recent, outside, unrelated, lookalike]) {
    await writeFile(join(path, 'launcher.exe'), 'keep unless stale');
  }
  for (const path of [stale, locked, otherTemp]) await writeFile(join(path, 'launcher.exe'), oldLauncher);
  for (const path of [stale, locked, otherTemp, lookalike]) await writeFile(join(path, 'launcher.cs'), launcherSource);
  await writeFile(join(unexpected, 'other.txt'), 'keep');
  await symlink(outside, junction, 'junction');
  const powershell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const command = `
    $ErrorActionPreference = 'Stop'
    $old = [DateTime]::new(2000, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
    $caller = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $sidType = [Security.Principal.SecurityIdentifier]
    $ownerSection = [Security.AccessControl.AccessControlSections]::Owner
    $backdate = @($env:FIXTURE_STALE, $env:FIXTURE_LOCKED, $env:FIXTURE_UNEXPECTED, $env:FIXTURE_OTHER_TEMP, $env:FIXTURE_LOOKALIKE)
    # Elevated runners create directories owned by Administrators. Keep one such directory and assign
    # the caller as owner of the fixtures that must reach the deletion and lock checks.
    $otherOwnerFixture = ![IO.Directory]::GetAccessControl($env:FIXTURE_STALE, $ownerSection).GetOwner($sidType).Equals($caller)
    if ($otherOwnerFixture) {
      [void][IO.Directory]::CreateDirectory($env:FIXTURE_OTHER_OWNER)
      if ([IO.Directory]::GetAccessControl($env:FIXTURE_OTHER_OWNER, $ownerSection).GetOwner($sidType).Equals($caller)) {
        throw 'The other-owner fixture must have a different owner.'
      }
      foreach ($name in @('launcher.exe', 'launcher.cs')) {
        Copy-Item -LiteralPath (Join-Path $env:FIXTURE_STALE $name) -Destination $env:FIXTURE_OTHER_OWNER
      }
      $backdate += $env:FIXTURE_OTHER_OWNER
    }
    foreach ($path in @($env:FIXTURE_STALE, $env:FIXTURE_LOCKED)) {
      $acl = [IO.Directory]::GetAccessControl($path, $ownerSection)
      if (!$acl.GetOwner($sidType).Equals($caller)) {
        $acl.SetOwner($caller)
        [IO.Directory]::SetAccessControl($path, $acl)
      }
    }
    foreach ($path in $backdate) {
      [IO.Directory]::SetCreationTimeUtc($path, $old)
      [IO.Directory]::SetLastWriteTimeUtc($path, $old)
    }
    $file = [IO.File]::Open((Join-Path $env:FIXTURE_LOCKED 'launcher.exe'), 'Open', 'Read', 'None')
    try {
      $report = & $env:FIXTURE_CLEANUP | ConvertFrom-Json
      @{ otherOwnerFixture = $otherOwnerFixture; report = $report } | ConvertTo-Json -Compress
    } finally { $file.Dispose() }
  `;
  const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: {
      ...env,
      TMP: outside,
      FIXTURE_STALE: stale,
      FIXTURE_LOCKED: locked,
      FIXTURE_UNEXPECTED: unexpected,
      FIXTURE_OTHER_TEMP: otherTemp,
      FIXTURE_LOOKALIKE: lookalike,
      FIXTURE_OTHER_OWNER: otherOwner,
      FIXTURE_CLEANUP: cleanupPath,
    },
    windowsHide: true,
    timeout: 18000,
  });
  const { otherOwnerFixture, report } = JSON.parse(stdout);
  assert.equal(typeof otherOwnerFixture, 'boolean');
  const extra = Number(otherOwnerFixture);
  assert.deepEqual(report, {
    matched: 6 + extra,
    removed: 1,
    eligible: 1,
    inUseOrRecent: 1,
    unsafe: 3 + extra,
    failed: 1,
    partial: 0,
    notRemoved: 5 + extra,
    bootTimeAvailable: true,
  });
  await assert.rejects(access(stale), { code: 'ENOENT' });
  if (otherOwnerFixture) {
    assert.deepEqual(await readFile(join(otherOwner, 'launcher.exe')), oldLauncher);
    assert.deepEqual(await readFile(join(otherOwner, 'launcher.cs')), launcherSource);
  }
  for (const path of [recent, junction, outside, unrelated, lookalike]) {
    assert.equal(await readFile(join(path, 'launcher.exe'), 'utf8'), 'keep unless stale');
  }
  for (const path of [locked, otherTemp]) {
    assert.deepEqual(await readFile(join(path, 'launcher.exe')), oldLauncher);
    assert.deepEqual(await readFile(join(path, 'launcher.cs')), launcherSource);
  }
  assert.equal(await readFile(join(unexpected, 'other.txt'), 'utf8'), 'keep');
});

test('cold Windows launcher compilation budget allows at least 45 seconds', async () => {
  const { WINDOWS_LAUNCHER_COMPILE_TIMEOUT_MS } = await import(launcherUrl);
  assert.ok(
    Number.isInteger(WINDOWS_LAUNCHER_COMPILE_TIMEOUT_MS) && WINDOWS_LAUNCHER_COMPILE_TIMEOUT_MS >= 45000,
    `Expected cold csc.exe compile timeout >= 45000ms, got ${WINDOWS_LAUNCHER_COMPILE_TIMEOUT_MS}`,
  );
});
