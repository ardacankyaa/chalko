// Finds the program a check or reviewer runs. PATH is host configuration: the project folder is never searched implicitly, a
// relative PATH entry is skipped, and no shell is asked to find anything.
import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, extname, isAbsolute, join, resolve } from 'node:path';
const missing = () =>
  Object.assign(Error('Host executable unavailable; use an installed native program or an explicit path'), {
    code: 'ENOENT',
  });
/**
 * The real path of a native program: an explicit path (relative to cwd), else the first match on PATH. On Windows only .exe
 * and .com qualify; a .cmd or .bat file would need cmd.exe, which re-parses its arguments.
 */
export async function resolveProgram(
  program,
  { cwd = process.cwd(), searchPath = process.env.PATH ?? '', env = process.env } = {},
) {
  if (
    typeof program !== 'string' ||
    !program ||
    /[\0\r\n]/.test(program) ||
    typeof cwd !== 'string' ||
    !isAbsolute(cwd) ||
    typeof searchPath !== 'string'
  )
    throw missing();
  const usable = async file => {
    try {
      if (!(await stat(file)).isFile()) return null;
      if (process.platform !== 'win32') await access(file, constants.X_OK);
      return await realpath(file);
    } catch (e) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(e.code)) return null;
      throw e;
    }
  };
  const candidates = value => {
    if (process.platform !== 'win32') return [value];
    const extension = extname(value).toLowerCase();
    return extension ? (['.exe', '.com'].includes(extension) ? [value] : []) : [value + '.exe', value + '.com'];
  };
  if (isAbsolute(program) || program.includes('/') || program.includes('\\')) {
    const absolute = resolve(cwd, program);
    for (const candidate of candidates(absolute)) {
      const found = await usable(candidate);
      if (found) return found;
    }
    throw missing();
  }
  const directories = searchPath.split(delimiter).slice(0, 512);
  for (const raw of directories) {
    const folder = process.platform === 'win32' ? raw.trim().replace(/^"(.*)"$/, '$1') : raw;
    if (!isAbsolute(folder)) continue;
    for (const candidate of candidates(join(folder, program))) {
      const found = await usable(candidate);
      if (found) return found;
    }
  }
  for (const candidate of await providerFallbacks(program, env)) {
    const found = await usable(candidate);
    if (found) return found;
  }
  throw missing();
}
const versionKey = v =>
  v
    .split(/[.-]/)
    .map(n => String(Number(n) || 0).padStart(6, '0'))
    .join('.');
async function newestInstalled(base, depth, file) {
  // base/<name>/.../<file>, newest version folder first; depth counts the folders between base and the file.
  let level = [base];
  for (let i = 0; i < depth; i++) {
    const next = [];
    for (const dir of level) {
      try {
        for (const name of (await readdir(dir)).sort((a, b) => versionKey(b).localeCompare(versionKey(a))))
          next.push(join(dir, name));
      } catch {}
    }
    level = next.slice(0, 64);
  }
  return level.map(dir => join(dir, file));
}
/** Provider CLIs the harness apps ship outside PATH. A Claude Code hook inherits CLAUDE_CODE_EXECPATH, the running executable;
 * the Claude desktop app's gate hook may have no `claude` on PATH, so the reviewer would never start. The Windows
 * desktop bundles are searched as a last resort. Only these program names are ever resolved this way. */
async function providerFallbacks(program, env) {
  const name = program.toLowerCase().replace(/\.exe$/, ''),
    local = env.LOCALAPPDATA;
  if (name === 'claude') {
    const exec =
      env.CLAUDE_CODE_EXECPATH &&
      /^claude(?:\.exe)?$/i.test(basename(env.CLAUDE_CODE_EXECPATH)) &&
      isAbsolute(env.CLAUDE_CODE_EXECPATH)
        ? [env.CLAUDE_CODE_EXECPATH]
        : [];
    return [
      ...exec,
      ...(process.platform === 'win32' && local
        ? await newestInstalled(join(local, 'Claude-Data'), 4, 'claude.exe').then(list =>
            list.filter(p => /[\\/]claude-code[\\/]/.test(p)),
          )
        : []),
    ];
  }
  if (name === 'codex' && process.platform === 'win32' && local)
    return newestInstalled(join(local, 'OpenAI', 'Codex', 'bin'), 1, 'codex.exe');
  return [];
}
