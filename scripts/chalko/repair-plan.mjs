import { readFile, writeFile, rename, lstat, realpath, unlink } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep, dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
export const MAX_REPAIR_EDITS = 8;
const digest = value => createHash('sha256').update(value).digest('hex');
const inside = (root, path) => {
  const r = relative(root, path);
  return r !== '' && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep);
};
// `.revunio` and `.vyrun` are former state directory names; repair plans must never touch them if they still exist.
const privatePath = path =>
  /(?:^|\/)(?:\.git|\.chalko|\.revunio|\.vyrun|\.ssh|\.aws|secrets)(?:\/|$)|(?:^|\/)\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$/i.test(
    path,
  );
function checkedEdits(data, scope) {
  const { manifest, allowedPaths, protectedPaths = [] } = scope;
  if (!manifest || !Array.isArray(manifest.files) || !Array.isArray(allowedPaths) || !Array.isArray(protectedPaths))
    throw Error('Invalid repair scope');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid repair plan');
  if (data.needsNative === true) {
    if (data.edits !== undefined || typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 1000)
      throw Error('Ambiguous native repair request');
    return { needsNative: true, reason: data.reason };
  }
  if (data.needsNative !== undefined && data.needsNative !== false) throw Error('Invalid repair plan');
  if (!Array.isArray(data.edits) || data.edits.length > MAX_REPAIR_EDITS)
    throw Error('Repair edit count exceeds bound');
  const allowed = new Set(allowedPaths),
    protectedSet = new Set(protectedPaths),
    seen = new Set();
  let bytes = 0;
  const edits = data.edits.map(edit => {
    if (
      !edit ||
      typeof edit.path !== 'string' ||
      privatePath(edit.path) ||
      !allowed.has(edit.path) ||
      !manifest.files.includes(edit.path)
    )
      throw Error('Repair path outside authorized scope');
    if (protectedSet.has(edit.path)) throw Error('Repair targets protected quality criteria');
    const absolute = resolve(manifest.root, edit.path),
      portable = relative(manifest.root, absolute).split(sep).join('/');
    if (!inside(manifest.root, absolute) || portable !== edit.path || /[\x00-\x1f:\\]/.test(edit.path))
      throw Error('Noncanonical repair path');
    if (seen.has(edit.path)) throw Error('Duplicate repair path');
    seen.add(edit.path);
    if (
      typeof edit.expectedHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(edit.expectedHash) ||
      !Object.hasOwn(manifest.fileHashes, edit.path) ||
      edit.expectedHash !== manifest.fileHashes[edit.path]
    )
      throw Error('Repair source hash mismatch');
    if (typeof edit.content !== 'string' || edit.content.includes(String.fromCharCode(0)))
      throw Error('Invalid repair content');
    const size = Buffer.byteLength(edit.content);
    bytes += size;
    if (size > 65536 || bytes > 131072) throw Error('Repair content exceeds bound');
    return { path: edit.path, expectedHash: edit.expectedHash, content: edit.content };
  });
  return { edits, summary: typeof data.summary === 'string' ? data.summary.slice(0, 1000) : '' };
}
export function parseRepairPlan(text, scope) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 524288) throw Error('Repair response exceeds bound');
  let data;
  try {
    data = JSON.parse(
      text
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*/, '')
        .replace(/\s*\x60\x60\x60$/, ''),
    );
  } catch {
    throw Error('Repair plan must be structured JSON');
  }
  return checkedEdits(data, scope);
}
/** Validate all targets before writes. Each replacement is atomic; a multi-file
 * operation is not a transaction. The harness must persist mutation intent in
 * beforeWrite and retain its snapshot after a partial failure. No shell runs.
 */
export async function applyRepairPlan(
  scope,
  plan,
  { beforeWrite = async () => {}, shouldStop = () => false, onWrite = async () => {} } = {},
) {
  const normalized = checkedEdits(plan, scope);
  if (normalized.needsNative) throw Error('Native request cannot be applied as file edits');
  const root = await realpath(scope.root ?? scope.manifest.root),
    written = [];
  if (root !== (await realpath(scope.manifest.root))) throw Error('Repair root differs from reviewed scope');
  const inspect = async edit => {
    const path = resolve(root, edit.path),
      stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile() || !inside(root, await realpath(path)))
      throw Error('Repair path link or scope escape');
    if (stat.size > 65536 || digest(await readFile(path)) !== edit.expectedHash)
      throw Error('Repair source changed since review');
    return { path, mode: stat.mode & 0o777 };
  };
  const prepared = [];
  for (const edit of normalized.edits) prepared.push({ ...edit, ...(await inspect(edit)), relativePath: edit.path });
  if (shouldStop()) throw Object.assign(Error('Repair application stopped'), { written });
  if (!prepared.length) return { written };
  await beforeWrite();
  try {
    for (const edit of prepared) {
      if (shouldStop()) throw Error('Repair application stopped');
      await inspect({ ...edit, path: edit.relativePath });
      const temp = join(dirname(edit.path), '.chalko-edit-' + randomUUID() + '.tmp');
      let created = false;
      try {
        await writeFile(temp, edit.content, { flag: 'wx', mode: edit.mode });
        created = true;
        await inspect({ ...edit, path: edit.relativePath });
        if (shouldStop()) throw Error('Repair application stopped');
        await rename(temp, edit.path);
        created = false;
        const receipt = { path: edit.relativePath, fromHash: edit.expectedHash, toHash: digest(edit.content) };
        written.push(receipt);
        await onWrite(receipt);
      } finally {
        if (created) await unlink(temp).catch(() => {});
      }
    }
  } catch (error) {
    error.written = [...written];
    throw error;
  }
  return { written };
}
