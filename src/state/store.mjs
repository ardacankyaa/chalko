// Gate state lives outside the project. A coding agent can write anywhere in its working folder, so round counts, validator
// baselines and accepted findings kept there could be edited to get past the gate. The project's own .chalko/ holds only output.
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { atomicWrite } from '../platform/atomic-write.mjs';
import { ensureRealFolder } from '../platform/folder.mjs';

/** The project's latest open findings, written by the gate and read by `chalko status` and `chalko accept`. */
export const FINDINGS_RECORD = 'findings';
/** The last time the gate could not run at all, so an older result is not read as the latest. */
export const ERROR_RECORD = 'last-error';
/** Findings a person accepted from a terminal. */
export const ACCEPTED_RECORD = 'accepted';

// A session record can hold two snapshots of the project (the cycle's baseline and the last cycle's end). At the inventory's limit of
// 20,000 files a snapshot is about 6 MB, so this leaves room for both; the gate trims a record that still does not fit (hook.mjs).
export const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const NAME = /^[a-z0-9][a-z0-9.-]{0,120}$/;

const sha256 = text => createHash('sha256').update(text).digest('hex');

/** The folder that holds every project's state: CHALKO_STATE_DIR, or ~/.chalko. */
export function stateRoot(env = process.env) {
  const configured = env.CHALKO_STATE_DIR;
  if (configured === undefined || configured === '') return join(homedir(), '.chalko');
  if (!isAbsolute(configured)) throw Error('CHALKO_STATE_DIR must be an absolute path');
  return configured;
}

/** A stable key for a project folder. Windows paths compare case-insensitively, so they are keyed in lower case. */
export async function projectKey(root, platform = process.platform) {
  const real = await realpath(root);
  return sha256(platform === 'win32' ? real.toLowerCase() : real).slice(0, 32);
}

/** Opens the state folder of one project. Records are small JSON files written atomically; a missing record reads as null. */
export async function openProjectState(root, { env = process.env } = {}) {
  const folder = join(stateRoot(env), 'projects', await projectKey(root));
  const file = name => {
    if (!NAME.test(name)) throw Error('Invalid state record name: ' + name);
    return join(folder, name + '.json');
  };
  return {
    folder,
    async read(name) {
      let text;
      try {
        const info = await lstat(file(name));
        if (!info.isFile()) throw Error('State record is not a regular file: ' + name);
        if (info.size > MAX_RECORD_BYTES) throw Error('State record is too large: ' + name);
        text = await readFile(file(name), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      return JSON.parse(text);
    },
    async remove(name) {
      await rm(file(name), { force: true });
    },
    async write(name, data) {
      const text = JSON.stringify(data, null, 2) + '\n';
      if (Buffer.byteLength(text) > MAX_RECORD_BYTES) throw Error('State record is too large: ' + name);
      await ensureRealFolder(folder);
      await atomicWrite(file(name), text);
    },
  };
}

/** The record name for one agent session. Session IDs come from the harness, so they are hashed into a safe file name. */
export function sessionRecordName(harness, sessionId) {
  return 'session-' + harness + '-' + sha256(String(sessionId ?? 'unknown')).slice(0, 24);
}
