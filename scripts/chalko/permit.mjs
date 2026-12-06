import { readFile, writeFile, lstat, realpath, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve, isAbsolute } from 'node:path';
import { readBoundedJson, gateLog, HARNESSES } from './gate.mjs';
import { resolveHostProgram } from './host-program.mjs';
import { guardDecision, logGuardDenial, formatGuard, guardDenyReason } from './guard.mjs';

/** Read-only Git subcommands the permit hook may approve. Global options (-c, -C, --git-dir …) are never accepted. */
export const READ_ONLY_GIT = Object.freeze(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files']);
const MAX_COMMAND = 4096,
  MAX_CHECKS = 32,
  MAX_INPUT = 262144;
const SAFE_ARG = /^[A-Za-z0-9_.\/@+=:,-]+$/;
// Options that write files, run external programs, leave the repository or redirect Git itself.
// Git accepts unambiguous abbreviations of long options (--outp=FILE), so any prefix of these names is refused as well.
const DENY_OPTIONS = [
  'output',
  'ext-diff',
  'textconv',
  'no-index',
  'exec',
  'upload-pack',
  'receive-pack',
  'git-dir',
  'work-tree',
  'namespace',
  'super-prefix',
  'config-env',
  'paginate',
  'open-files-in-pager',
  'contents',
  'run',
  'hook',
  'editor',
];
const deniedOption = text => {
  if (!text.startsWith('--')) return false;
  const name = text.slice(2).split('=')[0];
  return DENY_OPTIONS.some(d => d.startsWith(name));
};
const outsidePath = text =>
  text.startsWith('/') ||
  text.startsWith('~') ||
  text.startsWith('@') ||
  /^[A-Za-z]:/.test(text) ||
  text.split('/').includes('..');
const PATH_LIKE = new Set(['diff', 'log', 'show']);
// Git parses section-line keys and quoted subsection names. Inspect its parsed keys without following includes.
const UNSAFE_SECTION = /^(?:alias|include|includeif|difftool|mergetool|sequence|pager)\./i;
const UNSAFE_KEY =
  /(?:^|\.)(?:fsmonitor|pager|external|textconv|hookspath|sshcommand|askpass|editor|program|cmd|command|helper|driver|tool|gitproxy|attributesfile|excludesfile|worktree|clean|smudge|process|update)$/i;
const GIT_OVERRIDES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_EXTERNAL_DIFF',
];
const MAX_CONFIG = 262144;
const execute = promisify(execFile);
const norm = p => {
  const r = resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
const within = (root, path) => {
  const r = norm(root),
    p = norm(path);
  return p === r || p.startsWith(r + '/');
};

/** Project check command lines the hook may approve: required, unblocked, run from the project root, plain arguments only. */
export function checkCommandLines(checks = [], root) {
  const out = [];
  for (const c of checks) {
    if (
      !c ||
      c.required === false ||
      c.blockedReason ||
      !Array.isArray(c.command) ||
      !c.command.length ||
      c.command.length > 16
    )
      continue;
    if (c.cwd !== undefined && c.cwd !== null && (!root || norm(c.cwd) !== norm(root))) continue;
    if (!c.command.every(a => typeof a === 'string' && a.length <= 256 && SAFE_ARG.test(a) && !a.startsWith('~')))
      continue;
    out.push(c.command.join(' '));
  }
  return [...new Set(out)].slice(0, MAX_CHECKS);
}

/** Splits a command line into chained segments of tokens. Returns null for anything that is not a plain, fully quoted sequence: substitutions, variables, redirections, pipes, background jobs, globs, escapes or control characters. */
export function parseCommandLine(line) {
  if (typeof line !== 'string' || !line.trim() || line.length > MAX_COMMAND || /[^\x20-\x7e]/.test(line)) return null;
  const segments = [];
  let tokens = [],
    token = '',
    quoted = false,
    started = false,
    quote = null;
  const push = () => {
    if (started) {
      tokens.push({ text: token, quoted });
      token = '';
      quoted = false;
      started = false;
    }
  };
  const cut = () => {
    push();
    if (!tokens.length) return false;
    segments.push(tokens);
    tokens = [];
    return true;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (/[`$"'\\!]/.test(ch)) return null;
      token += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      started = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      push();
      continue;
    }
    if (ch === ';') {
      if (!cut()) return null;
      continue;
    }
    if ((ch === '&' || ch === '|') && line[i + 1] === ch) {
      if (!cut()) return null;
      i++;
      continue;
    }
    if (/[`$()<>|&!{}\[\]*?#\\]/.test(ch)) return null;
    token += ch;
    started = true;
  }
  if (quote) return null;
  push();
  if (!tokens.length) return null;
  segments.push(tokens);
  return segments;
}

function gitArgumentsSafe(sub, args) {
  let paths = false;
  for (const { text, quoted } of args) {
    if (!text || /[=:]~/.test(text)) return false;
    if (!quoted && /[*?]/.test(text)) return false;
    if (text.includes('%') && !/^--(?:format|pretty|date)=/.test(text)) return false;
    if (!paths && text === '--') {
      paths = true;
      continue;
    }
    if (!paths && text.startsWith('-')) {
      if (!/^-{1,2}[A-Za-z0-9][A-Za-z0-9-]*(?:=.*)?$/.test(text) || deniedOption(text)) return false;
      if (PATH_LIKE.has(sub) && /^-[A-Za-z0-9]*[oO]/.test(text) && !text.startsWith('--')) return false;
      const value = text.includes('=') ? text.slice(text.indexOf('=') + 1) : '';
      if (value && outsidePath(value)) return false;
      continue;
    }
    if (outsidePath(text)) return false;
  }
  return true;
}

/** Pure decision for one command line. Approves only when every chained segment is an exact project check or a read-only Git command with safe arguments. */
export function decidePermit({ command, cwd, root, checks = [], gitConfigSafe = false, rootEntries = [] }) {
  const no = reason => ({ allow: false, reason });
  if (typeof root !== 'string' || !isAbsolute(root)) return no('no project root');
  const segments = parseCommandLine(command);
  if (!segments) return no('not a plain command line');
  // cmd.exe searches the current directory before PATH: a project file such as git.bat or node.cmd would run instead of the real program.
  const names = rootEntries.map(n => String(n).toLowerCase());
  for (const tokens of segments) {
    const p = tokens[0].text.toLowerCase().replace(/\.exe$/, '');
    if (names.some(n => n === p || n.startsWith(p + '.'))) return no('program name shadowed by a project file: ' + p);
  }
  // Checks are relative to the root and a nested repository would bring its own unchecked Git config, so only the root qualifies.
  if (norm(cwd ?? root) !== norm(root)) return no('working directory is not the project root');
  const allowed = new Set(checks),
    kinds = [];
  for (const tokens of segments) {
    const words = tokens.map(t => t.text),
      line = words.join(' ');
    if (tokens.every(t => !t.quoted) && allowed.has(line)) {
      kinds.push('check');
      continue;
    }
    if (/^git(?:\.exe)?$/i.test(words[0]) && !tokens[0].quoted) {
      const sub = words[1];
      if (!READ_ONLY_GIT.includes(sub) || tokens[1].quoted)
        return no('git ' + (sub ?? '') + ' is not on the read-only list');
      if (!gitArgumentsSafe(sub, tokens.slice(2))) return no('unsafe git argument');
      if (!gitConfigSafe) return no('repository Git config can run programs or could not be read');
      kinds.push('git ' + sub);
      continue;
    }
    return no('segment not allowlisted: ' + line.slice(0, 120));
  }
  return { allow: true, reason: 'CHALKO permit: ' + kinds.join(', ') };
}

/** Read project-local Git config without evaluating includes or commands. Missing or unreadable config fails closed. */
export async function gitConfigSafe(root) {
  try {
    if (GIT_OVERRIDES.some(key => process.env[key]) || (process.env.GIT_PAGER && process.env.GIT_PAGER !== 'cat'))
      return false;
    const dotGit = join(root, '.git'),
      info = await lstat(dotGit);
    let dir = dotGit;
    if (info.isFile()) {
      if (info.size > MAX_CONFIG) return false;
      const pointer = /^gitdir:[ \t]+([^\r\n\0]+)\r?\n?$/.exec(await readFile(dotGit, 'utf8'));
      if (!pointer) return false;
      dir = resolve(root, pointer[1]);
    } else if (!info.isDirectory()) return false;
    if (!(await lstat(dir)).isDirectory()) return false;
    let common = dir;
    const pointer = join(dir, 'commondir');
    try {
      const meta = await lstat(pointer);
      if (!meta.isFile() || meta.size > MAX_CONFIG) return false;
      const target = (await readFile(pointer, 'utf8')).trim();
      if (!target || /[\r\n\0]/.test(target)) return false;
      common = resolve(dir, target);
      if (!(await lstat(common)).isDirectory()) return false;
    } catch (error) {
      if (error.code !== 'ENOENT' || common !== dir) return false;
    }
    const git = await resolveHostProgram('git', { cwd: root });
    for (const folder of new Set([common, dir]))
      for (const name of ['config', 'config.worktree']) {
        const file = join(folder, name);
        let meta;
        try {
          meta = await lstat(file);
        } catch (error) {
          if (error.code !== 'ENOENT' || (folder === common && name === 'config')) return false;
          continue;
        }
        if (!meta.isFile() || meta.size > MAX_CONFIG) return false;
        const { stdout } = await execute(
          git,
          ['config', '--no-includes', '--file', file, '--name-only', '--list', '--null'],
          {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: MAX_CONFIG,
            timeout: 3000,
            windowsHide: true,
          },
        );
        if (stdout.split('\0').some(key => UNSAFE_SECTION.test(key) || UNSAFE_KEY.test(key))) return false;
      }
    return true;
  } catch {
    return false;
  }
}

/** Extracts {command,cwd,workspaces} from a harness tool event, or null when the event is not a shell command. */
export function toolCommand(harness, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const str = v => (typeof v === 'string' && v.length <= MAX_COMMAND ? v : null);
  if (harness === 'antigravity') {
    const call = input.toolCall;
    if (call?.name !== 'run_command' || !call.args || typeof call.args !== 'object') return null;
    const ws = Array.isArray(input.workspacePaths)
      ? input.workspacePaths.filter(p => typeof p === 'string' && isAbsolute(p)).slice(0, 64)
      : [];
    return { command: str(call.args.CommandLine), cwd: str(call.args.Cwd) || null, workspaces: ws };
  }
  if (harness === 'claude') {
    if (input.hook_event_name !== 'PreToolUse' || !['Bash', 'PowerShell'].includes(input.tool_name)) return null;
    return { command: str(input.tool_input?.command), cwd: str(input.cwd), workspaces: [] };
  }
  if (input.hook_event_name !== 'PermissionRequest' || input.tool_name !== 'Bash') return null;
  let command = input.tool_input?.command;
  if (Array.isArray(command)) {
    if (!command.every(a => typeof a === 'string')) return null;
    const [shell, flag, script, ...rest] = command;
    if (
      !rest.length &&
      /^(?:ba|z)?sh$|^(?:powershell|pwsh)(?:\.exe)?$/i.test(String(shell).split(/[\\/]/).pop()) &&
      ['-c', '-lc', '-Command'].includes(flag)
    )
      command = script;
    else command = command.every(a => SAFE_ARG.test(a)) ? command.join(' ') : null;
  }
  return { command: str(command), cwd: str(input.cwd), workspaces: [] };
}

/** Exact stdout per harness. Neutral output leaves the harness's normal permission policy in charge. */
/** Reason shown to an Antigravity agent whose command the permit hook denies, so it switches to file tools instead of ending. */
export const denyReason = checks =>
  (
    'CHALKO allows only read-only Git and the project checks' +
    (checks.length ? ' (' + checks.join('; ') + ')' : '') +
    ' as shell commands in this project. Read, list and search files with the file tools instead; if another command is really needed, say so in your final answer.'
  ).slice(0, 800);
export function formatPermit(harness, { allow = false, reason = '' } = {}, { denyUnlisted = false, checks = [] } = {}) {
  if (harness === 'antigravity')
    return allow
      ? { decision: 'auto_approve', reason }
      : denyUnlisted
        ? { decision: 'deny', reason: denyReason(checks) }
        : { decision: 'allow' };
  if (!allow) return {};
  if (harness === 'claude')
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: reason,
      },
    };
  if (harness === 'codex')
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
  return {};
}

export function parsePermitArguments(argv) {
  const out = { harness: null, root: null, checks: [], denyUnlisted: false, guardDestructive: false };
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
      if (!HARNESSES.includes(out.harness)) throw Error('Permit harness must be claude, codex or antigravity');
    } else if (arg === '--root') {
      if (out.root) throw Error('Duplicate --root');
      out.root = resolve(value());
    } else if (arg === '--check') {
      const v = value(),
        words = v.split(' ');
      if (!words.every(w => SAFE_ARG.test(w) && !w.startsWith('~')) || out.checks.length >= MAX_CHECKS)
        throw Error('Unsupported check command: ' + v);
      out.checks.push(v);
    } else if (arg === '--deny-unlisted') out.denyUnlisted = true;
    else if (arg === '--guard-destructive') out.guardDestructive = true;
    else throw Error('Unknown permit option: ' + arg);
  }
  if (!out.harness || !out.root) throw Error('Permit needs --harness and --root');
  return out;
}

/** Recover only the outer harness and explicit deny mode when the rest of the hook envelope cannot be parsed. */
export function permitFailure(argv) {
  const at = argv.indexOf('--harness'),
    harness = at < 0 ? null : argv[at + 1];
  if (harness === 'antigravity' && argv.includes('--deny-unlisted'))
    return {
      decision: 'deny',
      reason: 'CHALKO could not verify this command. Inspect the hook configuration or event before retrying.',
    };
  return formatPermit(harness);
}

/** PreToolUse/PermissionRequest entry: one JSON object on stdout. Errors never approve commands. */
export async function permitCommand(argv, { stdin = process.stdin, readTimeoutMs = 5000, deps = {} } = {}) {
  let harness = null,
    root = null;
  try {
    const parsed = parsePermitArguments(argv);
    harness = parsed.harness;
    root = await realpath(parsed.root);
    const input = await readBoundedJson(stdin, { maxBytes: MAX_INPUT, timeoutMs: readTimeoutMs });
    const tool = toolCommand(harness, input);
    if (!tool) {
      const name = input?.toolCall?.name;
      return harness === 'antigravity' && typeof name === 'string' && name && name !== 'run_command'
        ? formatPermit(harness)
        : permitFailure(argv);
    }
    if (tool.workspaces.length && !tool.workspaces.some(w => within(root, w))) return formatPermit(harness);
    // Opt-in destructive-command guard (Antigravity has one PreToolUse hook): its denial precedes any approval or neutral answer.
    if (parsed.guardDestructive && harness === 'antigravity') {
      const why = await guardDecision({ command: tool.command, cwd: tool.cwd ?? tool.workspaces[0] ?? null }, root);
      if (why) {
        await logGuardDenial(root, harness, why, tool.command);
        return formatGuard(harness, guardDenyReason(why));
      }
    }
    const policy = { denyUnlisted: parsed.denyUnlisted, checks: parsed.checks };
    let cwd = tool.cwd ?? tool.workspaces[0] ?? null;
    // An installed --root is an allowlist scope, not evidence of the tool's actual working directory.
    if (!cwd) return formatPermit(harness, {}, policy);
    if (cwd) {
      try {
        cwd = await realpath(resolve(root, cwd));
      } catch {
        return formatPermit(harness, {}, policy);
      }
    }
    const segments = parseCommandLine(tool.command),
      needsGit = !!segments?.some(t => /^git(?:\.exe)?$/i.test(t[0].text));
    const decision = decidePermit({
      command: tool.command,
      cwd,
      root,
      checks: parsed.checks,
      gitConfigSafe: needsGit ? await (deps.gitConfigSafe ?? gitConfigSafe)(root) : false,
      rootEntries: await readdir(root),
    });
    await gateLog(root, {
      kind: 'permit',
      harness,
      decision: decision.allow ? 'approve' : policy.denyUnlisted && harness === 'antigravity' ? 'deny' : 'neutral',
      reason: decision.reason.slice(0, 200),
      command: String(tool.command ?? '').slice(0, 200),
    });
    // The log can be the first .chalko file; keep it out of the agent's `git add -A`.
    try {
      await writeFile(join(root, '.chalko/.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
    } catch {}
    return formatPermit(harness, decision, policy);
  } catch (error) {
    const response = permitFailure(argv);
    if (root)
      await gateLog(root, {
        kind: 'permit',
        harness,
        decision: response.decision === 'deny' ? 'deny' : 'neutral',
        error: String(error?.message).slice(0, 300),
      });
    return response;
  }
}
