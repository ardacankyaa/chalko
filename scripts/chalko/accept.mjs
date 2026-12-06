import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readTaskSnapshot, statusReport } from './harness.mjs';
import { OwnerRecordError, isOwnerRecordError, readOwnerRecord, withOwnerRecordLock } from './owner-records.mjs';
import { visualFindingId } from './visual-review.mjs';

// A person's one-time acceptance of open source and visual findings, so later agent sessions can reach Verified while those
// findings stay listed. The gate pins the file at an agent session's first stop: an acceptance written during a
// session counts only from the next one, and `chalko accept` writes only from an interactive terminal. A visual finding is
// accepted for its view, dimension and exact screenshot (SHA-256): any pixel change on that view re-opens it.
const MAX_ACCEPTED = 5000;
/** A finding `chalko accept` lists and records: open, not a check or visual-origin finding, with a path (handoff.mjs counts these). */
export const acceptable = f =>
  f && f.status !== 'resolved' && !f.origin && !String(f.id).startsWith('check:') && typeof f.path === 'string';
const entry = f =>
  f.kind === 'visual'
    ? {
        id: f.id,
        kind: 'visual',
        viewId: f.viewId,
        dimension: f.dimension,
        imageHash: f.imageHash,
        severity: f.severity ?? null,
        title: String(f.title ?? '').slice(0, 300),
      }
    : {
        id: String(f.id),
        severity: f.severity ?? null,
        path: f.path,
        line: Number.isSafeInteger(f.line) ? f.line : null,
        title: String(f.title ?? '').slice(0, 300),
      };
/** Findings settled against current capture evidence, one per view, dimension and screenshot. */
function openVisualFindings(review) {
  const out = new Map();
  for (const f of [...review.findings, ...review.setAside]) {
    const imageHash = f.imageHash;
    if (typeof imageHash !== 'string' || !/^[a-f0-9]{64}$/i.test(imageHash)) continue;
    const id = visualFindingId(f.imageId, f.dimension, imageHash),
      seen = out.get(id);
    if (seen) {
      seen.more++;
      continue;
    }
    out.set(id, {
      id,
      kind: 'visual',
      viewId: f.imageId,
      dimension: f.dimension,
      imageHash,
      severity: f.severity ?? null,
      title: String(f.title ?? ''),
      more: 0,
    });
  }
  return [...out.values()].map(({ more, ...v }) =>
    more ? { ...v, title: v.title + ' (+' + more + ' more on this view and dimension)' } : v,
  );
}

/** Read only acceptance recorded outside the agent's project. */
export async function readAccepted(root) {
  const data = await readOwnerRecord(root, 'accepted');
  if (data === null) return [];
  if (data?.schema !== 1 || !Array.isArray(data.findings) || data.findings.some(f => typeof f?.id !== 'string'))
    throw Error('Invalid CHALKO acceptance record');
  return data.findings.slice(0, MAX_ACCEPTED);
}

export function parseAcceptArguments(argv) {
  const result = { command: 'accept', root: process.cwd(), ids: [], all: false, list: false, clear: false };
  let folder = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') result.all = true;
    else if (arg === '--list') result.list = true;
    else if (arg === '--clear') result.clear = true;
    else if (arg === '--id') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw Error('Missing finding id after --id');
      result.ids.push(v);
    } else if (arg.startsWith('-')) throw Error('Unknown option: ' + arg);
    else if (folder) throw Error('Only one project folder is accepted');
    else {
      result.root = resolve(arg);
      folder = true;
    }
  }
  if ([result.all, result.ids.length > 0, result.clear].filter(Boolean).length > 1)
    throw Error('Choose one of --all, --id or --clear');
  if (!result.all && !result.ids.length && !result.clear) result.list = true;
  return result;
}

/** Lists open source and visual findings, or records the person's acceptance of them. Returns an exit code. */
export async function acceptCommand(
  parsed,
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, now = () => new Date() } = {},
) {
  const { root } = parsed;
  if (!parsed.list && !stdin?.isTTY) {
    stderr.write(
      "chalko accept records a person's decision and runs only in an interactive terminal (for example PowerShell or Windows Terminal), not from an agent or a pipe.\n",
    );
    return 2;
  }
  if (parsed.clear) {
    const targetRoot = await realpath(root);
    await withOwnerRecordLock(targetRoot, 'accepted', async ({ file, write }) => {
      let info = null;
      try {
        info = await lstat(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (info && (info.isDirectory() || (!info.isSymbolicLink() && info.nlink !== 1)))
        throw new OwnerRecordError('accepted', 'Invalid CHALKO acceptance record');
      await write({ schema: 1, findings: [] });
    });
    stdout.write('Cleared all accepted findings.\n');
    return 0;
  }
  let state;
  try {
    state = await readTaskSnapshot(root);
  } catch (error) {
    if (error?.code === 'ENOENT' && !isOwnerRecordError(error)) {
      stderr.write('No CHALKO gate checkpoint in ' + root + '. Run an agent session with the gate installed first.\n');
      return 1;
    }
    throw error;
  }
  const accepted = await readAccepted(root),
    known = new Set(accepted.map(a => a.id));
  const source = (state.findings ?? []).filter(acceptable);
  let visual = [];
  if (state.visualReviews?.length) {
    try {
      visual = openVisualFindings((await statusReport(state)).visualReview);
    } catch {
      stderr.write('Current visual evidence could not be read. Source findings remain available.\n');
    }
  }
  const open = [...source, ...visual];
  const line = f =>
    '  ' +
    f.id +
    '  [' +
    (f.severity ?? 'unknown') +
    '] ' +
    (f.kind === 'visual' ? f.viewId + '/' + f.dimension : f.path + (f.line ? ':' + f.line : '')) +
    '  ' +
    String(f.title ?? '').slice(0, 120) +
    (known.has(String(f.id)) ? '  (accepted)' : '');
  if (parsed.list) {
    stdout.write(
      source.length
        ? 'Open source findings in ' + root + ':\n' + source.map(line).join('\n') + '\n'
        : 'No open source findings.\n',
    );
    if (visual.length)
      stdout.write(
        'Current visual findings (accepting one covers its view and dimension only while that screenshot stays byte-identical):\n' +
          visual.map(line).join('\n') +
          '\n',
      );
    stdout.write(
      accepted.length
        ? accepted.length + ' finding(s) accepted. Accept more with --all or --id ID; undo with --clear.\n'
        : 'Nothing accepted yet. Accept all with --all, or one with --id ID.\n',
    );
    return 0;
  }
  const chosen = parsed.all ? open : open.filter(f => parsed.ids.includes(String(f.id)));
  const missing = parsed.ids.filter(id => !open.some(f => String(f.id) === id));
  if (missing.length) {
    stderr.write('Not an open finding: ' + missing.join(', ') + '\n');
    return 1;
  }
  return withOwnerRecordLock(root, 'accepted', async ({ read, write }) => {
    const existing = await read(),
      current = existing?.findings ?? [],
      ids = new Set(current.map(f => f.id)),
      at = now().toISOString();
    const next = [
      ...current,
      ...chosen.filter(f => !ids.has(String(f.id))).map(f => ({ ...entry(f), acceptedAt: at })),
    ].slice(-MAX_ACCEPTED);
    await write({ schema: 1, findings: next });
    stdout.write(
      next.length -
        current.length +
        ' finding(s) newly accepted, ' +
        next.length +
        ' in total. They stay listed in the gate report and stop blocking Verified from the next agent session.\n',
    );
    return 0;
  });
}
