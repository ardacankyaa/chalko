import { basename } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// User-facing hint/help text only. Hook commands are generated separately with absolute paths (hooks.mjs).
const CLI = fileURLToPath(new URL('../chalko.mjs', import.meta.url));
const realPath = path => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
const IN_NODE_MODULES = /[\\/]node_modules[\\/]/,
  IN_NPX_CACHE = /[\\/]_npx[\\/]/,
  LOCAL_BIN = /[\\/]node_modules[\\/]\.bin[\\/][^\\/]+$/;
/** Quotes one path or argument for copy-paste. POSIX: bare when every character is shell-safe, otherwise single quotes ('"'"' for a quote),
 * so $(...), backticks and $VAR stay literal. Windows: always double quotes, with trailing backslashes doubled so they cannot escape the
 * closing quote. Known Windows limit: `%VAR%` (cmd) and `$`/backtick (PowerShell) inside a path are not escaped, because no single
 * quoting form is safe in both shells; such paths are rare and the user must adapt the hint to their shell. */
export function quoteHintArg(value, { platform = process.platform } = {}) {
  if (platform === 'win32') return '"' + value.replace(/\\+$/, slashes => slashes + slashes) + '"';
  return /^[\w@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}
/** Runnable command prefix for hints, valid from any working directory: a single-line CHALKO_COMMAND override; `chalko` for a global/linked
 * bin or another installed copy under node_modules; otherwise `node <quoted absolute scripts/chalko.mjs>` — a source checkout, the npx cache
 * or a project-local node_modules/.bin (bare `chalko` is not on PATH there). Never `npx chalko`: the package is unpublished, so npx could
 * fetch and execute an unrelated registry package of that name. */
export function chalkoCommand({
  env = process.env,
  argv1 = process.argv[1],
  cli = CLI,
  platform = process.platform,
} = {}) {
  const override = typeof env?.CHALKO_COMMAND === 'string' ? env.CHALKO_COMMAND.trim() : '';
  if (override && !/[\x00-\x1f]/.test(override)) return override;
  const launched = typeof argv1 === 'string' ? argv1 : '',
    name = basename(launched.replaceAll('\\', '/')).toLowerCase(),
    installed = realPath(cli);
  const shim = /^chalko(?:\.(?:cmd|ps1|exe))?$/.test(name),
    self = shim || name === 'chalko.mjs',
    absolute = 'node ' + quoteHintArg(installed, { platform });
  if (
    (self && IN_NPX_CACHE.test(launched)) ||
    IN_NPX_CACHE.test(cli) ||
    IN_NPX_CACHE.test(installed) ||
    (shim && LOCAL_BIN.test(launched))
  )
    return absolute;
  // POSIX global bin symlinks keep the shim name in argv[1]; Windows .cmd shims and `npm link` junctions pass a node_modules path to chalko.mjs.
  if (
    shim ||
    (name === 'chalko.mjs' && IN_NODE_MODULES.test(launched)) ||
    IN_NODE_MODULES.test(cli) ||
    IN_NODE_MODULES.test(installed)
  )
    return 'chalko';
  return absolute;
}
