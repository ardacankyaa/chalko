import { realpath, writeFile } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { readBoundedJson, gateLog, HARNESSES } from './gate.mjs';

/**
 * Opt-in destructive-command guard (install-hooks --guard-destructive).
 *
 * A best-effort tripwire for unattended runs, not a sandbox or a security boundary: it reads the command text a harness
 * reports before a shell tool runs and denies a short list of obviously destructive shapes. Aliases, variables, scripts,
 * encodings, other interpreters and non-shell tools pass it. It can only deny or stay neutral; it never approves.
 * Event and argument errors stay neutral (fail-open), so a broken hook does not stop every command of an unattended run.
 */
const MAX_COMMAND = 16384,
  MAX_INPUT = 262144;
const norm = p => {
  const r = resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
const inside = (root, path) => {
  const r = norm(root),
    p = norm(path);
  return p === r || p.startsWith(r.endsWith('/') ? r : r + '/');
};
const base = word =>
  word
    .replaceAll('\\', '/')
    .split('/')
    .pop()
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/, '');

/** Splits a command line into simple commands of unquoted words. Unquoted ; & | newlines, parentheses, braces and backticks end a command; > and >> become their own word. Best effort for bash, PowerShell and cmd, not a shell parser. */
export function shellSegments(line) {
  const segments = [];
  let words = [],
    word = '',
    started = false,
    quote = null;
  const push = () => {
    if (started) {
      words.push(word);
      word = '';
      started = false;
    }
  };
  const cut = () => {
    push();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '$' && line[i + 1] === '{') {
      const end = line.indexOf('}', i);
      if (end > i) {
        word += line.slice(i, end + 1);
        started = true;
        i = end;
        continue;
      }
    }
    if (ch === '>') {
      if (started && /^\d+$/.test(word)) {
        word = '';
        started = false;
      }
      push();
      let op = '>';
      if (line[i + 1] === '>') {
        op = '>>';
        i++;
      }
      if (line[i + 1] === '&') {
        i++;
        while (/[\d-]/.test(line[i + 1] ?? '')) i++;
        continue;
      }
      words.push(op);
      continue;
    }
    if (ch === '\n' || ch === '\r' || ';&|(){}`'.includes(ch)) {
      cut();
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      push();
      continue;
    }
    word += ch;
    started = true;
  }
  cut();
  return segments;
}

const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'builtin', 'nohup', 'time', 'exec', 'nice']);
/** The program a simple command runs, after environment assignments and wrappers such as sudo or env. */
function program(words) {
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue;
    const name = base(w);
    if (WRAPPERS.has(name)) {
      while (words[i + 1]?.startsWith('-')) i++;
      continue;
    }
    return { name, args: words.slice(i + 1) };
  }
  return null;
}

/** git push with --force, -f (also inside a short-option cluster), --force-with-lease or a +refspec. */
export function forcePush({ name, args }) {
  if (name !== 'git') return null;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i])) i++;
    i++;
  }
  if (args[i] !== 'push') return null;
  const rest = args.slice(i + 1);
  const forced = rest.some(
    a => /^--force(?:-w[a-z-]*)?(?:=.*)?$/.test(a) || /^-[A-Za-z]*f[A-Za-z]*$/.test(a) || /^\+[^+]/.test(a),
  );
  return forced ? 'force push (git push --force, -f, --force-with-lease or a +refspec rewrites remote history)' : null;
}

const PS_REMOVE = new Set(['remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir']);
const PS_PATH = /^-(?:path|literalpath|lp|pspath|p|pa|pat)$/i,
  PS_VALUE = /^-(?:filter|include|exclude|credential|stream)$/i;
const RECURSE = /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?::\$true)?$/i;
/** Is this delete target the working directory, the project root, its .git folder, a home or environment folder, or outside the project? */
function broadTarget(target, { cwd, root }) {
  const t = target.trim();
  if (!t) return false;
  if (/^(?:\.|\.[\\/]|\*|\.\*|\*\.\*|\.[\\/]\*|\.[\\/]\.\*)$/.test(t)) return true;
  if (/^(?:~|\$\{?HOME\b|\$env:|%[A-Za-z_]+%)/i.test(t)) return true;
  // Other variables cannot be evaluated here; they are not denied.
  if (t.startsWith('$')) return false;
  // A drive-letter or UNC path names another volume or host, not a project folder. Off Windows it would resolve as a
  // relative name, so it is denied by shape on every platform (PowerShell runs on Linux and macOS too).
  if (process.platform !== 'win32' && /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\)/.test(t)) return true;
  let path = t.replaceAll('\\', '/');
  if (process.platform === 'win32') path = path.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:');
  const glob = path.search(/[*?[]/);
  if (glob >= 0) {
    const cut = path.lastIndexOf('/', glob);
    path = cut < 0 ? '.' : cut === 0 ? '/' : path.slice(0, cut);
  }
  const full = resolve(cwd, path);
  if (!inside(root, full) || norm(full) === norm(root)) return true;
  return norm(full) === norm(join(root, '.git'));
}
/** Recursive rm, Remove-Item -Recurse (and its aliases) or rd/rmdir/del /s on a broad target. */
export function recursiveDelete({ name, args }, context) {
  let recursive = false;
  const targets = [];
  if (name === 'rm') {
    let options = true;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (options && a === '--') {
        options = false;
        continue;
      }
      if (options && (a === '--recursive' || (/^-[dfiIrRv]+$/.test(a) && /[rR]/.test(a)) || RECURSE.test(a))) {
        recursive = true;
        continue;
      }
      if (options && PS_PATH.test(a)) {
        if (args[i + 1] !== undefined) targets.push(args[++i]);
        continue;
      }
      if (options && a.startsWith('-')) continue;
      targets.push(a);
    }
  } else if (PS_REMOVE.has(name)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (RECURSE.test(a) || /^\/s$/i.test(a)) {
        recursive = true;
        continue;
      }
      if (PS_PATH.test(a)) {
        if (args[i + 1] !== undefined) targets.push(...args[++i].split(','));
        continue;
      }
      if (PS_VALUE.test(a)) {
        i++;
        continue;
      }
      if (a.startsWith('-') || /^\/[A-Za-z]$/.test(a)) continue;
      targets.push(...a.split(','));
    }
  } else return null;
  if (!recursive) return null;
  const hit = targets.find(t => broadTarget(t, context));
  return hit === undefined
    ? null
    : 'recursive delete of a broad target (' +
        hit.slice(0, 120) +
        ': the working directory, the project root or its .git folder, a home or environment folder, or a path outside the project)';
}

/** Credential files by name: .env files (not .env.example and similar templates), private keys, SSH keys, credentials.json, .npmrc, .pypirc, .netrc, .git-credentials and ~/.aws/credentials. */
export function credentialFile(target) {
  const path = String(target).trim().replaceAll('\\', '/'),
    name = path.split('/').pop().toLowerCase();
  if (/^\.env(?:\..+)?$/.test(name)) return !/\.(?:example|sample|template|dist|defaults?)$/.test(name);
  if (/\.(?:pem|key|p12|pfx)$/.test(name)) return true;
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/.test(name)) return true;
  if (['credentials.json', '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials'].includes(name)) return true;
  return name === 'credentials' && /(?:^|\/)\.aws\/credentials$/i.test(path);
}
const WRITE_ANY = new Set(['tee', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni']);
const WRITE_DESTINATION = new Set(['cp', 'mv', 'install', 'ln', 'copy-item', 'copy', 'cpi', 'move-item', 'move', 'mi']);
/** Redirection, tee, cp/mv destinations or PowerShell content cmdlets that write a credential file, and npm config set of an auth token. */
export function credentialWrite(words, { name, args } = {}) {
  for (let i = 0; i < words.length - 1; i++)
    if ((words[i] === '>' || words[i] === '>>') && credentialFile(words[i + 1]))
      return 'write to a credential file (' + words[i + 1].slice(0, 120) + ')';
  if (!name) return null;
  let hit;
  if (WRITE_ANY.has(name)) hit = args.find(a => !a.startsWith('-') && credentialFile(a));
  else if (WRITE_DESTINATION.has(name)) {
    const named = args.findIndex(a => /^-(?:destination|dest|d)$/i.test(a));
    const positional = args.filter(
      (a, i) =>
        !a.startsWith('-') &&
        !/^\/[A-Za-z]$/.test(a) &&
        !(i > 0 && /^-(?:destination|dest|d|path|literalpath)$/i.test(args[i - 1])),
    );
    const destination = named >= 0 ? args[named + 1] : positional.at(-1);
    if (destination !== undefined && positional.length + (named >= 0 ? 1 : 0) >= 2 && credentialFile(destination))
      hit = destination;
  } else if (
    ['npm', 'pnpm', 'yarn'].includes(name) &&
    ['config', 'set'].includes(args[0]) &&
    args.some(a => /_authtoken|_auth\b|_password/i.test(a))
  )
    hit = '.npmrc auth token';
  return hit === undefined ? null : 'write to a credential file (' + hit.slice(0, 120) + ')';
}

const FETCH = '(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)',
  SHELL = '(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|iex|invoke-expression|cmd)';
const PIPE_TO_SHELL = [
  new RegExp(
    '(?:^|[^\\w.-])' +
      FETCH +
      '(?:\\.exe)?(?![\\w-])[^;&\\n]*\\|\\s*(?:sudo\\s+(?:-\\S+\\s+)*)?(?:\\S*[\\\\/])?' +
      SHELL +
      '(?:\\.exe)?(?![\\w.-])',
    'i',
  ),
  /(?:^|[^\w-])(?:iex|invoke-expression)(?![\w-])[^;\n]*?(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|curl|wget)(?![\w-])/i,
  /(?:^|[^\w-])(?:sh|bash|zsh|dash|ksh|eval)(?![\w-])[^;&|\n]*\$\(\s*(?:curl|wget)(?![\w-])/i,
  /(?:^|[^\w.-])(?:sh|bash|zsh|dash|ksh|source|\.)\s+<\(\s*(?:curl|wget)(?![\w-])/i,
];
/** A download piped or substituted into a shell: curl|wget … | sh, iex (iwr …), bash <(curl …), sh -c "$(curl …)". */
export function pipeToShell(line) {
  return PIPE_TO_SHELL.some(r => r.test(line))
    ? 'download executed by a shell (curl/wget/iwr piped or substituted into sh, bash, PowerShell or iex)'
    : null;
}

/** Pure classifier: a short reason when the command line matches a guarded shape, otherwise null. */
export function destructiveReason(command, { cwd, root } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND) return null;
  if (typeof root !== 'string' || !isAbsolute(root)) return null;
  const context = { root, cwd: typeof cwd === 'string' && cwd ? resolve(root, cwd) : root };
  const piped = pipeToShell(command);
  if (piped) return piped;
  for (const words of shellSegments(command)) {
    const run = program(words);
    const reason = (run && (forcePush(run) || recursiveDelete(run, context))) || credentialWrite(words, run ?? {});
    if (reason) return reason;
  }
  return null;
}

export const guardDenyReason = why =>
  (
    'CHALKO destructive-command guard (opt-in tripwire, not a sandbox) blocked this command: ' +
    why +
    '. Do not work around it; if the step is really needed, leave it for a person and say so in your final answer.'
  ).slice(0, 800);

/** Extracts {command,cwd} from a shell tool event, or null for any other event or tool. */
export function guardToolCommand(harness, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const str = v => (typeof v === 'string' && v.length <= MAX_COMMAND ? v : null);
  if (harness === 'antigravity') {
    const call = input.toolCall;
    if (call?.name !== 'run_command' || !call.args || typeof call.args !== 'object') return null;
    const ws = Array.isArray(input.workspacePaths)
      ? input.workspacePaths.find(p => typeof p === 'string' && isAbsolute(p))
      : null;
    return { command: str(call.args.CommandLine), cwd: str(call.args.Cwd) || ws || null };
  }
  if (
    input.hook_event_name !== 'PreToolUse' ||
    !(harness === 'claude' ? ['Bash', 'PowerShell'] : ['Bash']).includes(input.tool_name)
  )
    return null;
  let command = input.tool_input?.command;
  if (Array.isArray(command)) {
    if (!command.every(a => typeof a === 'string')) return null;
    const [shell, flag, script, ...rest] = command;
    command =
      !rest.length &&
      /^(?:ba|z)?sh$|^(?:powershell|pwsh)(?:\.exe)?$/i.test(String(shell).split(/[\\/]/).pop()) &&
      ['-c', '-lc', '-Command'].includes(flag)
        ? script
        : command.join(' ');
  }
  return { command: str(command), cwd: str(input.cwd) };
}

/** Exact stdout per harness: a documented PreToolUse deny, or the neutral answer that leaves the normal permission policy in charge. */
export function formatGuard(harness, reason = null) {
  // {decision:'allow'} is the permit hook's existing neutral answer (Antigravity's normal policy decides), not an approval; approval is auto_approve.
  if (harness === 'antigravity') return reason ? { decision: 'deny', reason } : { decision: 'allow' };
  if (!reason || !HARNESSES.includes(harness)) return {};
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  };
}

export function parseGuardArguments(argv) {
  const out = { harness: null, root: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i],
      value = () => {
        const v = argv[++i];
        if (v === undefined || v.startsWith('--')) throw Error('Missing option value: ' + arg);
        return v;
      };
    if (arg === '--harness') {
      if (out.harness) throw Error('Duplicate --harness');
      out.harness = value();
      if (!HARNESSES.includes(out.harness)) throw Error('Guard harness must be claude, codex or antigravity');
    } else if (arg === '--root') {
      if (out.root) throw Error('Duplicate --root');
      out.root = resolve(value());
    } else throw Error('Unknown guard option: ' + arg);
  }
  if (!out.harness || !out.root) throw Error('Guard needs --harness and --root');
  return out;
}
const outerHarness = argv => {
  const h = argv[argv.indexOf('--harness') + 1];
  return argv.includes('--harness') && HARNESSES.includes(h) ? h : null;
};

/** Resolves the event's working directory and returns the deny reason, if any. Shared by `chalko guard` and the Antigravity permit hook. */
export async function guardDecision(tool, root) {
  let cwd = root;
  if (tool?.cwd) {
    cwd = resolve(root, tool.cwd);
    try {
      cwd = await realpath(cwd);
    } catch {}
  }
  return destructiveReason(tool?.command, { cwd, root });
}
export async function logGuardDenial(root, harness, why, command) {
  await gateLog(root, {
    kind: 'guard',
    harness,
    decision: 'deny',
    reason: why.slice(0, 200),
    command: String(command ?? '').slice(0, 200),
  });
  try {
    await writeFile(join(root, '.chalko/.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  } catch {}
}

/** PreToolUse entry for Claude Code and Codex: one JSON object on stdout. It denies or stays neutral, never approves; errors stay neutral. */
export async function guardCommand(argv, { stdin = process.stdin, readTimeoutMs = 5000 } = {}) {
  let harness = null,
    root = null;
  try {
    const parsed = parseGuardArguments(argv);
    harness = parsed.harness;
    root = await realpath(parsed.root);
    const input = await readBoundedJson(stdin, { maxBytes: MAX_INPUT, timeoutMs: readTimeoutMs });
    const tool = guardToolCommand(harness, input);
    if (!tool?.command) return formatGuard(harness);
    const why = await guardDecision(tool, root);
    if (!why) return formatGuard(harness);
    await logGuardDenial(root, harness, why, tool.command);
    return formatGuard(harness, guardDenyReason(why));
  } catch (error) {
    harness ??= outerHarness(argv);
    if (root)
      await gateLog(root, { kind: 'guard', harness, decision: 'neutral', error: String(error?.message).slice(0, 300) });
    return formatGuard(harness);
  }
}
export const guardFailure = argv => formatGuard(outerHarness(argv));
