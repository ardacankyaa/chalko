import { readFile, writeFile, lstat, stat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite as writeAtomic } from '../lib/atomic-write.mjs';
import {
  prepareProcessLaunch,
  registerManagedProcess,
  terminateProcessTree,
  processLaunchTimedOut,
} from './process.mjs';
import { parseHookCommand, normalizeComparePath, readSafeHookJson, extractHarnessHookEntries } from './worktree.mjs';
import {
  parseGateArguments,
  HARNESSES,
  GATE_DEFAULTS,
  sessionHead,
  gatePolicy,
  adaptiveCallBudget,
  recordInstalledPolicy,
} from './gate.mjs';
import {
  assertTaskPolicy,
  readPolicy,
  privateDirectory,
  INLINE_BUDGET,
  buildReviewJobs,
  reviewBudgetPlan,
  normalizeExecutionAdapter,
  resolveExecutionOptions,
  readTaskSnapshot,
  statusReport,
} from './harness.mjs';
import { reviewCriteriaFiles } from './context.mjs';
import {
  checkSecondReviewer,
  routingPreview,
  secondReviewProfile,
  visualReviewerOptions,
} from './execution-options.mjs';
import { withSecondOpinions } from './review-planner.mjs';
import { inspectValidationProtection } from '../../src/project/protection.mjs';
import { inspectRepository, testScriptCoverage, unrunTestScripts } from '../../src/project/repository.mjs';
import { checkCommandLines } from './permit.mjs';
import { inspectClaudeVersion } from './provider-preflight.mjs';
import { builtInUiCheck, discoverUiTarget, parseUiConfig } from './ui-check.mjs';
import { readProductJourneys } from './product-journeys.mjs';
import { plannedVisualViews } from './discovery.mjs';
import { gateRoundLimit } from './gate-protocol.mjs';
import { isVisualShorthand, expandVisualShorthand, visualPolicy } from './visual-phase.mjs';
import { scanRepositorySecurity, builtInSecurityCheck } from './security-scan.mjs';
import { sanitizeReportText, sanitizeScanReportField, sanitizeJsonStrings } from './scan-sanitize.mjs';
import { chalkoCommand, quoteHintArg } from './command-hint.mjs';
import { evaluateAdapterContract, supportMatrix, SUPPORTED_RUNTIME_ADAPTERS } from '../../src/adapter-contract.mjs';
export { unrunTestScripts };

export const HOOK_FILES = Object.freeze({
  claude: '.claude/settings.local.json',
  codex: '.codex/hooks.json',
  antigravity: '.agents/hooks.json',
});
export const ANTIGRAVITY_GROUP = 'chalko-gate';
const LEGACY_ANTIGRAVITY_GROUP = 'vyrun-gate';
const CLI = fileURLToPath(new URL('../chalko.mjs', import.meta.url));
const MARKER = /(?:chalko|vyrun)\.mjs["']?\s+gate\s+--harness\s/;
export const isGateCommand = command => ownsCommand(command, MARKER, 'gate');
const slash = p => p.replaceAll('\\', '/');
/** Double quotes work for bash, cmd and PowerShell arguments; characters those shells expand inside quotes are refused. */
export function quoteArgument(value) {
  if (typeof value !== 'string' || !value || /["`$%!\r\n\0]/.test(value))
    throw Error('Unsupported character in hook path: ' + value);
  return /^[A-Za-z0-9_.:\/@+-]+$/.test(value) ? value : '"' + value + '"';
}
// Windows Antigravity splits quoted arguments, even though the command itself passes through cmd.exe.
const PLAIN = /^[A-Za-z0-9_.:\/@+-]+$/;
const WINDOWS_ENCODED =
  /^[A-Za-z0-9_.:\/@+-]+\/powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]{1,65536})$/i;
function ownsCommand(command, marker, subcommand) {
  if (typeof command !== 'string') return false;
  if (marker.test(command)) return true;
  const encoded = WINDOWS_ENCODED.exec(command)?.[1];
  if (!encoded) return false;
  const script = Buffer.from(encoded, 'base64').toString('utf16le');
  return new RegExp(
    "^& '(?:[^']|'')+' '(?:[^']|'')*/(?:chalko|vyrun)\\.mjs' '" +
      subcommand +
      "' '--harness' 'antigravity'(?: '--deny-unlisted')? '--args' '[A-Za-z0-9_-]+'\\nexit \\$LASTEXITCODE$",
  ).test(script);
}
function hookPaths(node, cli) {
  if (!isAbsolute(node) || !isAbsolute(cli)) throw Error('CHALKO hook requires absolute Node and CLI paths');
  return [slash(node), slash(cli)];
}
function antigravityCommand(node, cli, command, args, { denyUnlisted = false } = {}) {
  const paths = hookPaths(node, cli);
  const rest = [
    command,
    '--harness',
    'antigravity',
    ...(denyUnlisted ? ['--deny-unlisted'] : []),
    '--args',
    Buffer.from(JSON.stringify(args), 'utf8').toString('base64url'),
  ];
  const direct = [...paths.map(quoteArgument), ...rest].join(' ');
  if (process.platform !== 'win32') return direct;
  const bounded = command => {
    if (command.length > 8000)
      throw Error('Antigravity hook exceeds the Windows command limit. Reduce the number of pre-approved checks.');
    return command;
  };
  if (paths.every(path => PLAIN.test(path))) return bounded(direct);
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? '';
  const powershell = slash(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  if (!isAbsolute(systemRoot) || !PLAIN.test(powershell))
    throw Error('Antigravity hook needs the absolute Windows PowerShell path for paths that require quoting');
  // Only plain launcher tokens are exposed to cmd.exe. Single-quoted PowerShell literals preserve the exact native paths.
  const literal = value => "'" + value.replace(/['\u2018-\u201b]/g, mark => mark + mark) + "'";
  const script = '& ' + [...paths, ...rest].map(literal).join(' ') + '\nexit $LASTEXITCODE';
  return bounded(
    [
      powershell,
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ].join(' '),
  );
}
function gateOptionArgs(options) {
  const args = [];
  if (options.adapter) args.push('--agent', options.adapter);
  if (options.checksOnly) args.push('--checks-only');
  if (options.focusedReview) args.push('--focused-review');
  if (options.trustChecks) args.push('--trust-checks');
  if (options.requireInstallPin) args.push('--require-install-pin');
  if (options.verifyFindings) args.push('--verify-findings');
  if (options.reportPreexisting) args.push('--report-preexisting');
  if (options.requireTests === false) args.push('--allow-untested');
  for (const [flag, key] of [
    ['--max-rounds', 'maxRounds'],
    ['--max-calls', 'maxAgentCalls'],
    ['--max-minutes', 'maxMinutes'],
    ['--max-agent-tokens', 'maxAgentTokens'],
  ])
    if (options[key] !== undefined) args.push(flag, String(options[key]));
  if (options.model) args.push('--model', options.model);
  if (options.effort) args.push('--effort', options.effort);
  if (options.visualReviewAdapter) args.push('--visual-agent', options.visualReviewAdapter);
  const visualModel = options.visualModel ?? options.visualReviewModels?.standard?.model,
    visualEffort = options.visualEffort ?? options.visualReviewModels?.standard?.effort;
  if (visualModel) args.push('--visual-model', visualModel);
  if (visualEffort) args.push('--visual-effort', visualEffort);
  return args;
}
export function gateHookCommand({ harness, root, options = {}, cli = CLI, node = process.execPath }) {
  if (harness === 'antigravity')
    // Antigravity reports no usage, so a host-token budget (--max-agent-tokens) applies to the Claude and Codex hooks only.
    return antigravityCommand(node, cli, 'gate', [
      '--root',
      slash(root),
      ...gateOptionArgs({ ...options, maxAgentTokens: undefined }),
    ]);
  return [
    ...hookPaths(node, cli).map(quoteArgument),
    'gate',
    '--harness',
    harness,
    '--root',
    quoteArgument(slash(root)),
    ...gateOptionArgs(options),
  ].join(' ');
}
/** Legacy suggestion file from earlier installs; removed on every install/uninstall now that the permit hook replaces it. */
export const ANTIGRAVITY_SUGGESTION = '.chalko/antigravity-permissions.json',
  PERMISSION_RECORD = '.chalko/installed-permissions.json';
const LEGACY_ANTIGRAVITY_SUGGESTION = '.vyrun/antigravity-permissions.json',
  LEGACY_PERMISSION_RECORD = '.vyrun/installed-permissions.json';
const PERMIT_MARKER = /(?:chalko|vyrun)\.mjs["']?\s+permit\s+--harness\s/,
  PERMIT_TIMEOUT = 15,
  PROMPT_EVIDENCE_TIMEOUT = 120;
export const isPermitCommand = command => ownsCommand(command, PERMIT_MARKER, 'permit');
const GUARD_MARKER = /(?:chalko|vyrun)\.mjs["']?\s+guard\s+--harness\s/;
/** Owns only the opt-in destructive-command guard (install-hooks --guard-destructive) for Claude Code and Codex. */
export const isGuardCommand = command => ownsCommand(command, GUARD_MARKER, 'guard');
/** PreToolUse matcher per harness: Claude Code shell tools, Codex Bash. */
export const GUARD_MATCHER = Object.freeze({ claude: 'Bash|PowerShell', codex: 'Bash' });
/** Byte-stable PreToolUse guard command; it carries no options. Antigravity gets the guard inside its single permit hook instead. */
export function guardHookCommand({ harness, root, cli = CLI, node = process.execPath }) {
  if (!GUARD_MATCHER[harness])
    throw Error(
      'The destructive-command guard hook is for Claude Code and Codex; Antigravity runs it inside the permit hook',
    );
  return [
    ...hookPaths(node, cli).map(quoteArgument),
    'guard',
    '--harness',
    harness,
    '--root',
    quoteArgument(slash(root)),
  ].join(' ');
}
/** Byte-stable for the same project, checks and checkout: Antigravity runs it for every run_command; it approves only exact checks and read-only Git. */
// Headless agy ends a run without the Stop hook when a command falls to its default policy, but keeps going after a hook denial
// with a reason. The permit hook therefore denies unlisted commands with a reason unless --ask-unlisted.
export function permitHookCommand({ harness, root, checks = [], cli = CLI, node = process.execPath, options = {} }) {
  if (harness === 'antigravity')
    return antigravityCommand(
      node,
      cli,
      'permit',
      [
        '--root',
        slash(root),
        ...checks.flatMap(line => ['--check', line]),
        ...(options.guardDestructive ? ['--guard-destructive'] : []),
      ],
      { denyUnlisted: !options.askUnlisted },
    );
  const args = [
    ...hookPaths(node, cli).map(quoteArgument),
    'permit',
    '--harness',
    harness,
    '--root',
    quoteArgument(slash(root)),
  ];
  for (const line of checks) args.push('--check', quoteArgument(line));
  return args.join(' ');
}
/** Exact Claude Code allow rules for the trusted project checks. Read-only Git is already in Claude Code's built-in read-only set; prefix rules such as Bash(git diff *) would also match --output=FILE, so none are added. */
export function claudeAllowRules(lines = []) {
  return lines.flatMap(l => ['Bash(' + l + ')', 'PowerShell(' + l + ')']);
}
/** Pure merge of permissions.allow: adds desired rules that are missing, removes only rules CHALKO recorded as its own and no longer wants. Returns the rules CHALKO owns afterwards. */
export function applyAllowRules(data, { desired = [], recorded = [] } = {}) {
  const next = JSON.parse(JSON.stringify(data ?? {}));
  if (
    next.permissions !== undefined &&
    (!next.permissions || typeof next.permissions !== 'object' || Array.isArray(next.permissions))
  )
    throw Error(HOOK_FILES.claude + ' has a non-object "permissions" field');
  const before = next.permissions?.allow ?? [];
  if (!Array.isArray(before)) throw Error(HOOK_FILES.claude + ' has a non-array permissions.allow field');
  const want = new Set(desired),
    mine = new Set(recorded),
    present = new Set(before);
  const allow = [...before.filter(r => want.has(r) || !mine.has(r)), ...desired.filter(r => !present.has(r))];
  const owned = desired.filter(r => !present.has(r) || mine.has(r));
  if (JSON.stringify(allow) === JSON.stringify(before)) return { data: next, owned };
  next.permissions ??= {};
  if (allow.length) next.permissions.allow = allow;
  else delete next.permissions.allow;
  if (!Object.keys(next.permissions).length) delete next.permissions;
  return { data: next, owned };
}
// A lost ownership record would leave CHALKO rules that uninstall can no longer identify, so anything but "absent" stops the install.
async function readRecord(root) {
  for (const recordFile of [PERMISSION_RECORD, LEGACY_PERMISSION_RECORD]) {
    const path = join(root, recordFile);
    let text;
    try {
      text = await readHookFile(await projectFile(root, recordFile));
    } catch (error) {
      throw Error(
        'Cannot read ' +
          recordFile +
          ' (' +
          String(error.message).slice(0, 160) +
          '); inspect or remove it. No hook files were changed.',
      );
    }
    if (text === null) continue;
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw Error(
        'Cannot read ' +
          recordFile +
          ' (' +
          String(error.message).slice(0, 160) +
          '); inspect or remove it. No hook files were changed.',
      );
    }
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      (data.claude !== undefined && (!Array.isArray(data.claude) || data.claude.some(r => typeof r !== 'string')))
    )
      throw Error('Malformed ' + recordFile + ' at ' + path + '; inspect or remove it. No hook files were changed.');
    return data;
  }
  return {};
}
const within = (root, path) => {
  const r = relative(root, path);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + '\\') && !r.startsWith('../'));
};
/** Every existing component between the project root and a hook file must be a real directory: a junction or symlink would redirect writes outside the project. */
async function projectFile(root, file) {
  const parts = file.split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (info.isSymbolicLink()) throw Error('Refusing a symbolic link or junction on the hook path: ' + current);
    if (i < parts.length - 1 && !info.isDirectory()) throw Error('Hook path component is not a directory: ' + current);
  }
  return join(root, file);
}
const stringList = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : []);
/** Codex "allow" rules run the command outside the sandbox and match by prefix, so CHALKO prints them for the user to decide and never writes them. */
export function codexRuleSuggestion(lines = []) {
  return lines
    .map(
      l =>
        'prefix_rule(pattern = ' +
        JSON.stringify(l.split(' ')) +
        ', decision = "allow", justification = "CHALKO required check")',
    )
    .join('\n');
}
async function projectChecks(root) {
  const [policy, manifest] = await Promise.all([readPolicy(root), inspectRepository(root)]);
  return readinessChecks(root, policy, manifest, false);
}
async function readinessChecks(root, policy, manifest, includeBlocked) {
  const checks = [...manifest.checks];
  for (const c of policy.checks ?? []) {
    const i = checks.findIndex(x => x.id === c.id);
    if (i < 0) checks.push(c);
    else checks[i] = c;
  }
  // The gate adds the built-in rendered UI check during discovery; pre-approving it lets the agent verify a UI fix before it stops.
  let builtIn = await builtInUiCheck({ root, checks }, policy);
  // A project with no page yet that declares visualReview gets its page from the agent; the gate will add the check then, so approve it now.
  const ui = policy.ui === false ? false : parseUiConfig(policy.ui);
  if (
    !builtIn &&
    ui !== false &&
    isVisualShorthand(policy.visualReview) &&
    (await discoverUiTarget(root, ui)).reason === 'no root index.html and no ui config'
  ) {
    builtIn = await builtInUiCheck({ root, checks }, { ...policy, ui: { ...ui, routes: ui?.routes ?? ['/'] } });
  }
  if (builtIn && (includeBlocked || !builtIn.blockedReason)) checks.push(builtIn);
  const builtInSec = builtInSecurityCheck({ root, checks }, policy);
  if (builtInSec) checks.push(builtInSec);
  return checks;
}
/** Read-only: what CHALKO will and will not check in this project (CLI by default, or Stop hook policy with entry='gate'). */
export async function projectReadiness(
  root,
  { options = {}, lines = [], harness = null, clientMode = null, entry = 'cli', inspectVersion } = {},
) {
  if (!['cli', 'gate'].includes(entry)) throw Error('Invalid preflight entry mode: ' + entry);
  if (entry === 'gate') options = defaultHookReviewOptions(options);
  const [policy, manifest, head] = await Promise.all([readPolicy(root), inspectRepository(root), sessionHead(root)]);
  manifest.criteriaFiles = reviewCriteriaFiles(manifest, policy.criteriaFiles ?? []);
  const checks = await readinessChecks(root, policy, manifest, true);
  const projectUI = checks.find(c => c.id === 'runtime-ui');
  const uiConfig = parseUiConfig(policy.ui);
  const target = projectUI ? { kind: 'project check', reason: projectUI.id } : await discoverUiTarget(root, uiConfig);
  let visualReview = null;
  if (policy.visualReview !== undefined) {
    if (isVisualShorthand(policy.visualReview)) {
      const polish = policy.visualReview.polish;
      const journeys = polish ? await readProductJourneys(root) : await readProductJourneys(root).catch(() => []);
      const views = await plannedVisualViews(manifest, target, uiConfig, journeys, polish);
      if (views.length)
        visualReview = visualPolicy(
          expandVisualShorthand(policy.visualReview, {
            packet: '.chalko/captures/chalko-ui.json',
            views,
          }),
        );
    } else visualReview = visualPolicy(policy.visualReview);
  }
  const browser = checks.find(c => c.id === 'chalko:ui' && c.builtIn)?.blockedReason ?? null;
  const bytes = manifest.files.reduce((n, f) => n + (manifest.fileSizes?.[f] ?? 0), 0),
    frontend = manifest.stack.some(s => /frontend|next|react|vue|svelte/i.test(s));
  const required = checks.filter(c => c.required !== false),
    approved = new Set(lines);
  const rows = required.map(c => ({
    id: c.id,
    command: c.command,
    blocked: c.blockedReason ?? null,
    preapproved: approved.has((c.command ?? []).join(' ')),
  }));
  const warnings = [];
  const rawAdapter = options?.adapter ?? harness ?? 'claude';
  const normalized = normalizeExecutionAdapter(rawAdapter, clientMode ?? options?.clientMode);
  const selectedAdapter = normalized.adapter ?? 'claude';
  const selectedMode =
    normalized.clientMode ??
    (selectedAdapter === 'codex'
      ? entry === 'gate'
        ? 'codex-interactive'
        : 'codex-exec'
      : selectedAdapter === 'antigravity'
        ? 'antigravity-cli'
        : undefined);
  const adapterContract = evaluateAdapterContract({
    adapter: rawAdapter,
    clientMode: selectedMode,
    platform: process.platform,
    arch: process.arch,
    clientVersion:
      selectedAdapter === 'claude' ? await inspectClaudeVersion({ root }, { execute: inspectVersion }) : null,
    model: options?.model ?? options?.models?.standard?.model ?? null,
    effort: options?.effort ?? options?.models?.standard?.effort,
  });
  if (!options.trustChecks)
    warnings.push(
      'Without --trust-checks no check runs, including the rendered UI check, so the gate cannot reach Verified.',
    );
  if (!required.length)
    warnings.push(
      'No required checks were found; add tests (package.json scripts.test) or a checks entry in chalko.config.json.',
    );
  const htmlFiles =
    uiConfig !== false && target.kind === 'none' && !required.some(c => c.id === 'runtime-ui' || c.id === 'chalko:ui')
      ? manifest.files.filter(f => /\.html?$/i.test(f))
      : [];
  if (frontend && uiConfig !== false && !required.some(c => c.id === 'runtime-ui' || c.id === 'chalko:ui'))
    warnings.push(
      'Frontend stack detected but no rendered UI target (' +
        target.reason +
        '); the gate cannot reach Verified until ui.url and ui.start are configured in chalko.config.json.',
    );
  if (htmlFiles.length)
    warnings.push(
      'HTML file(s) found (' +
        htmlFiles.slice(0, 3).join(', ') +
        (htmlFiles.length > 3 ? ', …' : '') +
        ') but no UI check is configured (auto-discovery checks root index.html, else up to 4 root-level HTML pages); set ui.routes or ui.static in chalko.config.json, or ui: false to disable.',
    );
  if (browser) warnings.push('Rendered UI check blocked: ' + browser + (/[.!?]$/.test(browser) ? '' : '.'));
  if (!head)
    warnings.push('No Git repository with a commit: the regression-test criterion will be reported as not evaluated.');
  if (manifest.files.length > INLINE_BUDGET.files || bytes > INLINE_BUDGET.bytes)
    warnings.push(
      manifest.files.length +
        ' files / ' +
        Math.ceil(bytes / 1024) +
        ' KiB exceed the single inline review budget (' +
        INLINE_BUDGET.files +
        ' files / ' +
        INLINE_BUDGET.bytes / 1024 +
        ' KiB): reviews split into several jobs and cost more tokens per round.',
    );
  if (options.trustChecks && rows.some(r => !r.blocked && !r.preapproved))
    warnings.push(
      'Some checks cannot be pre-approved (paths with spaces or shell characters): ' +
        rows
          .filter(r => !r.blocked && !r.preapproved)
          .map(r => r.id)
          .join(', ') +
        '; the agent may be prompted or denied when it runs them itself.',
    );
  if (!adapterContract.passiveHooksSupported)
    warnings.push(adapterContract.displayName + ': ' + adapterContract.capabilities.passiveHooks.note);
  if (adapterContract.requiresSupervisorWrapper)
    warnings.push(adapterContract.displayName + ': ' + adapterContract.capabilities.supervisorWrapperRequirement.note);
  const excluded = {
    dataFiles: manifest.excludedDataFileCount ?? 0,
    dataBytes: manifest.excludedDataBytes ?? 0,
    vendoredSkills: (manifest.excludedDirectories ?? []).filter(d => d.reason === 'vendored_skill_from_skills_lock')
      .length,
    rootGitignore: manifest.rootGitignoreApplied === true,
  };
  const { unrun, covered: coveredTestScripts } = await testScriptCoverage(root, required);
  if (unrun.length)
    warnings.push(
      'Test scripts the gate does not run: ' +
        unrun.join(', ') +
        '. Tests an agent adds there do not count as checked. Add the ones that should block completion to "checks" in chalko.config.json, for example {"id":"' +
        unrun[0].replace(/[^A-Za-z0-9_-]/g, '-') +
        '","command":["npm","--ignore-scripts","run","' +
        unrun[0] +
        '"]}.',
    );
  let protection = { protectedFiles: [], checkTargets: [], roles: {}, ambiguous: [] };
  try {
    protection = await inspectValidationProtection(manifest);
  } catch (error) {
    protection = { protectedFiles: [], checkTargets: [], roles: {}, ambiguous: [], error: error.message };
    warnings.push('Validation protection inspection blocked: ' + error.message);
  }
  if (protection.ambiguous.length) {
    const listed =
      protection.ambiguous
        .slice(0, 5)
        .map(a => a.path)
        .join(', ') + (protection.ambiguous.length > 5 ? ' (+' + (protection.ambiguous.length - 5) + ' more)' : '');
    warnings.push(
      'Ambiguous co-located validation/application role for ' +
        protection.ambiguous.length +
        ' file(s) (' +
        listed +
        '): co-located test import has no non-test caller or helper marker; left editable rather than locked.',
    );
  }
  const reviewEntry = entry === 'gate' ? 'gate' : 'cli';
  let review = null,
    resolvedReviewConfig = null,
    routing,
    runnerBlocker = null;
  // Gate options carry --model/--effort as model/effort; CLI preflight options carry them as models.standard like audit/fix.
  const explicitProfile = {
    ...((options.model ?? options.models?.standard?.model) !== undefined
      ? { model: options.model ?? options.models.standard.model }
      : {}),
    ...((options.effort ?? options.models?.standard?.effort) !== undefined
      ? { effort: options.effort ?? options.models.standard.effort }
      : {}),
  };
  const explicitMaxCalls = Number.isSafeInteger(options.maxAgentCalls) ? options.maxAgentCalls : null;
  if (reviewEntry === 'gate') {
    const gateAdapter = SUPPORTED_RUNTIME_ADAPTERS.includes(selectedAdapter) ? selectedAdapter : 'claude';
    const gateHarness = HARNESSES.includes(harness)
      ? harness
      : HARNESSES.includes(gateAdapter)
        ? gateAdapter
        : 'claude';
    const gp = gatePolicy(gateHarness, {
      ...options,
      ...explicitProfile,
      ...(options.adapter ? { adapter: gateAdapter } : {}),
    });
    const visualOnly = gp.task.checksOnly && visualReview && gp.task.visualReviewAdapter;
    routing = routingPreview(visualOnly ? visualReviewerOptions(gp.task) : gp.task);
    if (!gp.task.checksOnly || visualOnly) {
      const maxRounds = gateRoundLimit(gp.maxRounds, visualReview);
      const callsPerCycle =
        explicitMaxCalls ??
        (gp.adaptiveCalls ? adaptiveCallBudget(manifest, gp.task, maxRounds) : gp.task.maxAgentCalls);
      resolvedReviewConfig = {
        checksOnly: gp.task.checksOnly,
        reviewStrategy: gp.task.reviewStrategy,
        reviewContext: gp.task.reviewContext,
        callsPerCycle,
        maxRounds,
        smokeCalls: Number.isSafeInteger(options.smokeCalls) && options.smokeCalls >= 0 ? options.smokeCalls : 0,
        improveUX: options.improveUX === true,
        mode: options.mode ?? 'audit',
      };
    }
  } else {
    const resolved = SUPPORTED_RUNTIME_ADAPTERS.includes(selectedAdapter)
      ? resolveExecutionOptions(
          { ...options, adapter: selectedAdapter, ...(selectedMode ? { clientMode: selectedMode } : {}) },
          { requireModel: false },
        )
      : {
          checksOnly: options.checksOnly === true,
          reviewStrategy: options.reviewStrategy ?? 'independent',
          reviewContext: options.reviewContext ?? 'tools',
          maxAgentCalls: options.maxAgentCalls ?? 24,
          maxIterations: options.maxIterations ?? 3,
          smokeCalls: options.smokeCalls ?? 0,
          improveUX: options.improveUX === true,
        };
    const runnerSupported = SUPPORTED_RUNTIME_ADAPTERS.includes(selectedAdapter) && adapterContract.runnerSupported;
    routing = routingPreview(
      SUPPORTED_RUNTIME_ADAPTERS.includes(selectedAdapter)
        ? resolved
        : { adapter: selectedAdapter, models: options.models },
    );
    if (runnerSupported && !resolved.checksOnly) {
      try {
        assertTaskPolicy(options.mode ?? 'audit', resolved, {
          visualReview,
          uiuxApply: visualReview?.applyOpportunities,
        });
      } catch (error) {
        runnerBlocker = error.message;
      }
    }
    if (!resolved.checksOnly) {
      resolvedReviewConfig = {
        checksOnly: false,
        reviewStrategy: resolved.reviewStrategy,
        reviewContext: resolved.reviewContext,
        callsPerCycle: resolved.maxAgentCalls,
        maxRounds: resolved.maxIterations,
        smokeCalls: resolved.smokeCalls,
        improveUX: resolved.improveUX,
        mode: options.mode ?? 'audit',
      };
    }
  }
  // An explicit --effort applies to every tier, so below the deep default (high) it also lowers architecture, repair and retries.
  const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max'],
    deepEffort = routing?.deep?.effort;
  if (
    resolvedReviewConfig &&
    ['claude', 'codex', 'antigravity-sdk'].includes(selectedAdapter) &&
    routing?.deep?.effortSource === 'explicit' &&
    !(reviewEntry === 'cli' && options.models?.deep?.effort !== undefined) &&
    EFFORT_RANK.indexOf(deepEffort) >= 0 &&
    EFFORT_RANK.indexOf(deepEffort) < EFFORT_RANK.indexOf('high')
  )
    warnings.push(
      'Explicit effort ' +
        deepEffort +
        ' applies to every tier: deep/retry tier runs at ' +
        deepEffort +
        '; ' +
        (reviewEntry === 'gate'
          ? 'the gate has no separate deep effort, so pass --effort high to escalate.'
          : 'add --deep-effort high to escalate.'),
    );
  // --second-review in the preview plans the same twins audit/fix would, so the call count it suggests includes them.
  // The Stop-hook gate plans no twins, so a gate preview with a second review is refused rather than shown without them.
  let secondReview = null;
  if (options.secondReview === true || options.secondReviewAdapter) {
    if (reviewEntry !== 'cli')
      throw Error('--second-review applies to audit and fix; the Stop-hook gate (--entry gate) plans no second review');
    const second = { ...options, adapter: selectedAdapter };
    checkSecondReviewer(second);
    secondReview = secondReviewProfile(second);
  }
  if (resolvedReviewConfig) {
    const jobs = resolvedReviewConfig.checksOnly
      ? []
      : withSecondOpinions(
          buildReviewJobs(manifest, '', {
            strategy: resolvedReviewConfig.reviewStrategy,
            reviewContext: resolvedReviewConfig.reviewContext,
          }),
          secondReview,
        );
    const deductSmokeFromMax =
      resolvedReviewConfig.smokeCalls > 0 && (reviewEntry === 'cli' || explicitMaxCalls !== null);
    const plan = reviewBudgetPlan(
      { ...manifest, visualReview },
      {
        mode: resolvedReviewConfig.mode,
        reviewStrategy: resolvedReviewConfig.reviewStrategy,
        reviewContext: resolvedReviewConfig.reviewContext,
        maxAgentCalls: explicitMaxCalls ?? resolvedReviewConfig.callsPerCycle,
        smokeCalls: resolvedReviewConfig.smokeCalls,
        deductSmokeFromMax,
        improveUX: resolvedReviewConfig.improveUX,
        maxRounds: resolvedReviewConfig.maxRounds,
        jobs,
      },
    );
    review = {
      entry: reviewEntry,
      ...(secondReview ? { secondReviewAdapter: secondReview.adapter } : {}),
      reviewStrategy: resolvedReviewConfig.reviewStrategy,
      reviewContext: resolvedReviewConfig.reviewContext,
      scopes: jobs.length,
      scopeJobs: jobs.map(j => ({ id: j.id, kind: j.kind, files: j.files, fileCount: j.files.length })),
      callsPerCycle: resolvedReviewConfig.callsPerCycle,
      ...plan,
    };
    if (review.fitsMinimumMandatory === false) {
      warnings.push(
        'Budget-scope mismatch: minimum mandatory completion needs ' +
          review.minimumMandatoryCalls +
          ' call(s) (' +
          review.scopes +
          ' review scope(s)' +
          (review.visualCalls ? ' + ' + review.visualCalls + ' visual review call(s)' : '') +
          '), exceeding remaining workflow call budget of ' +
          review.availableWorkflowCalls +
          (review.qualificationReserve ? ' after reserving ' + review.qualificationReserve + ' smoke call(s)' : '') +
          '; full completion will be refused without higher --max-calls (or opt into --partial-audit).',
      );
    } else if (review.fitsRepairRound === false) {
      warnings.push(
        'Clean full audit fits (' +
          review.minimumMandatoryCalls +
          ' minimum calls), but one fix repair round needs ' +
          review.minimumRepairRoundCalls +
          ' call(s) (' +
          review.minimumMandatoryCalls +
          ' review + reserve of ' +
          review.repairRoundReserve +
          ': ' +
          review.repairReserveFormula +
          '), above the remaining workflow call budget of ' +
          review.availableWorkflowCalls +
          '; any finding will stop at the repair reserve before a repair is dispatched.',
      );
    } else if (review.fitsEstimatedFull === false) {
      warnings.push(
        'Clean full audit fits (' +
          review.minimumMandatoryCalls +
          ' minimum calls), but estimated fix/re-verification completion needs ~' +
          review.estimatedFullCompletionCalls +
          ' total calls (including reserves), above ' +
          resolvedReviewConfig.callsPerCycle +
          ' calls.',
      );
    }
  }
  let securityPreview = null;
  try {
    const scan = await scanRepositorySecurity(root, { manifest, maxFiles: 2000 });
    securityPreview = {
      total: scan.summary.activeTotal,
      bySeverity: scan.summary.bySeverity,
      scannedFiles: scan.summary.scannedFiles,
      ...(scan.summary.limits?.length ? { limits: scan.summary.limits } : {}),
    };
    const urgent = (scan.summary.bySeverity.critical ?? 0) + (scan.summary.bySeverity.high ?? 0);
    if (urgent > 0)
      warnings.push(
        sanitizeScanReportField(
          'Static security scan found ' +
            urgent +
            ' critical/high finding(s) (critical ' +
            scan.summary.bySeverity.critical +
            ', high ' +
            scan.summary.bySeverity.high +
            '); inspect with ' +
            chalkoCommand() +
            ' scan ' +
            quoteHintArg(scan.root) +
            '.',
        ),
      );
  } catch {}
  const supportSummary = supportMatrix({ platform: process.platform, arch: process.arch }).map(entry => ({
    adapter: entry.adapter,
    clientMode: entry.clientMode,
    displayName: entry.displayName,
    primaryCategory: entry.primaryCategory,
    statusBadges: entry.statusBadges,
    requiresSupervisorWrapper: entry.requiresSupervisorWrapper,
    passiveHooksSupported: entry.passiveHooksSupported,
    installMethod: entry.installMethod,
  }));
  return {
    git: !!head,
    files: manifest.files.length,
    bytes,
    stack: manifest.stack,
    checks: rows,
    unrunTestScripts: unrun,
    ...(coveredTestScripts.length ? { coveredTestScripts } : {}),
    ui: {
      kind: target.kind,
      ...(target.framework ? { framework: target.framework } : {}),
      ...(target.reason ? { reason: target.reason } : {}),
      ...(htmlFiles.length ? { unconfiguredHtmlFiles: htmlFiles.slice(0, 10) } : {}),
    },
    browser,
    excluded,
    validationProtection: {
      protectedFiles: protection.protectedFiles,
      ambiguous: protection.ambiguous,
      ...(protection.error ? { error: protection.error } : {}),
    },
    ...(securityPreview ? { security: securityPreview } : {}),
    review,
    routing,
    adapterContract,
    supportSummary,
    warnings,
    ...(runnerBlocker ? { runnerBlocker } : {}),
  };
}
export const hookTimeout = options => (options.maxMinutes ?? GATE_DEFAULTS.maxMinutes) * 60 + 120;

function mergeOwnedHooks(groups, entry, owns, group = {}) {
  let placed = false,
    changed = false;
  const out = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
      out.push(group);
      continue;
    }
    const kept = [];
    let removed = false;
    for (const hook of group.hooks) {
      if (owns(hook?.command)) {
        removed = true;
        if (entry && !placed) {
          kept.push(entry);
          placed = true;
        }
      } else kept.push(hook);
    }
    if (removed) changed = true;
    if (removed && !kept.length) continue;
    out.push(removed ? { ...group, hooks: kept } : group);
  }
  if (entry && !placed) {
    out.push({ ...group, hooks: [entry] });
    changed = true;
  }
  return { groups: out, changed };
}
/** Pure merge: only CHALKO's own entries (the Stop gate and, for Claude and Codex, the UserPromptSubmit snapshot and the opt-in PreToolUse guard) are added, replaced or removed. */
export function applyHookEntry(harness, data, entry, permit = null, baseline = null, guard = null) {
  const next = JSON.parse(JSON.stringify(data ?? {}));
  if (!next || typeof next !== 'object' || Array.isArray(next))
    throw Error(HOOK_FILES[harness] + ' must contain a JSON object');
  if (harness === 'antigravity') {
    delete next[LEGACY_ANTIGRAVITY_GROUP];
    if (entry)
      next[ANTIGRAVITY_GROUP] = {
        ...(permit ? { PreToolUse: [{ matcher: 'run_command', hooks: [permit] }] } : {}),
        Stop: [entry],
      };
    else delete next[ANTIGRAVITY_GROUP];
    return next;
  }
  if (next.hooks !== undefined && (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)))
    throw Error(HOOK_FILES[harness] + ' has a non-object "hooks" field');
  const isBaseline = command => isGateCommand(command) && command.endsWith(' --capture-baseline');
  let changedHook = false;
  for (const [event, handler, owns, group] of [
    ['Stop', entry, command => isGateCommand(command) && !isBaseline(command)],
    ['UserPromptSubmit', baseline, isBaseline],
    ['PreToolUse', guard, isGuardCommand, { matcher: GUARD_MATCHER[harness] }],
  ]) {
    const current = next.hooks?.[event] ?? [];
    // Without the opt-in guard, a PreToolUse value CHALKO cannot read holds no guard entry to remove: leave it untouched, as before the guard existed.
    if (event === 'PreToolUse' && !handler && !Array.isArray(current)) continue;
    if (!Array.isArray(current)) throw Error(HOOK_FILES[harness] + ' has a non-array hooks.' + event + ' field');
    const { groups, changed } = mergeOwnedHooks(current, handler, owns, group);
    if (!changed) continue;
    changedHook = true;
    next.hooks ??= {};
    if (groups.length) next.hooks[event] = groups;
    else delete next.hooks[event];
  }
  if (!changedHook) return next;
  if (!Object.keys(next.hooks).length) delete next.hooks;
  return next;
}
async function readHookFile(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile() || info.size > 1048576)
      throw Error('Refusing to edit a symbolic-link, non-file or oversized hook file: ' + path);
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
async function inlineCodexHooks(root) {
  const text = await readHookFile(join(root, '.codex/config.toml'));
  return text !== null && /^\s*\[\[?\s*hooks(?:\s*[.\]])/m.test(text);
}
/** Check command lines CHALKO may pre-approve: only with --trust-checks, the same authorization the gate needs to run them. */
export async function trustedCheckLines(root, options = {}) {
  return !options.trustChecks ? [] : checkCommandLines(await projectChecks(root), root);
}
export async function planHooks({ root, harness, options = {}, uninstall = false, cli = CLI, lines: given }) {
  const plans = [],
    targets = harness === 'all' ? HARNESSES : [harness];
  if (targets.some(h => !HARNESSES.includes(h))) throw Error('Harness must be claude, codex, antigravity or all');
  const lines = uninstall ? [] : (given ?? (await trustedCheckLines(root, options))),
    record = await readRecord(root);
  for (const h of targets) {
    const path = await projectFile(root, HOOK_FILES[h]),
      before = await readHookFile(path);
    let data = {};
    if (before !== null && before.trim()) {
      try {
        data = JSON.parse(before.replace(/^\uFEFF/, ''));
      } catch {
        throw Error('Existing ' + HOOK_FILES[h] + ' is not valid JSON; fix it first. No hook files were changed.');
      }
    }
    if (h === 'codex' && !uninstall && (await inlineCodexHooks(root)))
      throw Error(
        '.codex/config.toml already defines inline [hooks]; Codex expects one hook representation per layer. Move them to .codex/hooks.json first. No hook files were changed.',
      );
    const command = uninstall
        ? null
        : gateHookCommand({ harness: h, root, options: { ...options, requireInstallPin: true }, cli }),
      timeout = hookTimeout(options);
    const entry = uninstall
      ? null
      : h === 'codex'
        ? { type: 'command', command, commandWindows: command, timeout }
        : { type: 'command', command, timeout };
    const permit =
      h === 'antigravity' && !uninstall
        ? {
            type: 'command',
            command: permitHookCommand({ harness: h, root, checks: lines, cli, options }),
            timeout: PERMIT_TIMEOUT,
          }
        : null;
    // The pre-prompt snapshot hook carries no gate options, so its bytes (and a Codex hook trust) do not change with them. Only the opt-in
    // first-round evidence flag changes it; that measurement starts a browser, so it gets a longer timeout.
    const baselineCommand =
      entry && h !== 'antigravity'
        ? gateHookCommand({ harness: h, root, cli }) +
          (options.promptEvidence ? ' --prompt-evidence' : '') +
          ' --capture-baseline'
        : null;
    const baseline = baselineCommand
      ? {
          type: 'command',
          command: baselineCommand,
          ...(h === 'codex' ? { commandWindows: baselineCommand } : {}),
          timeout: options.promptEvidence ? PROMPT_EVIDENCE_TIMEOUT : 30,
        }
      : null;
    // Opt-in destructive-command guard: a separate deny-only PreToolUse hook for Claude and Codex. Without the flag any CHALKO guard entry is removed.
    const guardCommand =
      options.guardDestructive && !uninstall && h !== 'antigravity'
        ? guardHookCommand({ harness: h, root, cli })
        : null;
    const guard = guardCommand
      ? {
          type: 'command',
          command: guardCommand,
          ...(h === 'codex' ? { commandWindows: guardCommand } : {}),
          timeout: PERMIT_TIMEOUT,
        }
      : null;
    let next = applyHookEntry(h, data, entry, permit, baseline, guard),
      allow = null;
    if (h === 'claude') {
      const merged = applyAllowRules(next, { desired: claudeAllowRules(lines), recorded: stringList(record.claude) });
      next = merged.data;
      allow = merged.owned;
    }
    const changed = JSON.stringify(next) !== JSON.stringify(data) || (before === null && !uninstall);
    // A file left with no keys after its CHALKO entries are removed holds nothing of the user's: delete it instead of writing "{}".
    const deleted =
      uninstall && changed && next && typeof next === 'object' && !Array.isArray(next) && !Object.keys(next).length;
    plans.push({
      harness: h,
      file: HOOK_FILES[h],
      path,
      command: uninstall ? null : command,
      timeout: uninstall ? null : timeout,
      ...(permit ? { permit: permit.command } : {}),
      ...(baseline ? { baseline: baseline.command } : {}),
      ...(guard ? { guard: guard.command } : {}),
      ...(allow ? { allow } : {}),
      changed,
      ...(deleted ? { deleted: true } : {}),
      action: !changed ? 'unchanged' : uninstall ? 'removed' : before === null ? 'created' : 'updated',
      content: JSON.stringify(next, null, 2) + '\n',
    });
  }
  return plans;
}
/** The gate leaves an incomplete CLI task in place and checks nothing until it is archived; say so when hooks are installed. */
export async function gateTakeoverNote(root) {
  let state;
  try {
    state = await readTaskSnapshot(root);
  } catch {
    return null;
  }
  if (!state || state.origin === 'gate') return null;
  if ((await statusReport(state)).gate.status === 'Verified') return null;
  return (
    'An incomplete CLI task is saved in this project, so the Stop hook will not check this project until that task is archived or verified. Archive it with: ' +
    chalkoCommand() +
    ' archive ' +
    quoteHintArg(root) +
    ' (its checkpoint, quota deadline and budgets stay in .chalko/history).'
  );
}
export function followUps(harnesses, { options = {}, uninstall = false, checks = [] } = {}) {
  const notes = [];
  if (uninstall)
    return [
      'CHALKO hook entries removed; existing user settings and unrelated hooks were preserved. Restart open agent sessions so they stop loading removed hooks.',
    ];
  if (harnesses.includes('claude'))
    notes.push(
      'Claude Code: nothing to approve. The Stop hook, the UserPromptSubmit snapshot hook and exact allow rules for the trusted checks are in .claude/settings.local.json (per machine, untracked), which Claude Code reloads without a restart; read-only Git is already in its built-in read-only set. Keep that file out of Git.',
    );
  if (harnesses.includes('codex'))
    notes.push(
      'Codex CLI (one time): open the project in Codex, trust the project .codex layer, then trust the CHALKO hooks (Stop and the UserPromptSubmit snapshot) in /hooks. Note: headless `codex exec` does not trigger passive .codex/hooks.json hooks and requires `chalko supervisor` wrapper for unattended quota recovery. The hook command is byte-stable, so reinstalling with the same options and Node executable keeps that trust. Review again after a command change.',
    );
  if (harnesses.includes('antigravity'))
    notes.push(
      'Antigravity: trust the workspace once and inspect the loaded .agents/hooks.json. The documented configuration and Stop contract cover CLI, App and IDE; CHALKO live observations cover CLI, while installed desktop execution remains unverified.' +
        (options.adapter ? '' : ' Without --agent, the Antigravity gate runs checks only.'),
    );
  if (harnesses.includes('antigravity'))
    notes.push(
      'Antigravity CLI: a PreToolUse permit hook auto-approves only read-only Git' +
        (checks.length ? ' and the exact trusted checks (' + checks.join('; ') + ')' : '') +
        '. ' +
        (options.askUnlisted
          ? 'Other commands use Antigravity’s permission policy.'
          : 'Other commands receive a reasoned denial.'),
    );
  if (options.guardDestructive)
    notes.push(
      'Destructive-command guard (opt-in): a best-effort tripwire, not a sandbox or security boundary. It denies force pushes, recursive deletes of broad targets, credential file writes and downloads piped to a shell when they appear plainly in a shell command; aliases, variables, scripts and file-edit tools pass it.' +
        (harnesses.includes('codex')
          ? ' Codex: trust the new PreToolUse guard hook in /hooks; an untrusted hook does not run.'
          : '') +
        (harnesses.includes('antigravity') ? ' Antigravity: the guard runs inside the permit hook.' : ''),
    );
  if (options.promptEvidence)
    notes.push(
      'First-round evidence (opt-in): before each prompt the UserPromptSubmit hook runs the built-in UI check (browser, no model call) and adds measured problems with file, selector and value to the agent’s context. It adds a few seconds per prompt; project-defined UI checks are not run there.' +
        (harnesses.includes('codex') ? ' Codex: trust the changed UserPromptSubmit hook in /hooks.' : ''),
    );
  if (!options.trustChecks)
    notes.push(
      'Repository checks will not execute and will not be pre-approved: reinstall with --trust-checks to authorize them.',
    );
  notes.push('Hooks pin the Node executable used for installation. Reinstall the hooks if that executable moves.');
  return notes;
}
async function pathExistsAsFile(target) {
  if (typeof target !== 'string' || !target || !isAbsolute(target) || /[\0\r\n]/.test(target)) return false;
  try {
    const info = await lstat(target);
    if (info.isFile()) return true;
    if (info.isSymbolicLink()) return (await stat(target)).isFile();
    return false;
  } catch {
    return false;
  }
}
async function checkCodexInlineConflict(root) {
  try {
    const path = await projectFile(root, '.codex/config.toml');
    const text = await readHookFile(path);
    return { conflict: text !== null && /^\s*\[\[?\s*hooks(?:\s*[.\]])/m.test(text), error: null };
  } catch (error) {
    return { conflict: false, error: sanitizeReportText(error.message) };
  }
}
/** Read-only static inspection of one harness hook file (or planned JSON content when contentOverride is provided). */
export async function inspectInstalledHook(root, harness, { contentOverride = null, deps = {} } = {}) {
  if (!HARNESSES.includes(harness)) throw Error('Unsupported harness: ' + harness);
  const file = HOOK_FILES[harness],
    existsCheck = deps.pathExists ?? pathExistsAsFile;
  const canonicalRoot = await realpath(resolve(root));
  const expectedRootKey = normalizeComparePath(canonicalRoot);
  const base = {
    harness,
    file,
    installed: false,
    status: 'not_installed',
    healthy: null,
    enabled: true,
    node: null,
    nodeExists: false,
    cli: null,
    cliExists: false,
    launcher: null,
    launcherExists: null,
    hookRoot: null,
    rootExists: false,
    rootMatches: false,
    movedCheckout: false,
    promptBaselinePresent: harness === 'antigravity' ? null : false,
    permitPresent: harness === 'antigravity' ? false : null,
    inlineHooksConflict: false,
    command: null,
    parsed: null,
    issues: [],
  };
  if (harness === 'codex') {
    const inline = await checkCodexInlineConflict(canonicalRoot);
    if (inline.conflict) {
      base.inlineHooksConflict = true;
      base.issues.push('.codex/config.toml defines inline [hooks], which conflicts with .codex/hooks.json.');
    } else if (inline.error) {
      base.issues.push('Unable to inspect .codex/config.toml: ' + inline.error);
    }
  }
  let data = null;
  if (contentOverride !== null) {
    try {
      data = JSON.parse(String(contentOverride).replace(/^\uFEFF/, ''));
    } catch {
      base.status = 'invalid_json';
      base.healthy = false;
      base.issues.push('Planned ' + file + ' is not valid JSON.');
      return base;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      base.status = 'invalid_json';
      base.healthy = false;
      base.issues.push('Planned ' + file + ' must contain a JSON object.');
      return base;
    }
  } else {
    const loaded = await readSafeHookJson(canonicalRoot, file);
    if (loaded.status === 'not_installed') {
      if (base.issues.length) {
        base.status = 'misconfigured';
        base.healthy = false;
      }
      return base;
    }
    if (loaded.status !== 'ok') {
      base.status = loaded.status;
      base.healthy = false;
      base.issues.push(sanitizeReportText(loaded.error || 'Failed to read ' + file));
      return base;
    }
    data = loaded.data;
  }
  const extracted = extractHarnessHookEntries(harness, data);
  if (extracted.structureError) {
    base.status = 'invalid_structure';
    base.healthy = false;
    base.issues.push(sanitizeReportText(extracted.structureError));
    return base;
  }
  const stopItem = extracted.stop[0] ?? null;
  const baselineItem = extracted.baseline[0] ?? null;
  const permitItem = extracted.permit[0] ?? null;
  if (harness !== 'antigravity') base.promptBaselinePresent = Boolean(baselineItem);
  if (harness === 'antigravity') base.permitPresent = Boolean(permitItem);
  if (!stopItem) {
    if (baselineItem || permitItem) {
      base.installed = true;
      base.status = 'missing_stop';
      base.healthy = false;
      base.issues.push('CHALKO Stop hook entry is missing in ' + file + '.');
    } else if (base.issues.length) {
      base.status = 'misconfigured';
      base.healthy = false;
    }
    return base;
  }
  base.installed = true;
  base.command = stopItem.entry.command;
  base.parsed = stopItem.parsed;
  base.enabled = stopItem.enabled !== false;
  if (!base.enabled) base.issues.push('CHALKO Stop hook is disabled in ' + file + '.');
  if (stopItem.entry.type !== 'command')
    base.issues.push('CHALKO Stop hook entry in ' + file + ' must have type "command".');
  if (
    harness === 'codex' &&
    stopItem.entry.commandWindows !== undefined &&
    stopItem.entry.commandWindows !== stopItem.entry.command
  ) {
    base.issues.push('Codex Stop hook commandWindows does not match command in ' + file + '.');
  }
  base.node = stopItem.parsed.node;
  base.cli = stopItem.parsed.cli;
  base.launcher = stopItem.parsed.launcher ?? null;
  base.hookRoot = stopItem.parsed.root ?? null;
  base.nodeExists = await existsCheck(base.node);
  if (!base.nodeExists)
    base.issues.push('Pinned Node executable does not exist on disk: ' + sanitizeReportText(String(base.node)));
  base.cliExists = await existsCheck(base.cli);
  if (!base.cliExists)
    base.issues.push('Pinned chalko.mjs CLI path does not exist on disk: ' + sanitizeReportText(String(base.cli)));
  if (stopItem.parsed.legacy)
    base.issues.push(
      'This hook was installed under the former name VYRUN and calls scripts/vyrun.mjs. Replace it with: ' +
        chalkoCommand() +
        ' install-hooks ' +
        quoteHintArg(root) +
        ' --harness ' +
        harness +
        ' (with your gate options).',
    );
  if (base.launcher) {
    base.launcherExists = await existsCheck(base.launcher);
    if (!base.launcherExists)
      base.issues.push(
        'Pinned PowerShell launcher does not exist on disk: ' + sanitizeReportText(String(base.launcher)),
      );
  }
  if (!base.hookRoot || !isAbsolute(base.hookRoot)) {
    base.issues.push('Installed Stop hook is missing an absolute --root path.');
  } else {
    let resolvedHookRoot = null;
    try {
      const rootInfo = await lstat(resolve(base.hookRoot));
      if (rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
        resolvedHookRoot = await realpath(resolve(base.hookRoot));
        base.rootExists = true;
      }
    } catch {
      base.rootExists = false;
    }
    const hookKey = normalizeComparePath(resolvedHookRoot ?? base.hookRoot);
    base.rootMatches = Boolean(base.rootExists && hookKey && expectedRootKey && hookKey === expectedRootKey);
    if (!base.rootMatches) {
      base.movedCheckout = true;
      base.issues.push(
        'Installed --root (' +
          sanitizeReportText(base.hookRoot) +
          ') does not match project path (' +
          sanitizeReportText(canonicalRoot) +
          ')' +
          (base.rootExists ? '.' : ' (target missing; checkout moved).'),
      );
    }
  }
  if (harness !== 'antigravity' && baselineItem) {
    if (!(await existsCheck(baselineItem.parsed.node)))
      base.issues.push('UserPromptSubmit hook Node executable does not exist on disk.');
    if (!(await existsCheck(baselineItem.parsed.cli)))
      base.issues.push('UserPromptSubmit hook chalko.mjs path does not exist on disk.');
    let baselineRootKey = null;
    if (baselineItem.parsed.root && isAbsolute(baselineItem.parsed.root)) {
      try {
        baselineRootKey = normalizeComparePath(await realpath(resolve(baselineItem.parsed.root)));
      } catch {}
    }
    if (!baselineRootKey || baselineRootKey !== expectedRootKey)
      base.issues.push('UserPromptSubmit hook --root does not match current project path.');
  }
  if (harness === 'antigravity' && permitItem) {
    if (permitItem.enabled === false)
      base.issues.push('Antigravity PreToolUse permit hook is disabled in ' + file + '.');
    if (!(await existsCheck(permitItem.parsed.node)))
      base.issues.push('Antigravity PreToolUse permit hook Node executable does not exist on disk.');
    if (!(await existsCheck(permitItem.parsed.cli)))
      base.issues.push('Antigravity PreToolUse permit hook chalko.mjs path does not exist on disk.');
    let permitRootKey = null;
    if (permitItem.parsed.root && isAbsolute(permitItem.parsed.root)) {
      try {
        permitRootKey = normalizeComparePath(await realpath(resolve(permitItem.parsed.root)));
      } catch {}
    }
    if (!permitRootKey || permitRootKey !== expectedRootKey)
      base.issues.push('Antigravity PreToolUse permit hook --root does not match current project path.');
  }
  base.healthy = base.issues.length === 0;
  base.status = base.healthy
    ? 'ok'
    : !base.enabled
      ? 'disabled'
      : base.movedCheckout
        ? 'moved_checkout'
        : 'misconfigured';
  return base;
}

const VERIFY_PROBE_TIMEOUT_MS = 20000,
  VERIFY_MAX_STDOUT = 262144,
  VERIFY_MAX_STDERR = 65536;
function syntheticStopPayload(harness, fixtureProject, tempBase) {
  if (harness === 'antigravity')
    return {
      conversationId: 'chalko-verify-probe',
      workspacePaths: [fixtureProject],
      fullyIdle: true,
      terminationReason: 'model_stop',
      executionNum: 1,
    };
  return {
    session_id: 'chalko-verify-probe',
    ...(harness === 'codex' ? { turn_id: 'chalko-verify-turn-1' } : {}),
    transcript_path: join(tempBase, 'transcript.jsonl'),
    cwd: fixtureProject,
    hook_event_name: 'Stop',
    stop_hook_active: false,
  };
}
function probeGateArgv({ node, cli, harness, fixtureProject }) {
  const fixtureArgs = ['--root', slash(fixtureProject), '--checks-only', '--trust-checks', '--allow-untested'];
  if (harness === 'antigravity')
    return [
      node,
      cli,
      'gate',
      '--harness',
      'antigravity',
      '--args',
      Buffer.from(JSON.stringify(fixtureArgs), 'utf8').toString('base64url'),
    ];
  return [node, cli, 'gate', '--harness', harness, ...fixtureArgs];
}
/** Executes a contained end-to-end synthetic Stop probe using the extracted Node and CLI paths against an isolated temp fixture. */
export async function runVerifyProbe({
  node,
  cli,
  harness,
  fixtureProject,
  ownerDir,
  tempBase,
  timeoutMs = VERIFY_PROBE_TIMEOUT_MS,
}) {
  const argv = probeGateArgv({ node, cli, harness, fixtureProject });
  const env = { ...process.env, CHALKO_OWNER_DATA_DIR: ownerDir };
  delete env.CHALKO_GATE_ACTIVE;
  const stdinText = JSON.stringify(syntheticStopPayload(harness, fixtureProject, tempBase));
  let launch;
  try {
    launch = await prepareProcessLaunch(argv, { timeoutMs, cwd: fixtureProject, env });
  } catch (error) {
    return { exitCode: null, stdout: '', stderr: '', timedOut: false, error: sanitizeReportText(error.message) };
  }
  const deadline = Date.now() + timeoutMs;
  return new Promise(done => {
    let stdout = '',
      stderr = '',
      outBytes = 0,
      errBytes = 0,
      settled = false,
      timedOut = false,
      errorMsg = null,
      forceTimer = null,
      child;
    const finish = exitCode => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      unregister?.();
      if (processLaunchTimedOut(child, exitCode, deadline)) {
        timedOut = true;
        errorMsg = errorMsg || 'Synthetic Stop probe timed out';
      }
      done({ exitCode, stdout, stderr, timedOut, error: errorMsg });
    };
    try {
      child = spawn(launch[0], launch.slice(1), {
        cwd: fixtureProject,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      done({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: sanitizeReportText('Probe launch failed: ' + error.message),
      });
      return;
    }
    if (!child?.stdin || !child?.stdout || !child?.stderr) {
      child?.on?.('error', () => {});
      if (Number.isInteger(child?.pid) && child.pid > 0)
        try {
          child.kill('SIGKILL');
        } catch {}
      done({ exitCode: null, stdout: '', stderr: '', timedOut: false, error: 'Probe launch missing stdio pipes' });
      return;
    }
    const unregister = registerManagedProcess(child, launch);
    const stop = why => {
      if (settled) return;
      errorMsg = errorMsg || why;
      void terminateProcessTree(child);
      forceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, 1100);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop('Synthetic Stop probe timed out');
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      if (settled) return;
      outBytes += chunk.length;
      if (outBytes > VERIFY_MAX_STDOUT) {
        stop('Synthetic Stop probe stdout exceeded limit');
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (settled) return;
      errBytes += chunk.length;
      if (errBytes <= VERIFY_MAX_STDERR) stderr += chunk.toString('utf8');
    });
    child.on('error', error => {
      errorMsg = sanitizeReportText(error.message);
      finish(null);
    });
    child.on('close', code => finish(code));
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') stop('Synthetic Stop probe stdin failed');
    });
    child.stdin.end(stdinText);
  });
}
/** Verifies installed (or planned dry-run) hooks: static config & path integrity + isolated synthetic Stop blocking probe. */
export async function verifyInstalledHooks({ root, harness = 'all', plans = null, dryRun = false, deps = {} } = {}) {
  const targetsList = harness === 'all' ? HARNESSES : [harness];
  if (targetsList.some(h => !HARNESSES.includes(h))) throw Error('Harness must be claude, codex, antigravity or all');
  const canonicalRoot = await realpath(resolve(root));
  const runProbe = deps.runProbe ?? runVerifyProbe;
  const targets = [];
  for (const h of targetsList) {
    const plan = Array.isArray(plans) ? plans.find(p => p.harness === h) : null;
    const staticCheck = await inspectInstalledHook(canonicalRoot, h, {
      contentOverride: dryRun && plan ? plan.content : null,
      deps,
    });
    const issues = [...staticCheck.issues];
    if (!staticCheck.installed) issues.push('CHALKO Stop hook is not installed in ' + HOOK_FILES[h] + '.');
    if (h !== 'antigravity' && staticCheck.installed && !staticCheck.promptBaselinePresent)
      issues.push('CHALKO UserPromptSubmit baseline hook is missing in ' + HOOK_FILES[h] + '.');
    if (h === 'antigravity' && staticCheck.installed && !staticCheck.permitPresent)
      issues.push('CHALKO PreToolUse permit hook is missing in ' + HOOK_FILES[h] + '.');
    const configOk =
      staticCheck.installed &&
      staticCheck.healthy === true &&
      staticCheck.enabled === true &&
      staticCheck.nodeExists &&
      staticCheck.cliExists &&
      staticCheck.rootMatches &&
      !staticCheck.inlineHooksConflict &&
      (h === 'antigravity' ? staticCheck.permitPresent === true : staticCheck.promptBaselinePresent === true);
    const expectedDecision = h === 'antigravity' ? 'continue' : 'block';
    const probe = {
      ran: false,
      ok: false,
      exitCode: null,
      expectedDecision,
      actualDecision: null,
      hasReason: false,
      error: null,
    };
    if (staticCheck.nodeExists && staticCheck.cliExists && staticCheck.parsed) {
      const tempBase = await mkdtemp(join(tmpdir(), 'chalko-hook-verify-'));
      const fixtureProject = join(tempBase, 'project'),
        ownerDir = join(tempBase, 'owner-data');
      try {
        await mkdir(fixtureProject, { recursive: true });
        await mkdir(ownerDir, { recursive: true });
        await writeFile(join(fixtureProject, 'index.js'), 'export const probe=false;\n');
        await writeFile(
          join(fixtureProject, 'chalko.config.json'),
          JSON.stringify({
            checks: [{ id: 'verify-probe', command: [staticCheck.node, '-e', 'process.exit(1)'], required: true }],
            ui: false,
          }),
        );
        probe.ran = true;
        const res = await runProbe({
          node: staticCheck.node,
          cli: staticCheck.cli,
          harness: h,
          fixtureProject,
          ownerDir,
          tempBase,
          command: staticCheck.command,
        });
        probe.exitCode = res?.exitCode ?? null;
        if (res?.error) {
          probe.error = sanitizeReportText(res.error);
          issues.push('Synthetic Stop probe failed: ' + probe.error);
        } else if (probe.exitCode !== 0) {
          probe.error = sanitizeReportText(
            'Synthetic Stop probe exited with code ' +
              String(probe.exitCode) +
              (res?.stderr ? ': ' + String(res.stderr).trim().slice(0, 200) : ''),
          );
          issues.push(probe.error);
        } else {
          let outObj = null;
          try {
            outObj = JSON.parse(String(res?.stdout ?? '').trim());
          } catch {
            probe.error = sanitizeReportText(
              'Synthetic Stop probe did not output valid JSON: ' +
                String(res?.stdout ?? '')
                  .trim()
                  .slice(0, 160),
            );
            issues.push(probe.error);
          }
          if (outObj && typeof outObj === 'object' && !Array.isArray(outObj)) {
            probe.actualDecision = typeof outObj.decision === 'string' ? sanitizeReportText(outObj.decision) : null;
            probe.hasReason = typeof outObj.reason === 'string' && outObj.reason.trim().length > 0;
            if (probe.actualDecision !== expectedDecision) {
              probe.error =
                'Synthetic Stop probe did not block completion (expected decision "' +
                expectedDecision +
                '", got ' +
                (probe.actualDecision ? '"' + probe.actualDecision + '"' : 'none') +
                ').';
              issues.push(probe.error);
            } else if (!probe.hasReason) {
              probe.error = 'Synthetic Stop probe returned empty or missing reason.';
              issues.push(probe.error);
            } else {
              probe.ok = true;
            }
          } else if (!probe.error) {
            probe.error = 'Synthetic Stop probe output was not a JSON object.';
            issues.push(probe.error);
          }
        }
      } finally {
        await rm(tempBase, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      }
    } else {
      probe.error = 'Skipped synthetic Stop probe because pinned Node or CLI path is unavailable.';
      issues.push(probe.error);
    }
    const targetOk = configOk && probe.ok;
    targets.push({
      harness: h,
      file: HOOK_FILES[h],
      ok: targetOk,
      configOk,
      probeOk: probe.ok,
      staticCheck: { ...staticCheck, parsed: undefined },
      probe,
      issues: [...new Set(issues)],
    });
  }
  return { ok: targets.every(t => t.ok), root: canonicalRoot, dryRun: Boolean(dryRun), targets };
}
export async function installHooks({
  root,
  harness,
  options = {},
  dryRun = false,
  uninstall = false,
  verify = false,
  cli = CLI,
  deps = {},
}) {
  if (uninstall && verify) throw Error('--verify cannot be combined with --uninstall');
  if (!uninstall) options = defaultHookReviewOptions(options);
  const target = await realpath(resolve(root));
  const lines = uninstall ? [] : await trustedCheckLines(target, options),
    plans = await planHooks({ root: target, harness, options, uninstall, cli, lines }),
    claude = plans.find(p => p.harness === 'claude');
  if (!dryRun) {
    const record = await readRecord(target),
      recordPath = join(target, PERMISSION_RECORD),
      owned = stringList(record.claude);
    if (!uninstall) await recordInstalledPolicy(target);
    const save = async list => {
      await privateDirectory(join(target, '.chalko'));
      await writeFile(join(target, '.chalko/.gitignore'), '*\n', { mode: 0o600 });
      await writeAtomic(recordPath, JSON.stringify({ schema: 1, claude: list }, null, 2) + '\n', { mode: 0o600 });
    };
    // Record the union first so an interrupted install never leaves CHALKO rules it cannot later remove.
    if (claude) await save([...new Set([...owned, ...claude.allow])]);
    // Recheck after mkdir: a component may have been replaced since planning.
    for (const plan of plans.filter(p => p.changed)) {
      await mkdir(dirname(plan.path), { recursive: true });
      await projectFile(target, plan.file);
      if (!within(target, await realpath(dirname(plan.path))))
        throw Error('Hook directory resolves outside the project: ' + dirname(plan.path));
      if (plan.deleted) await rm(plan.path, { force: true });
      else await writeAtomic(plan.path, plan.content);
    }
    if (claude) {
      if (claude.allow.length) await save(claude.allow);
      else await rm(recordPath, { force: true });
      try {
        await rm(await projectFile(target, LEGACY_PERMISSION_RECORD), { force: true });
      } catch {}
    }
    // Earlier installs saved suggested global Antigravity rules; the permit hook replaces them.
    if (plans.some(p => p.harness === 'antigravity')) {
      await rm(join(target, ANTIGRAVITY_SUGGESTION), { force: true });
      try {
        await rm(await projectFile(target, LEGACY_ANTIGRAVITY_SUGGESTION), { force: true });
      } catch {}
    }
  }
  const codexRules =
    !uninstall && plans.some(p => p.harness === 'codex') && lines.length ? codexRuleSuggestion(lines) : null;
  const readiness = uninstall
    ? null
    : await projectReadiness(target, {
        options,
        lines,
        harness: harness === 'all' ? null : harness,
        clientMode: harness === 'codex' ? 'codex-interactive' : undefined,
        entry: 'gate',
      });
  const verification = verify
    ? await verifyInstalledHooks({ root: target, harness, plans: dryRun ? plans : null, dryRun, deps })
    : null;
  return {
    root: target,
    harness,
    dryRun,
    uninstall,
    changes: plans.map(({ content, ...p }) => (dryRun ? { ...p, content } : p)),
    codexRules,
    readiness,
    ...(verification ? { verification } : {}),
    followUps: [
      ...(uninstall ? [] : [await (deps.gateTakeoverNote ?? gateTakeoverNote)(target)].filter(Boolean)),
      ...followUps(
        plans.map(p => p.harness),
        { options, uninstall, checks: lines },
      ),
    ],
  };
}
function defaultHookReviewOptions(options) {
  return options.checksOnly === undefined && !options.adapter && !options.focusedReview
    ? { ...options, checksOnly: true }
    : options;
}
export function parseInstallArguments(argv) {
  let folder,
    harness = null;
  const flags = { dryRun: false, uninstall: false, verify: false, json: false },
    gate = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--harness') {
      harness = argv[++i];
      if (!harness || harness.startsWith('--')) throw Error('Missing option value: --harness');
    } else if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--uninstall') flags.uninstall = true;
    else if (arg === '--verify') flags.verify = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--ask-unlisted') flags.askUnlisted = true;
    else if (arg === '--guard-destructive') flags.guardDestructive = true;
    else if (arg === '--prompt-evidence') flags.promptEvidence = true;
    else if (arg === '--root') throw Error('install-hooks takes the project as its folder argument');
    else if (arg.startsWith('-')) {
      gate.push(arg);
      if (
        ![
          '--checks-only',
          '--focused-review',
          '--trust-checks',
          '--allow-untested',
          '--verify-findings',
          '--report-preexisting',
        ].includes(arg) &&
        argv[i + 1] !== undefined
      )
        gate.push(argv[++i]);
    } else if (folder !== undefined) throw Error('Only one project folder is accepted');
    else folder = arg;
  }
  if (!['claude', 'codex', 'antigravity', 'all'].includes(harness))
    throw Error(
      'install-hooks needs --harness claude|codex|antigravity|all (use "npm run dev" -> Connect a project for Cursor, DeepSeek, OMP or generic MCP setups)',
    );
  const { options } = parseGateArguments(['--harness', 'claude', ...gate]);
  if (flags.uninstall && flags.verify) throw Error('--verify cannot be combined with --uninstall');
  if (flags.uninstall && Object.keys(options).length) throw Error('--uninstall does not accept gate options');
  if (flags.askUnlisted && !['antigravity', 'all'].includes(harness))
    throw Error('--ask-unlisted applies only to the Antigravity permit hook');
  if (flags.askUnlisted) options.askUnlisted = true;
  if (flags.uninstall && flags.guardDestructive)
    throw Error('--uninstall removes the destructive-command guard; it does not accept --guard-destructive');
  if (flags.guardDestructive) options.guardDestructive = true;
  if (flags.promptEvidence) {
    if (flags.uninstall) throw Error('--uninstall does not accept --prompt-evidence');
    if (harness === 'antigravity')
      throw Error('--prompt-evidence needs a UserPromptSubmit hook (Claude Code or Codex)');
    // A configured UI server is a project command, so measuring before a prompt needs the same trust as running the checks.
    if (!options.trustChecks)
      throw Error('--prompt-evidence runs the UI check before each prompt and needs --trust-checks');
    options.promptEvidence = true;
  }
  return { command: 'install-hooks', root: resolve(folder ?? process.cwd()), harness, options, flags };
}
export async function installHooksCommand(parsed, { print = console.log, deps = {} } = {}) {
  const result = await installHooks({
    root: parsed.root,
    harness: parsed.harness,
    options: parsed.options,
    dryRun: parsed.flags.dryRun,
    uninstall: parsed.flags.uninstall,
    verify: parsed.flags.verify === true,
    deps,
  });
  const exitCode = result.verification && !result.verification.ok ? 3 : 0;
  if (parsed.flags.json) {
    print(JSON.stringify(sanitizeJsonStrings(result), null, 2));
    return exitCode;
  }
  const safeLine = v => sanitizeReportText(v);
  print(
    'CHALKO hooks | ' +
      (result.uninstall ? 'uninstall' : 'install') +
      (result.dryRun ? ' (dry run, nothing written)' : '') +
      '\n' +
      safeLine(result.root),
  );
  for (const c of result.changes) {
    print(
      '• ' +
        safeLine(c.file) +
        ': ' +
        safeLine(c.action) +
        (c.deleted ? ' (file deleted: it held only CHALKO entries)' : '') +
        (c.command ? '\n  ' + safeLine(c.command) + ' (timeout ' + c.timeout + ' s)' : '') +
        (c.baseline ? '\n  UserPromptSubmit: ' + safeLine(c.baseline) : '') +
        (c.permit ? '\n  PreToolUse run_command: ' + safeLine(c.permit) : '') +
        (c.guard ? '\n  PreToolUse guard: ' + safeLine(c.guard) : '') +
        (c.allow?.length ? '\n  permissions.allow (CHALKO-owned): ' + safeLine(c.allow.join(', ')) : ''),
    );
    if (result.dryRun && c.changed && !c.deleted) print(c.content.split('\n').map(safeLine).join('\n'));
  }
  for (const note of result.followUps) print('Next: ' + safeLine(note));
  const r = result.readiness;
  if (r) {
    print(
      'Project readiness: ' +
        r.files +
        ' files, ' +
        Math.ceil(r.bytes / 1024) +
        ' KiB; Git ' +
        (r.git ? 'yes' : 'no') +
        '; rendered UI ' +
        safeLine(
          r.ui.kind === 'none'
            ? 'not checked'
            : r.ui.kind +
                (r.ui.framework
                  ? ' (' + r.ui.framework + ' dev server)'
                  : r.ui.kind === 'project check'
                    ? ' (' + r.ui.reason + ')'
                    : ''),
        ) +
        '; required checks: ' +
        safeLine(
          r.checks.map(c => c.id + (c.blocked ? ' [blocked]' : c.preapproved ? ' [pre-approved]' : '')).join(', ') ||
            'none',
        ),
    );
    if (r.review)
      print(
        'Review: first full review ' +
          r.review.minimumMandatoryCalls +
          ' reviewer call(s)' +
          (r.review.visualCalls ? ' (' + r.review.visualCalls + ' visual)' : '') +
          '. Later rounds reuse unchanged scopes. Gate budget ' +
          r.review.callsPerCycle +
          ' calls per cycle.',
      );
    else if (result.changes.some(change => change.command?.includes('--checks-only')))
      print('Review: deterministic checks by default. Opt into source review with --focused-review or --agent.');
    const x = r.excluded;
    if (x && (x.dataFiles || x.vendoredSkills || x.rootGitignore))
      print(
        'Not source-reviewed: ' +
          [
            x.dataFiles
              ? x.dataFiles +
                ' large data files (' +
                Math.ceil(x.dataBytes / 1048576) +
                ' MiB, still hashed so checks re-run when they change)'
              : '',
            x.vendoredSkills ? x.vendoredSkills + ' vendored skill folders from skills-lock.json' : '',
            x.rootGitignore ? 'paths in the root .gitignore (folder is not a Git repository)' : '',
          ]
            .filter(Boolean)
            .join('; '),
      );
    for (const w of r.warnings) print('Warning: ' + safeLine(w));
  }
  if (result.codexRules)
    print(
      'Optional Codex rule (not written): Codex runs "allow" rules outside its sandbox and matches them by prefix, so decide yourself. To skip the escalation prompt for the trusted checks, save this as .codex/rules/chalko.rules in the project (loads only for a trusted project .codex layer):\n' +
        result.codexRules.split('\n').map(safeLine).join('\n'),
    );
  if (result.verification) {
    const v = result.verification;
    print('Verification: ' + (v.ok ? 'PASS' : 'FAIL') + (v.dryRun ? ' (dry run)' : ''));
    for (const t of v.targets) {
      const probeNote = t.probe.ran
        ? 'probe exit ' +
          t.probe.exitCode +
          ' decision=' +
          safeLine(t.probe.actualDecision ?? 'none') +
          (t.probe.hasReason ? ' (reason ok)' : ' (missing reason)')
        : 'probe skipped (' + safeLine(t.probe.error ?? 'unavailable') + ')';
      print(
        '• ' +
          safeLine(t.harness) +
          ' (' +
          safeLine(t.file) +
          '): ' +
          (t.ok ? 'PASS' : 'FAIL') +
          ' | config ' +
          (t.configOk ? 'ok' : 'fail') +
          ' | ' +
          probeNote,
      );
      for (const issue of t.issues) print('  ! ' + safeLine(issue));
    }
  }
  return exitCode;
}
