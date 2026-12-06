import { mkdtemp, writeFile, rm, realpath, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
export const MAX_VISUAL_INPUTS = 4;
/** Views one visual review may declare. Above MAX_VISUAL_INPUTS the visual phase reviews them in groups of at most that many images
 * per provider call (visual-phase.mjs visualGroups) and merges the groups into one review of every view. */
export const MAX_VISUAL_VIEWS = 16;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
/** Explicit caller-supplied bytes only. Never resolve an arbitrary image path. */
function snapshots(inputs) {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > MAX_VISUAL_INPUTS)
    throw new TypeError('Invalid visual input count');
  const seen = new Set();
  let total = 0;
  return inputs.map(input => {
    if (
      !input ||
      typeof input.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(input.id) ||
      seen.has(input.id) ||
      !Buffer.isBuffer(input.data) ||
      input.data.length < 24 ||
      input.data.length > 4 * 1024 * 1024 ||
      typeof input.expectedHash !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(input.expectedHash)
    )
      throw new TypeError('Invalid visual input');
    seen.add(input.id);
    const data = Buffer.from(input.data);
    total += data.length;
    if (
      total > 8 * 1024 * 1024 ||
      !data.subarray(0, 8).equals(PNG) ||
      data.readUInt32BE(8) !== 13 ||
      data.toString('ascii', 12, 16) !== 'IHDR'
    )
      throw new TypeError('Invalid PNG input');
    const width = data.readUInt32BE(16),
      height = data.readUInt32BE(20),
      sha256 = digest(data);
    if (
      !width ||
      !height ||
      width > 8192 ||
      height > 8192 ||
      width * height > 16777216 ||
      sha256 !== input.expectedHash.toLowerCase()
    )
      throw new TypeError('Changed or oversized PNG input');
    return { data, receipt: { id: input.id, sha256, width, height, bytes: data.length, mediaType: 'image/png' } };
  });
}
/** Validate/copy explicit bytes without creating provider payloads or temporary files. */
export function visionInputReceipts(inputs) {
  return snapshots(inputs).map(i => i.receipt);
}
export async function prepareVisionInput(inputs, { adapter }) {
  if (!['codex', 'claude', 'api'].includes(adapter)) throw new TypeError('Unsupported visual transport');
  // Copy and validate before the first asynchronous operation.
  const images = snapshots(inputs),
    receipts = images.map(i => i.receipt);
  if (adapter === 'api')
    return {
      receipts,
      imagePaths: [],
      content: images.map(({ data }) => ({
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,' + data.toString('base64') },
      })),
      cleanup: async () => ({ complete: true }),
    };
  if (adapter === 'claude')
    return {
      receipts,
      imagePaths: [],
      content: images.map(i => ({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: i.data.toString('base64') },
      })),
      cleanup: async () => ({ complete: true }),
    };
  const parent = await realpath(tmpdir()),
    folder = await mkdtemp(join(parent, 'chalko-vision-'));
  let actual;
  const cleanup = async () => {
    try {
      let info;
      try {
        info = await lstat(folder);
      } catch (error) {
        if (error.code === 'ENOENT') return { complete: true };
        throw error;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw Error('Unexpected visual input directory');
      const target = await realpath(folder),
        rel = relative(parent, target);
      if (
        target !== actual ||
        !rel ||
        isAbsolute(rel) ||
        rel === '..' ||
        rel.startsWith('..' + sep) ||
        !rel.startsWith('chalko-vision-') ||
        rel.includes(sep)
      )
        throw Error('Visual cleanup scope changed');
      await rm(target, { recursive: true, force: true });
      return { complete: true };
    } catch {
      return { complete: false, reason: 'temporary_visual_inputs_retained', retainedDirectory: folder };
    }
  };
  try {
    actual = await realpath(folder);
    if (/[,\0\r\n]/.test(actual)) throw Error('Unsupported visual transport path');
    const imagePaths = [];
    for (let i = 0; i < images.length; i++) {
      const file = join(actual, i + '.png');
      await writeFile(file, images[i].data, { flag: 'wx', mode: 0o600 });
      imagePaths.push(file);
    }
    return { receipts, imagePaths, content: [], cleanup };
  } catch (error) {
    error.visionCleanup = await cleanup();
    throw error;
  }
}
