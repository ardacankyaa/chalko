import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveHostProgram } from './host-program.mjs';

// What the current agent session changed, from Git and the session baseline. Kept free of the harness so the rendered UI check
// can use it: importing it through gate.mjs made the check, run as a program, wait on its own module (gate → harness → ui-check).
const HARNESS_PRIVATE = /^(?:\.chalko|\.claude|\.codex|\.agents)\//,
  MAX_CARRIED = 2000;
const execute = promisify(execFile);
export async function git(root, args) {
  const program = await resolveHostProgram('git', { cwd: root });
  return (
    await execute(
      program,
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', root, ...args],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 15000, windowsHide: true },
    )
  ).stdout;
}
export async function sessionHead(root, run = git) {
  try {
    return (await run(root, ['rev-parse', '--verify', 'HEAD'])).trim() || null;
  } catch {
    return null;
  }
}
/** Paths added, modified or renamed since the session's first observed commit, plus untracked files; throws when Git fails.
 * A path still holding the content an earlier session left uncommitted (carried: path → hash, compared with current hashes)
 * is that session's work, not this one's. */
export async function changedSince(root, base, run = git, { carried = null, hashes = {} } = {}) {
  const changed = [
    ...(await run(root, ['diff', '--name-only', '--diff-filter=ACMR', '-z', base, '--'])).split('\0'),
    ...(await run(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0'),
  ];
  return [...new Set(changed.map(p => p.replaceAll('\\', '/')).filter(p => p && !HARNESS_PRIVATE.test(p)))]
    .filter(p => !(carried && Object.hasOwn(carried, p) && hashes[p] === carried[p]))
    .sort();
}
/** Hashes of the uncommitted reviewable files at the end of a gate run, so the next agent session can tell them from its own work.
 * Null when Git fails or the set is too large to store. */
export async function dirtyHashes(root, base, hashes = {}, run = git) {
  if (!base) return null;
  try {
    const paths = (await changedSince(root, base, run)).filter(p => Object.hasOwn(hashes, p));
    return paths.length > MAX_CARRIED ? null : Object.fromEntries(paths.map(p => [p, hashes[p]]));
  } catch {
    return null;
  }
}
/** Follow imports and importers separately. Sharing a dependency does not make two unrelated callers reachable. */
export function reachedFiles(imports, changed, { transitive = false } = {}) {
  const out = new Set();
  if (!changed || !imports || typeof imports !== 'object') return out;
  const outgoing = new Map(),
    incoming = new Map();
  for (const [file, deps] of Object.entries(imports)) {
    if (!Array.isArray(deps)) continue;
    outgoing.set(file, deps);
    for (const dep of deps) {
      if (!incoming.has(dep)) incoming.set(dep, []);
      incoming.get(dep).push(file);
    }
  }
  for (const graph of [outgoing, incoming]) {
    const seen = new Set(changed);
    for (const file of transitive ? seen : changed) {
      for (const related of graph.get(file) ?? []) {
        if (seen.has(related)) continue;
        seen.add(related);
        out.add(related);
      }
    }
  }
  return out;
}
/** The session's changed paths, or null when there is no Git baseline (then every finding counts as the session's own).
 * No change at all also returns null: an agent that committed its work before the first stop moved the baseline past it. */
export async function sessionChanges(root, base, run = git, options = {}) {
  if (!base) return null;
  try {
    const paths = await changedSince(root, base, run, options);
    return paths.length ? new Set(paths) : null;
  } catch {
    return null;
  }
}
