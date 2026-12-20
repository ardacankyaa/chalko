// install-hooks: writes the Stop and prompt hooks for each harness, pins chalko.config.json and, for Claude Code, adds exact
// allow rules for the trusted checks. Only Chalko's own entries are added, replaced or removed; everything else in the
// harness files is kept as it was.
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discover } from '../project/discovery.mjs';
import { atomicWrite } from '../platform/atomic-write.mjs';
import { configFingerprint, INSTALL_RECORD } from '../state/config-pin.mjs';
import { openProjectState } from '../state/store.mjs';
import { DEFAULTS } from '../gate/options.mjs';
import { HARNESSES } from '../gate/protocol.mjs';

export const HOOK_FILES = Object.freeze({
  claude: '.claude/settings.local.json',
  codex: '.codex/hooks.json',
  antigravity: '.agents/hooks.json',
});
export const ANTIGRAVITY_GROUP = 'chalko-gate';
// Files that 1.x kept in the project. 2.0 keeps permission ownership in the state store and has no Antigravity permit hook.
const LEGACY_PERMISSION_RECORD = '.chalko/installed-permissions.json';
const LEGACY_PROJECT_FILES = ['.chalko/antigravity-permissions.json'];

const CLI = fileURLToPath(new URL('../../bin/chalko.mjs', import.meta.url));
const PROMPT_TIMEOUT_SECONDS = 30;
const MAX_ALLOWED_CHECKS = 32;
const SAFE_ARG = /^[A-Za-z0-9_./@+=:,-]+$/;
const PLAIN = /^[A-Za-z0-9_.:/@+-]+$/;

// Every hook 1.x or 2.0 installed runs `<node> <...>/chalko.mjs <gate|guard|permit> --harness ...`, the CLI file being
// scripts/chalko.mjs in 1.x and bin/chalko.mjs in 2.0.
const OWNED = /chalko\.mjs["']?\s+(?:gate|guard|permit)\s+--harness\s/;
const WINDOWS_ENCODED =
  /^[A-Za-z0-9_.:/@+-]+\/powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]{1,65536})$/i;
const ENCODED_SCRIPT =
  /^& '(?:[^']|'')+' '(?:[^']|'')*\/chalko\.mjs' '(?:gate|guard|permit)' '--harness' 'antigravity'(?: '--deny-unlisted')? '--args' '[A-Za-z0-9_-]+'\nexit \$LASTEXITCODE$/;

/** True for a hook command that Chalko wrote, in any version. */
export function isChalkoCommand(command) {
  if (typeof command !== 'string') return false;
  if (OWNED.test(command)) return true;
  const encoded = WINDOWS_ENCODED.exec(command)?.[1];
  return Boolean(encoded) && ENCODED_SCRIPT.test(Buffer.from(encoded, 'base64').toString('utf16le'));
}

const slash = path => path.replaceAll('\\', '/');

/** Double quotes work in bash, cmd and PowerShell; characters those shells expand inside quotes are refused. */
export function quoteArgument(value) {
  if (typeof value !== 'string' || !value || /["`$%!\r\n\0]/.test(value))
    throw Error('Unsupported character in hook path: ' + value);
  return PLAIN.test(value) ? value : '"' + value + '"';
}

/** Gate arguments for the installed hook. Defaults are left out, so the command only changes when an option does. */
export function gateArguments(options = {}) {
  const args = [];
  if (options.reviewer) {
    args.push('--agent', options.reviewer.agent);
    if (options.reviewer.model) args.push('--model', options.reviewer.model);
    if (options.reviewer.effort) args.push('--effort', options.reviewer.effort);
  }
  if (options.visualReviewer) {
    args.push('--visual-agent', options.visualReviewer.agent);
    if (options.visualReviewer.model) args.push('--visual-model', options.visualReviewer.model);
    if (options.visualReviewer.effort) args.push('--visual-effort', options.visualReviewer.effort);
  }
  for (const [flag, key] of [
    ['--max-rounds', 'maxRounds'],
    ['--max-calls', 'maxCalls'],
    ['--max-minutes', 'maxMinutes'],
  ])
    if (options[key] !== undefined && options[key] !== DEFAULTS[key]) args.push(flag, String(options[key]));
  if (options.trustChecks) args.push('--trust-checks');
  if (options.reportPreexisting) args.push('--report-preexisting');
  if (options.requireTests === false) args.push('--allow-untested');
  return args;
}

// Hook commands are built for the platform the harness runs on, which tests set explicitly: its path rules decide, not the host's.
const pathsFor = platform => (platform === 'win32' ? win32 : posix);

function launcher(node, cli, platform = process.platform) {
  const { isAbsolute } = pathsFor(platform);
  if (!isAbsolute(node) || !isAbsolute(cli)) throw Error('Hooks need absolute Node and CLI paths');
  return [slash(node), slash(cli)];
}

// Windows Antigravity splits quoted arguments even though the command passes through cmd.exe. Paths that need quoting go
// through an encoded PowerShell command, whose single-quoted literals keep the exact paths.
function antigravityCommand(node, cli, args, { platform = process.platform, env = process.env } = {}) {
  const paths = launcher(node, cli, platform);
  const rest = ['gate', '--harness', 'antigravity', '--args', Buffer.from(JSON.stringify(args)).toString('base64url')];
  const direct = [...paths.map(quoteArgument), ...rest].join(' ');
  if (platform !== 'win32' || paths.every(path => PLAIN.test(path))) return direct;
  const systemRoot = env.SystemRoot ?? env.WINDIR ?? '';
  const powershell = slash(win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  if (!win32.isAbsolute(systemRoot) || !PLAIN.test(powershell))
    throw Error('The Antigravity hook needs the Windows PowerShell path for paths that need quoting');
  const literal = value => "'" + value.replace(/['‘-‛]/g, mark => mark + mark) + "'";
  const script = '& ' + [...paths, ...rest].map(literal).join(' ') + '\nexit $LASTEXITCODE';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return [powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded].join(' ');
}

/**
 * The hook command lines for one harness: the Stop gate and, for Claude Code and Codex, the prompt snapshot.
 * @param {{ harness: string, root: string, options?: Record<string, any>, cli?: string, node?: string, platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv }} request platform defaults to this machine's
 */
export function hookCommands({ harness, root, options = {}, cli = CLI, node = process.execPath, platform, env }) {
  if (harness === 'antigravity')
    return {
      stop: antigravityCommand(node, cli, ['--root', slash(root), ...gateArguments(options)], { platform, env }),
      prompt: null,
    };
  const base = [
    ...launcher(node, cli, platform).map(quoteArgument),
    'gate',
    '--harness',
    harness,
    '--root',
    quoteArgument(slash(root)),
  ];
  // The snapshot hook carries no gate options, so its bytes, and the trust Codex gave it, survive an option change.
  return { stop: [...base, ...gateArguments(options)].join(' '), prompt: [...base, '--prompt-snapshot'].join(' ') };
}

export const stopTimeout = options => (options.maxMinutes ?? DEFAULTS.maxMinutes) * 60 + 120;

function withoutChalko(groups) {
  let changed = false;
  const out = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
      out.push(group);
      continue;
    }
    const kept = group.hooks.filter(hook => !isChalkoCommand(hook?.command));
    if (kept.length === group.hooks.length) out.push(group);
    else {
      changed = true;
      if (kept.length) out.push({ ...group, hooks: kept });
    }
  }
  return { groups: out, changed };
}

/**
 * Pure merge of one harness file. Every Chalko entry, under any event and from any version, is removed first; then the new
 * entries are added. A second install therefore never leaves an old or duplicate Chalko hook.
 */
export function applyHooks(harness, data, entries) {
  const next = structuredClone(data ?? {});
  if (!next || typeof next !== 'object' || Array.isArray(next))
    throw Error(HOOK_FILES[harness] + ' must contain a JSON object');
  if (harness === 'antigravity') {
    if (entries) next[ANTIGRAVITY_GROUP] = { Stop: [entries.stop] };
    else delete next[ANTIGRAVITY_GROUP];
    return next;
  }
  if (next.hooks !== undefined && (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)))
    throw Error(HOOK_FILES[harness] + ' has a non-object "hooks" field');
  const hooks = next.hooks ?? {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const { groups: kept, changed } = withoutChalko(groups);
    if (!changed) continue;
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (entries)
    for (const [event, entry] of [
      ['Stop', entries.stop],
      ['UserPromptSubmit', entries.prompt],
    ]) {
      if (!entry) continue;
      if (hooks[event] !== undefined && !Array.isArray(hooks[event]))
        throw Error(HOOK_FILES[harness] + ' has a non-array hooks.' + event + ' field');
      hooks[event] = [...(hooks[event] ?? []), { hooks: [entry] }];
    }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/** Exact allow rules for the trusted checks. Prefix rules such as Bash(npm *) would allow far more than the check. */
export const claudeAllowRules = lines => lines.flatMap(line => ['Bash(' + line + ')', 'PowerShell(' + line + ')']);

/** Pure merge of permissions.allow: adds missing rules and removes only rules Chalko recorded as its own and no longer wants. */
export function applyAllowRules(data, { desired = [], recorded = [] } = {}) {
  const next = structuredClone(data ?? {});
  if (
    next.permissions !== undefined &&
    (!next.permissions || typeof next.permissions !== 'object' || Array.isArray(next.permissions))
  )
    throw Error(HOOK_FILES.claude + ' has a non-object "permissions" field');
  const before = next.permissions?.allow ?? [];
  if (!Array.isArray(before)) throw Error(HOOK_FILES.claude + ' has a non-array permissions.allow field');
  const want = new Set(desired);
  const mine = new Set(recorded);
  const present = new Set(before);
  const allow = [
    ...before.filter(rule => want.has(rule) || !mine.has(rule)),
    ...desired.filter(rule => !present.has(rule)),
  ];
  // A rule the user had before Chalko wanted it stays the user's: uninstall must not remove it.
  const owned = desired.filter(rule => !present.has(rule) || mine.has(rule));
  if (JSON.stringify(allow) === JSON.stringify(before)) return { data: next, owned };
  next.permissions ??= {};
  if (allow.length) next.permissions.allow = allow;
  else delete next.permissions.allow;
  if (!Object.keys(next.permissions).length) delete next.permissions;
  return { data: next, owned };
}

/** Codex allow rules run the command outside the sandbox and match by prefix, so they are printed for the user, never written. */
export const codexRuleSuggestion = lines =>
  lines
    .map(
      line =>
        'prefix_rule(pattern = ' +
        JSON.stringify(line.split(' ')) +
        ', decision = "allow", justification = "Chalko check")',
    )
    .join('\n');

const samePath = (a, b) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

/** Command lines of the required checks that run in the project root and contain only plain arguments. */
export function trustedCheckLines(checks, root) {
  const lines = checks
    .filter(
      check =>
        check?.required !== false &&
        !check.blockedReason &&
        !check.coverageGap &&
        Array.isArray(check.command) &&
        check.command.length > 0 &&
        check.command.length <= 16 &&
        (!check.cwd || samePath(check.cwd, root)) &&
        check.command.every(
          arg => typeof arg === 'string' && arg.length <= 256 && SAFE_ARG.test(arg) && !arg.startsWith('~'),
        ),
    )
    .map(check => check.command.join(' '));
  return [...new Set(lines)].slice(0, MAX_ALLOWED_CHECKS);
}

/** Every existing part of the path below the project must be a real folder: a link would send the write outside it. */
async function projectFile(root, file) {
  let current = root;
  const parts = file.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (info.isSymbolicLink()) throw Error('Refusing a link on the hook path: ' + current);
    if (index < parts.length - 1 && !info.isDirectory()) throw Error('Not a folder: ' + current);
    if (index === parts.length - 1 && !info.isFile()) throw Error('Not a file: ' + current);
  }
  return join(root, ...parts);
}

async function readText(path, maxBytes = 1024 * 1024) {
  try {
    if ((await lstat(path)).size > maxBytes) throw Error('Refusing an oversized file: ' + path);
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function parseJson(text, file) {
  if (text === null || !text.trim()) return {};
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw Error(file + ' is not valid JSON; fix it first. No files were changed.');
  }
}

async function legacyOwnedRules(root) {
  const data = parseJson(await readText(await projectFile(root, LEGACY_PERMISSION_RECORD)), LEGACY_PERMISSION_RECORD);
  return Array.isArray(data.claude) ? data.claude.filter(rule => typeof rule === 'string') : [];
}

/**
 * Works out every change without writing anything.
 * @param {{ root: string, harnesses: string[], options?: Record<string, any>, uninstall?: boolean, cli?: string, node?: string,
 *   env?: Record<string, any>, discoverProject?: Function }} input
 */
export async function planInstall({
  root,
  harnesses,
  options = {},
  uninstall = false,
  cli = CLI,
  node = process.execPath,
  env = process.env,
  discoverProject = discover,
}) {
  if (!harnesses.length || harnesses.some(harness => !HARNESSES.includes(harness)))
    throw Error('Harness must be one of ' + HARNESSES.join(', ') + ' or all');
  const target = await realpath(root);
  const state = await openProjectState(target, { env });
  const record = (await state.read(INSTALL_RECORD)) ?? {};
  const recorded = [...new Set([...(record.claudeAllow ?? []), ...(await legacyOwnedRules(target))])];
  const lines =
    uninstall || !options.trustChecks ? [] : trustedCheckLines((await discoverProject(target)).checks, target);
  const changes = [];
  let claudeAllow = recorded;
  for (const harness of harnesses) {
    const file = HOOK_FILES[harness];
    const path = await projectFile(target, file);
    const before = await readText(path);
    const data = parseJson(before, file);
    if (
      harness === 'codex' &&
      !uninstall &&
      /^\s*\[\[?\s*hooks(?:\s*[.\]])/m.test((await readText(join(target, '.codex/config.toml'))) ?? '')
    )
      throw Error(
        '.codex/config.toml already defines [hooks]; Codex expects one hook layer. Move them to .codex/hooks.json first.',
      );
    let entries = null;
    if (!uninstall) {
      const commands = hookCommands({ harness, root: target, options, cli, node, env });
      const entry = (command, timeout) =>
        command && { type: 'command', command, ...(harness === 'codex' ? { commandWindows: command } : {}), timeout };
      entries = {
        stop: entry(commands.stop, stopTimeout(options)),
        prompt: entry(commands.prompt, PROMPT_TIMEOUT_SECONDS),
      };
    }
    let next = applyHooks(harness, data, entries);
    if (harness === 'claude') {
      const merged = applyAllowRules(next, { desired: claudeAllowRules(lines), recorded });
      next = merged.data;
      claudeAllow = merged.owned;
    }
    const changed = JSON.stringify(next) !== JSON.stringify(data) || (before === null && !uninstall);
    // A file holding nothing but Chalko's entries is removed on uninstall instead of being left as "{}".
    const remove = uninstall && changed && !Object.keys(next).length;
    changes.push({
      harness,
      file,
      path,
      action: !changed
        ? 'unchanged'
        : remove
          ? 'removed'
          : uninstall
            ? 'updated'
            : before === null
              ? 'created'
              : 'updated',
      content: remove ? null : JSON.stringify(next, null, 2) + '\n',
    });
  }
  return {
    root: target,
    uninstall,
    lines,
    changes,
    recorded,
    claudeAllow: harnesses.includes('claude') ? claudeAllow : recorded,
    codexRules: !uninstall && harnesses.includes('codex') && lines.length ? codexRuleSuggestion(lines) : null,
    state,
  };
}

function commandsIn(value, found = []) {
  if (Array.isArray(value)) for (const item of value) commandsIn(item, found);
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value))
      if ((key === 'command' || key === 'commandWindows') && typeof item === 'string') found.push(item);
      else commandsIn(item, found);
  return found;
}

const PLAIN_CLI = /(?:"([^"]*chalko\.mjs)"|(\S*chalko\.mjs))\s+(gate|guard|permit)\s+--harness\s/;
const ENCODED_CLI = /'((?:[^']|'')*\/chalko\.mjs)' '(gate|guard|permit)'/;

/** The CLI file and subcommand a Chalko hook command runs, or null for another command. */
export function chalkoInvocation(command) {
  if (!isChalkoCommand(command)) return null;
  const encoded = WINDOWS_ENCODED.exec(command)?.[1];
  if (encoded) {
    const match = ENCODED_CLI.exec(Buffer.from(encoded, 'base64').toString('utf16le'));
    return match && { cli: match[1].replaceAll("''", "'"), action: match[2] };
  }
  const match = PLAIN_CLI.exec(command);
  return match && { cli: match[1] ?? match[2], action: match[3] };
}

/** Every Chalko hook in the project's hook files, with the harness it belongs to. */
export async function chalkoHooks(root) {
  const found = [];
  for (const [harness, file] of Object.entries(HOOK_FILES)) {
    let data;
    try {
      data = JSON.parse(((await readText(await projectFile(root, file))) ?? '{}').replace(/^\uFEFF/, '') || '{}');
    } catch {
      continue;
    }
    for (const command of commandsIn(data)) {
      const invocation = chalkoInvocation(command);
      if (invocation) found.push({ harness, file, ...invocation });
    }
  }
  return found;
}

/** The harnesses whose hook file in the project holds a Chalko hook. */
export async function installedHarnesses(root) {
  const found = [];
  for (const [harness, file] of Object.entries(HOOK_FILES)) {
    let data;
    try {
      data = JSON.parse(((await readText(await projectFile(root, file))) ?? '{}').replace(/^\uFEFF/, '') || '{}');
    } catch {
      continue;
    }
    if (data?.[ANTIGRAVITY_GROUP] || commandsIn(data).some(isChalkoCommand)) found.push(harness);
  }
  return found;
}

/**
 * Plans and, unless dryRun, applies the install or uninstall.
 * @param {Parameters<typeof planInstall>[0] & { dryRun?: boolean }} input
 */
export async function installHooks({ dryRun = false, ...input }) {
  const plan = await planInstall(input);
  const { root, state, changes, uninstall } = plan;
  if (!dryRun) {
    // Record the union of old and new rules first, so an interrupted install never leaves rules uninstall cannot identify.
    const previous = (await state.read(INSTALL_RECORD)) ?? {};
    await state.write(INSTALL_RECORD, {
      ...previous,
      schema: 1,
      claudeAllow: [...new Set([...plan.recorded, ...plan.claudeAllow])],
    });
    for (const change of changes.filter(item => item.action !== 'unchanged')) {
      // Check again right before writing: a part of the path may have been replaced since planning.
      await mkdir(dirname(change.path), { recursive: true });
      await projectFile(root, change.file);
      const folder = relative(root, await realpath(dirname(change.path)));
      if (folder.startsWith('..') || isAbsolute(folder) || folder.split(sep)[0] === '..')
        throw Error('Hook folder resolves outside the project: ' + change.file);
      if (change.content === null) await rm(change.path, { force: true });
      else await atomicWrite(change.path, change.content, { mode: 0o644 });
    }
    for (const file of [LEGACY_PERMISSION_RECORD, ...LEGACY_PROJECT_FILES])
      await rm(await projectFile(root, file), { force: true });
    // The pin and the rule ownership stay while any harness still has a Chalko hook.
    if (uninstall && !(await installedHarnesses(root)).length) await state.remove(INSTALL_RECORD);
    else if (uninstall) await state.write(INSTALL_RECORD, { ...previous, schema: 1, claudeAllow: plan.claudeAllow });
    else
      await state.write(INSTALL_RECORD, {
        schema: 1,
        config: await configFingerprint(root),
        pinnedAt: new Date().toISOString(),
        claudeAllow: plan.claudeAllow,
        reviewers: [input.options?.reviewer?.agent, input.options?.visualReviewer?.agent].filter(Boolean),
      });
  }
  return {
    root,
    dryRun,
    uninstall,
    checks: plan.lines,
    changes: changes.map(({ path: _path, content, ...change }) => (dryRun ? { ...change, content } : change)),
    codexRules: plan.codexRules,
  };
}
