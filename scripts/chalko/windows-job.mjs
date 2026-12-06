import { spawn, execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';

export const WINDOWS_LAUNCHER_COMPILE_TIMEOUT_MS = 45000;
const pendingBuilds = new Map();
// Fingerprints from the reviewed windows-job.cs built with Framework csc.
// Rebuild with /nologo /target:exe /optimize+ and output name launcher.exe
// when the source changes. Clear the PE timestamp and CLR module GUID first.
const launcherIdentity = {
  source: 'c753b6c8d2bde26b332a1ea57ee476e6fe535483860ed84c5b362081a0a26b14',
  image: 'eee9c234aee53bc96ec1f9a091d1262dc99d1f8eadfb526cf968f44652ebb4f4',
  size: 9728,
  timestampOffset: 0x88,
  moduleGuidOffset: 0x1ab4,
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function windowsJobLauncher() {
  if (process.platform !== 'win32') throw Error('Windows launcher requested on another platform');
  const source = await readFile(new URL('./windows-job.cs', import.meta.url));
  const sourceHash = sha256(source);
  if (sourceHash !== launcherIdentity.source) throw Error('Windows launcher source has no verified image fingerprint');
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  if (!isAbsolute(local)) throw Error('Windows launcher cache requires an absolute local profile path');
  const cache = await cacheDirectory(join(await realpath(local), 'CHALKO-job-cache-v1'));
  const directory = await cacheDirectory(join(cache, sourceHash));
  const target = join(directory, 'launcher.exe');
  await checkLauncherDirectory(directory);
  if (await validLauncher(target)) return target;

  let build = pendingBuilds.get(target);
  if (!build) {
    build = publishLauncher(directory, target, source);
    pendingBuilds.set(target, build);
  }
  try {
    await build;
  } finally {
    if (pendingBuilds.get(target) === build) pendingBuilds.delete(target);
  }
  if (!(await validLauncher(target))) throw Error('Windows launcher cache verification failed');
  await checkLauncherDirectory(directory);
  return target;
}

async function checkLauncherDirectory(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'launcher.exe') continue;
    if (entry.isDirectory() && !entry.isSymbolicLink() && /^build-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    throw Error('Windows launcher cache directory has unexpected contents');
  }
}

async function cacheDirectory(path) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw Error('Windows launcher cache path is not a plain directory');
  }
  // On packaged Windows hosts, realpath may resolve user-profile virtualization
  // to the actual directory without the logical path being a junction.
  return realpath(path);
}

function canonicalizeImage(image) {
  const { size, timestampOffset, moduleGuidOffset } = launcherIdentity;
  if (image.length !== size) throw Error('Windows launcher compiler produced an unrecognized image');
  image.fill(0, timestampOffset, timestampOffset + 4);
  image.fill(0, moduleGuidOffset, moduleGuidOffset + 16);
  if (sha256(image) !== launcherIdentity.image) throw Error('Windows launcher compiler produced an unrecognized image');
  return image;
}

async function validLauncher(path) {
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size !== launcherIdentity.size)
        return false;
      const file = await open(path, 'r');
      try {
        const info = await file.stat();
        const bytes = Buffer.alloc(launcherIdentity.size);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        const current = await lstat(path);
        // A concurrent publisher may have replaced the directory entry.
        if (current.ino !== info.ino || current.dev !== info.dev || entry.ino !== info.ino || entry.dev !== info.dev)
          continue;
        return (
          !current.isSymbolicLink() &&
          current.nlink === 1 &&
          current.size === bytes.length &&
          bytesRead === bytes.length &&
          sha256(bytes) === launcherIdentity.image
        );
      } finally {
        await file.close();
      }
    }
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
/** Read-only Job Object probe for the current launcher/container. Never alters
 * limits or attempts breakaway. */
export async function inspectWindowsJobContainment({ timeoutMs = 3500 } = {}) {
  if (process.platform !== 'win32')
    return { platform: process.platform, inspectable: false, inJob: false, killOnJobClose: false, limitFlags: null };
  const fallback = { platform: 'win32', inspectable: false, inJob: null, killOnJobClose: null, limitFlags: null };
  const limit = Math.max(100, timeoutMs);
  let timer;
  try {
    const probe = (async () => {
      const exe = await windowsJobLauncher();
      const stdout = await new Promise((done, fail) => {
        execFile(exe, ['--inspect-job'], { windowsHide: true, timeout: limit, maxBuffer: 8192 }, (error, out) =>
          error ? fail(error) : done(out),
        );
      });
      const parsed = JSON.parse(String(stdout).trim());
      const inJob = typeof parsed?.inJob === 'boolean' ? parsed.inJob : null;
      const killOnJobClose = typeof parsed?.killOnJobClose === 'boolean' ? parsed.killOnJobClose : null;
      const limitFlags = Number.isSafeInteger(parsed?.limitFlags) && parsed.limitFlags >= 0 ? parsed.limitFlags : null;
      return { platform: 'win32', inspectable: inJob !== null, inJob, killOnJobClose, limitFlags };
    })();
    const timeout = new Promise(done => {
      timer = setTimeout(() => done(fallback), limit);
      timer.unref?.();
    });
    return await Promise.race([probe, timeout]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
async function publishLauncher(directory, target, source) {
  const staging = await mkdtemp(join(directory, 'build-'));
  const input = join(staging, 'launcher.cs');
  const imagePath = join(staging, 'launcher.exe');
  try {
    await writeFile(input, source, { flag: 'wx', mode: 0o600 });
    await compile(input, imagePath);
    const image = canonicalizeImage(await readFile(imagePath));
    const file = await open(imagePath, 'w');
    try {
      await file.writeFile(image);
      await file.sync();
    } finally {
      await file.close();
    }
    if (await validLauncher(target)) return;
    try {
      await rename(imagePath, target);
    } catch (error) {
      // A peer may have published and started the launcher, preventing replacement.
      if (!(await validLauncher(target))) throw error;
    }
  } finally {
    await Promise.all([rm(input, { force: true }), rm(imagePath, { force: true })]);
    await rmdir(staging);
  }
}

async function compile(input, imagePath) {
  const compiler = join(
    process.env.SystemRoot || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  await new Promise((done, fail) => {
    const child = spawn(compiler, ['/nologo', '/target:exe', '/optimize+', '/out:' + imagePath, input], {
      windowsHide: true,
      shell: false,
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      fail(Error('Windows launcher compilation timed out'));
      try {
        child.kill();
      } catch {}
    }, WINDOWS_LAUNCHER_COMPILE_TIMEOUT_MS);
    child.once('error', () => {
      clearTimeout(timer);
      fail(Error('Windows launcher compiler unavailable'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) fail(Error('Windows launcher compilation failed'));
      else done();
    });
  });
}
