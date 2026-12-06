import { rename } from 'node:fs/promises';
const wait = ms => new Promise(done => setTimeout(done, ms));
/** Waits between attempts, 5.12 s in total. Retry EPERM while a Windows reader, indexer or antivirus scan holds the target open: the
 * total gives transient handles time to close, since a shorter budget loses task checkpoints under load, while bounding Stop-hook
 * latency (graceful-fs would retry for up to 60 s). */
export const REPLACE_RETRY_WAITS_MS = Object.freeze([
  20, 40, 80, 160, 320, 500, 500, 500, 500, 500, 500, 500, 500, 500,
]);
/** True for the Windows sharing-conflict codes a replacing rename may outlast; other codes and platforms are never retried. */
export const isTransientReplaceError = (error, platform = process.platform) =>
  platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
/** Retry only transient Windows replacement failures, without deleting the old
 * checkpoint or rerunning the operation that produced the new record. */
export async function replaceFile(
  source,
  target,
  { renameFile = rename, platform = process.platform, sleep = wait } = {},
) {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFile(source, target);
      return;
    } catch (error) {
      if (!isTransientReplaceError(error, platform) || attempt >= REPLACE_RETRY_WAITS_MS.length) throw error;
      await sleep(REPLACE_RETRY_WAITS_MS[attempt]);
    }
  }
}
