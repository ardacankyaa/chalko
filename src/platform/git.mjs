// Read-only Git queries. Optional locks, fsmonitor and the untracked cache are off, so a query never writes to the repository
// or starts a helper the project configured.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveProgram } from './program.mjs';
import { isCriteriaFile } from '../project/criteria.mjs';

// Harness settings and Chalko output change during a session without being the agent's work. A criteria file in a harness folder,
// such as .claude/skills/review/SKILL.md, is the person's: it states what the work must do, so a change to it is reported.
const HARNESS_PRIVATE = /^(?:\.chalko|\.claude|\.codex|\.agents)\//;
const sessionWork = path => !HARNESS_PRIVATE.test(path) || (!path.startsWith('.chalko/') && isCriteriaFile(path));
const execute = promisify(execFile);

/** Runs git in root and returns its standard output; rejects when git fails. */
export async function git(root, args) {
  const program = await resolveProgram('git', { cwd: root });
  const options = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', root];
  return (
    await execute(program, [...options, ...args], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15000,
      windowsHide: true,
    })
  ).stdout;
}

/** The current commit, or null outside a repository or before the first commit. */
export async function sessionHead(root, run = git) {
  try {
    return (await run(root, ['rev-parse', '--verify', 'HEAD'])).trim() || null;
  } catch {
    return null;
  }
}

/** The commit a ref names, or null when it names none. */
export async function commitOf(root, ref, run = git) {
  if (typeof ref !== 'string' || !/^[A-Za-z0-9._/^~@{}-]{1,200}$/.test(ref) || ref.startsWith('-')) return null;
  try {
    return (await run(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])).trim() || null;
  } catch {
    return null;
  }
}

/**
 * How a file of the project is named in commit. The project may be one folder of a larger repository: its paths are relative to
 * that folder, and ./ makes Git read them from there rather than from the top of the repository.
 */
export const blobAt = (commit, path) => commit + ':./' + path;

// Paths a single ls-tree names: few enough that the command line stays short on every platform.
const LISTED_PER_CALL = 100;

/**
 * Which of paths are files in commit's tree, named from root as blobAt names them. A read of a file's earlier version fails
 * both for a file that was not there and for one Git could not read; this tells the two apart, in one Git process for every
 * LISTED_PER_CALL paths. Rejects when Git fails, so a file it cannot vouch for is never taken to be new.
 */
export async function presentAt(root, commit, paths, run = git) {
  const listed = new Set();
  for (let i = 0; i < paths.length; i += LISTED_PER_CALL)
    for (const name of (
      await run(root, ['ls-tree', '-z', '--name-only', commit, '--', ...paths.slice(i, i + LISTED_PER_CALL)])
    ).split('\0'))
      if (name) listed.add(name);
  return new Set(paths.filter(path => listed.has(path)));
}

const sessionPaths = paths =>
  [...new Set(paths.map(path => path.replaceAll('\\', '/')).filter(path => path && sessionWork(path)))].sort();

// --relative keeps a diff to the project's folder and names its paths from there, as ls-files and the inventory already do.
// Git calls a file replaced by a link, or a link by a file, a type change (T). It is in both lists: Chalko follows no link, so
// the file is gone, but a checkout without links holds a plain file there, which changed.
/** Paths added, modified, renamed or changed in type since base, plus untracked files, sorted. Rejects when Git fails. */
export async function changedSince(root, base, run = git) {
  const changed = [
    ...(await run(root, ['diff', '--relative', '--name-only', '--diff-filter=ACMRT', '-z', base, '--'])).split('\0'),
    ...(await run(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0'),
  ];
  return sessionPaths(changed);
}

/**
 * Paths that existed at base and are gone or changed in type now, sorted. A rename counts as the old path deleted, since the
 * file under its old name no longer decides anything. Rejects when Git fails.
 */
export async function deletedSince(root, base, run = git) {
  return sessionPaths(
    (
      await run(root, ['diff', '--relative', '--name-only', '--no-renames', '--diff-filter=DT', '-z', base, '--'])
    ).split('\0'),
  );
}

/** Whether ancestor is commit or one of its ancestors. False when either is not a commit. */
export async function isAncestor(root, ancestor, commit, run = git) {
  try {
    await run(root, ['merge-base', '--is-ancestor', '--end-of-options', ancestor, commit]);
    return true;
  } catch {
    return false;
  }
}

/** How many commits HEAD has that its upstream branch lacks, or null without an upstream. */
export async function aheadOfUpstream(root, run = git) {
  try {
    const count = Number((await run(root, ['rev-list', '--count', '@{upstream}..HEAD', '--'])).trim());
    return Number.isSafeInteger(count) ? count : null;
  } catch {
    return null;
  }
}
