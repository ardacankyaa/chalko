import { readFile, readdir, copyFile, mkdir, lstat, open, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { replaceFile } from '../../src/platform/atomic-replace.mjs';
import { git as runGit } from './session-changes.mjs';
import { readOwnerRecord, withOwnerRecordLock } from './owner-records.mjs';
import { loadEvidenceKey, resealCopiedEvidence } from './evidence-seal.mjs';

const HOOK_FILE_MAP = Object.freeze({
  claude: '.claude/settings.local.json',
  codex: '.codex/hooks.json',
  antigravity: '.agents/hooks.json',
});
const ANTIGRAVITY_GROUP_ID = 'chalko-gate',
  LEGACY_ANTIGRAVITY_GROUP_ID = 'vyrun-gate';
const MAX_HOOK_FILE_BYTES = 1048576;
const WINDOWS_ENCODED_RE =
  /^([A-Za-z0-9_.:\/@+-]+\/powershell\.exe) -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]{1,65536})$/i;

/** Canonical comparison key for absolute paths, including missing moved-from paths where realpath is unavailable. */
export function normalizeComparePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null;
  const normalized = resolve(value).replaceAll('\\', '/');
  const trimmed =
    normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized) ? normalized.replace(/\/+$/, '') : normalized;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}
function tokenizeQuotedCommand(command) {
  const tokens = [];
  let i = 0;
  const n = command.length;
  while (i < n) {
    while (i < n && command[i] === ' ') i++;
    if (i >= n) break;
    if (command[i] === '"') {
      i++;
      let token = '';
      while (i < n && command[i] !== '"') {
        token += command[i];
        i++;
      }
      if (i >= n || command[i] !== '"') return null;
      i++;
      if (i < n && command[i] !== ' ') return null;
      tokens.push(token);
    } else {
      let token = '';
      while (i < n && command[i] !== ' ') {
        if (command[i] === '"') return null;
        token += command[i];
        i++;
      }
      tokens.push(token);
    }
  }
  return tokens;
}
function parseEncodedPowerShellTokens(script) {
  const match = /^& (.+)\nexit \$LASTEXITCODE$/s.exec(script);
  if (!match) return null;
  const body = match[1],
    tokens = [];
  let i = 0;
  const n = body.length;
  while (i < n) {
    if (body[i] !== "'") return null;
    i++;
    let raw = '';
    while (i < n) {
      if (body[i] === "'") {
        if (body[i + 1] === "'") {
          raw += "''";
          i += 2;
          continue;
        }
        break;
      }
      raw += body[i];
      i++;
    }
    if (i >= n || body[i] !== "'") return null;
    i++;
    tokens.push(raw.replace(/(['\u2018-\u201b])\1/g, '$1'));
    if (i < n) {
      if (body[i] !== ' ') return null;
      i++;
      if (i >= n) return null;
    }
  }
  return tokens.length ? tokens : null;
}
function expandHookArgs(args) {
  const at = args.indexOf('--args');
  if (at < 0) return args;
  const token = args[at + 1];
  if (args.indexOf('--args', at + 1) >= 0 || typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,16384}$/.test(token))
    return null;
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length > 200 ||
    decoded.some(v => typeof v !== 'string' || v.length > 4096 || v === '--args')
  )
    return null;
  return [...args.slice(0, at), ...decoded, ...args.slice(at + 2)];
}
/** Parses a CHALKO gate or permit hook command (direct or Windows PowerShell EncodedCommand) into structured fields. */
export function parseHookCommand(command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 131072) return null;
  let tokens = null,
    launcher = null;
  const encoded = WINDOWS_ENCODED_RE.exec(command);
  if (encoded) {
    launcher = encoded[1];
    let script;
    try {
      script = Buffer.from(encoded[2], 'base64').toString('utf16le');
    } catch {
      return null;
    }
    tokens = parseEncodedPowerShellTokens(script);
  } else {
    tokens = tokenizeQuotedCommand(command.trim());
  }
  if (!tokens || tokens.length < 4) return null;
  const [node, cli, subcommand, ...rawRest] = tokens;
  if ((subcommand !== 'gate' && subcommand !== 'permit') || !/(?:^|[\\/])(?:chalko|vyrun)\.mjs$/i.test(cli))
    return null;
  const rest = expandHookArgs(rawRest);
  if (!rest) return null;
  let harness = null,
    root = null,
    captureBaseline = false,
    denyUnlisted = false,
    trustChecks = false,
    checksOnly = false,
    requireInstallPin = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--harness') {
      harness = rest[++i] ?? null;
    } else if (arg === '--root') {
      root = rest[++i] ?? null;
    } else if (arg === '--capture-baseline') {
      captureBaseline = true;
    } else if (arg === '--deny-unlisted') {
      denyUnlisted = true;
    } else if (arg === '--trust-checks') {
      trustChecks = true;
    } else if (arg === '--checks-only') {
      checksOnly = true;
    } else if (arg === '--require-install-pin') {
      requireInstallPin = true;
    }
  }
  if (!['claude', 'codex', 'antigravity'].includes(harness)) return null;
  return {
    node,
    cli,
    subcommand,
    harness,
    root,
    captureBaseline,
    denyUnlisted,
    trustChecks,
    checksOnly,
    requireInstallPin,
    args: rest,
    launcher,
    encoded: Boolean(launcher),
    legacy: /vyrun\.mjs$/i.test(cli),
  };
}
/** Read-only symlink-safe, size-bounded JSON read for a project-relative hook file. */
export async function readSafeHookJson(root, relFile, { maxBytes = MAX_HOOK_FILE_BYTES } = {}) {
  const parts = relFile.split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT')
        return { path: join(root, relFile), exists: false, status: 'not_installed', data: null, error: null };
      return { path: current, exists: false, status: 'read_error', data: null, error: error.message };
    }
    if (info.isSymbolicLink())
      return {
        path: current,
        exists: true,
        status: 'unsafe_path',
        data: null,
        error: 'Refusing symbolic link or junction on hook path: ' + current,
      };
    if (i < parts.length - 1 && !info.isDirectory())
      return {
        path: current,
        exists: true,
        status: 'unsafe_path',
        data: null,
        error: 'Hook path component is not a directory: ' + current,
      };
    if (i === parts.length - 1) {
      if (!info.isFile())
        return {
          path: current,
          exists: true,
          status: 'invalid_file',
          data: null,
          error: 'Hook path is not a regular file: ' + current,
        };
      if (info.size > maxBytes)
        return {
          path: current,
          exists: true,
          status: 'invalid_file',
          data: null,
          error: 'Hook file exceeds ' + maxBytes + ' bytes: ' + current,
        };
    }
  }
  let text;
  try {
    text = await readFile(current, 'utf8');
  } catch (error) {
    return { path: current, exists: true, status: 'read_error', data: null, error: error.message };
  }
  if (!text.trim())
    return { path: current, exists: true, status: 'invalid_json', data: null, error: 'Hook file is empty' };
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { path: current, exists: true, status: 'invalid_json', data: null, error: 'Hook file is not valid JSON' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return {
      path: current,
      exists: true,
      status: 'invalid_json',
      data: null,
      error: 'Hook file must contain a JSON object',
    };
  return { path: current, exists: true, status: 'ok', data, error: null };
}
/** Extracts CHALKO hook entries from a parsed harness hook JSON object. */
export function extractHarnessHookEntries(harness, data) {
  const result = { stop: [], baseline: [], permit: [], groupEnabled: true, structureError: null };
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    result.structureError = 'Hook config must be a JSON object';
    return result;
  }
  if (harness === 'antigravity') {
    const groupName = data[ANTIGRAVITY_GROUP_ID] !== undefined ? ANTIGRAVITY_GROUP_ID : LEGACY_ANTIGRAVITY_GROUP_ID;
    const group = data[groupName];
    if (group === undefined) return result;
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      result.structureError = 'Antigravity ' + groupName + ' group must be an object';
      return result;
    }
    if (group.enabled === false) result.groupEnabled = false;
    if (group.Stop !== undefined && !Array.isArray(group.Stop)) {
      result.structureError = 'Antigravity ' + groupName + '.Stop must be an array';
      return result;
    }
    for (const entry of group.Stop ?? []) {
      const parsed = parseHookCommand(entry?.command);
      if (parsed && parsed.subcommand === 'gate' && parsed.harness === 'antigravity')
        result.stop.push({ entry, parsed, enabled: result.groupEnabled && entry?.enabled !== false });
    }
    if (group.PreToolUse !== undefined && !Array.isArray(group.PreToolUse)) {
      result.structureError = 'Antigravity ' + groupName + '.PreToolUse must be an array';
      return result;
    }
    for (const matcherGroup of group.PreToolUse ?? []) {
      const matcherEnabled = result.groupEnabled && matcherGroup?.enabled !== false;
      for (const entry of Array.isArray(matcherGroup?.hooks) ? matcherGroup.hooks : []) {
        const parsed = parseHookCommand(entry?.command);
        if (parsed && parsed.subcommand === 'permit' && parsed.harness === 'antigravity')
          result.permit.push({ entry, parsed, enabled: matcherEnabled && entry?.enabled !== false });
      }
    }
    return result;
  }
  if (data.hooks === undefined) return result;
  if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) {
    result.structureError = 'Non-object "hooks" field';
    return result;
  }
  for (const [eventName, bucket, wantBaseline] of [
    ['Stop', result.stop, false],
    ['UserPromptSubmit', result.baseline, true],
  ]) {
    const groups = data.hooks[eventName];
    if (groups === undefined) continue;
    if (!Array.isArray(groups)) {
      result.structureError = 'Non-array hooks.' + eventName + ' field';
      return result;
    }
    for (const group of groups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) continue;
      for (const entry of group.hooks) {
        const parsed = parseHookCommand(entry?.command);
        if (
          parsed &&
          parsed.subcommand === 'gate' &&
          parsed.harness === harness &&
          parsed.captureBaseline === wantBaseline
        ) {
          bucket.push({ entry, parsed, enabled: entry?.enabled !== false });
        }
      }
    }
  }
  return result;
}
/** Verified moved-checkout fallback: only when `--root` is missing (ENOENT), `eventRoot` is a real non-symlink directory,
 * AND `eventRoot`'s own installed hook file for `harness` contains a CHALKO gate command referencing that exact missing `--root`. */
export async function resolveMovedCheckout({ installedRoot, eventRoot, harness, allowBaseline = false } = {}) {
  if (
    !installedRoot ||
    !eventRoot ||
    !isAbsolute(installedRoot) ||
    !isAbsolute(eventRoot) ||
    !Object.hasOwn(HOOK_FILE_MAP, harness)
  )
    return null;
  const expectedOld = normalizeComparePath(installedRoot);
  if (!expectedOld) return null;
  const resolvedEvent = resolve(eventRoot);
  let eventInfo;
  try {
    eventInfo = await lstat(resolvedEvent);
  } catch {
    return null;
  }
  if (!eventInfo.isDirectory() || eventInfo.isSymbolicLink()) return null;
  let canonicalEvent;
  try {
    canonicalEvent = await realpath(resolvedEvent);
  } catch {
    return null;
  }
  const hookFile = HOOK_FILE_MAP[harness];
  const loaded = await readSafeHookJson(canonicalEvent, hookFile);
  if (loaded.status !== 'ok' || !loaded.data) return null;
  const extracted = extractHarnessHookEntries(harness, loaded.data);
  if (extracted.structureError) return null;
  const candidates = allowBaseline ? [...extracted.stop, ...extracted.baseline] : extracted.stop;
  const matched = candidates.some(item => {
    if (item.enabled === false || item.parsed?.legacy) return false;
    if (!item.parsed?.root || !isAbsolute(item.parsed.root)) return false;
    return normalizeComparePath(item.parsed.root) === expectedOld;
  });
  if (!matched) return null;
  return { target: canonicalEvent, movedFrom: resolve(installedRoot), hookFile };
}

// Claude Desktop can edit files in .claude/worktrees/<name> while the installed hook pins --root to the main checkout. The gate
// follows the session into a worktree of the same repository and seeds it with the main folder's cached reviews and accepted
// findings so unchanged scopes can reuse that evidence.
async function gitPath(dir, args, run) {
  try {
    const out = (await run(dir, args)).trim();
    return out ? await realpath(resolve(dir, out)) : null;
  } catch {
    return null;
  }
}

/** The folder to gate: the top of another git worktree of the installed root's repository when the session runs there,
 * otherwise the installed root (a subfolder of it, an unrelated folder or no event folder). `origin` names the installed root
 * when the target differs from it. */
export async function gateTarget(installed, eventRoot, { run = runGit } = {}) {
  if (!eventRoot) return { target: installed, origin: null };
  let event;
  try {
    event = await realpath(resolve(eventRoot));
  } catch {
    return { target: installed, origin: null };
  }
  if (event === installed) return { target: installed, origin: null };
  const [top, mainTop, common, mainCommon] = await Promise.all([
    gitPath(event, ['rev-parse', '--show-toplevel'], run),
    gitPath(installed, ['rev-parse', '--show-toplevel'], run),
    gitPath(event, ['rev-parse', '--git-common-dir'], run),
    gitPath(installed, ['rev-parse', '--git-common-dir'], run),
  ]);
  if (top && mainTop && top !== mainTop && common && common === mainCommon) {
    const mapped = await realpath(resolve(top, relative(mainTop, installed))).catch(() => null);
    const within = (root, path) => {
      const rel = relative(root, path);
      return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
    };
    if (mapped && within(top, mapped) && within(mapped, event)) return { target: mapped, origin: installed };
  }
  return { target: installed, origin: null };
}
const COPY_DIRS = ['logs', 'review-blobs'],
  MAX_VIEWS = 64,
  SHA = /^[0-9a-f]{64}$/;
/** Screenshot hashes (view id → sha256) from a gate state's endViews, or null when absent or malformed. */
export function viewHashes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(
    ([id, sha]) => id.length <= 200 && typeof sha === 'string' && SHA.test(sha),
  );
  return entries.length && entries.length <= MAX_VIEWS ? Object.fromEntries(entries) : null;
}
/** The visual baseline a worktree's first agent session starts from: the main folder's last endViews, seeded below. A visual finding
 * on a screen whose pixels still match it predates the session. Uncommitted-file hashes (endHashes) are not carried: the worktree is a
 * fresh checkout without the main folder's uncommitted files, so a match there could only be content this session wrote itself. */
export async function readWorktreeBaseline(target) {
  const data = await readOwnerRecord(target, 'worktree-baseline');
  return data?.schema === 1 ? { endViews: viewHashes(data.endViews) } : null;
}
async function seedOwnerRecords(origin, target) {
  const [originGate, originAccepted, targetGate] = await Promise.all([
    readOwnerRecord(origin, 'gate'),
    readOwnerRecord(origin, 'accepted'),
    readOwnerRecord(target, 'gate'),
  ]);
  const endViews = viewHashes(originGate?.endViews);
  if (endViews && !targetGate) {
    await withOwnerRecordLock(target, 'worktree-baseline', async ({ read, write }) => {
      if (!(await read())) await write({ schema: 1, endViews });
    });
  }
  if (originAccepted) {
    await withOwnerRecordLock(target, 'accepted', async ({ read, write }) => {
      if (!(await read())) await write(originAccepted);
    });
  }
}
async function plainDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)) !== path)
    throw Error('Unsafe worktree state directory');
}
/** Copies the main folder's CHALKO state into a fresh worktree once: task.json with its folder paths rewritten, accepted findings,
 * review logs, delta blobs and the visual baseline (endViews). Content-keyed review records then match unchanged scopes; checks
 * still run on the worktree. Without the visual baseline every visual finding in the worktree's first session would count as its own:
 * a session that changed one accessibility label would be sent a contrast and a desktop-layout finding on screens it never touched. */
export async function seedWorktreeState(origin, target) {
  const from = join(origin, '.chalko'),
    to = join(target, '.chalko');
  try {
    await lstat(join(to, 'task.json'));
    return false;
  } catch {}
  let task;
  try {
    task = await readFile(join(from, 'task.json'), 'utf8');
  } catch {
    return false;
  }
  await plainDirectory(to);
  await seedOwnerRecords(origin, target);
  for (const dir of COPY_DIRS) {
    let names = [];
    try {
      names = await readdir(join(from, dir));
    } catch {
      continue;
    }
    await plainDirectory(join(to, dir));
    for (const name of names) {
      try {
        if ((await lstat(join(from, dir, name))).isFile()) await copyFile(join(from, dir, name), join(to, dir, name));
      } catch {}
    }
  }
  // Every spelling of the main folder in task.json (JSON-escaped backslashes and forward slashes) becomes the worktree's.
  const escape = p => JSON.stringify(p).slice(1, -1),
    forms = [
      [escape(origin), escape(target)],
      [escape(origin.replaceAll('\\', '/')), escape(target.replaceAll('\\', '/'))],
    ];
  let text = task;
  for (const [a, b] of new Map(forms)) text = text.split(a).join(b);
  // Evidence seals are per project: records the main folder's key verifies are re-sealed with the worktree's key (evidence-seal.mjs).
  const copied = resealCopiedEvidence(
    JSON.parse(task),
    JSON.parse(text),
    await loadEvidenceKey(origin, { refresh: true }).catch(() => null),
    await loadEvidenceKey(target, { create: true, refresh: true }),
  );
  const temp = join(to, 'task.json.' + randomUUID().slice(0, 8) + '.tmp');
  let handle = null,
    closed = false;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(copied, null, 2), 'utf8');
    await handle.sync();
    await handle.close();
    closed = true;
    await replaceFile(temp, join(to, 'task.json'));
  } finally {
    if (handle && !closed) await handle.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
  }
  return true;
}
