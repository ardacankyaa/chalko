#!/usr/bin/env node
import './lib/legacy-env.mjs';
import { readFile, copyFile, unlink, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';
import { isDirectModule } from './lib/cli-entry.mjs';
import { ownCheckpoint } from './lib/checkpoint-lock.mjs';
import {
  startSupervisor,
  stopSupervisor,
  supervisorStatus,
  reconcileSupervisorTermination,
} from './chalko/supervisor.mjs';
import { inspectWindowsJobContainment } from './chalko/windows-job.mjs';
import {
  inspectAgent,
  inspectHookHealth,
  formatHookHealthText,
  formatDoctorText,
  ANTIGRAVITY_QUALIFICATION_NOTES,
} from './chalko/doctor.mjs';
import { interruptionUnresolved, supervisorRecoveryBlock } from './chalko/process-recovery.mjs';
import { stopAllProcesses, lateProcessTerminations } from './chalko/process.mjs';
import { recordRoutingOverride, selectProviderQuota } from './chalko/quota-profile.mjs';
import { recordOperatorAction } from './chalko/metrics.mjs';
import { formatStatusLine, unavailableStatusLine } from './chalko/status-line.mjs';
import {
  createTask,
  loadTask,
  readTaskSnapshot,
  checkpointLocation,
  runTask,
  statusReport,
  saveTask,
  privateDirectory,
  accountExecution,
  inspectSavedProcessLogs,
  resolveExecutionOptions,
  assertTaskPolicy,
  discover,
  recordTaskAuthority,
} from './chalko/harness.mjs';
import { gateCommand } from './chalko/gate.mjs';
import { readOwnerRecord } from './chalko/owner-records.mjs';
import { parseInstallArguments, installHooksCommand, projectReadiness } from './chalko/hooks.mjs';
import { permitCommand, permitFailure } from './chalko/permit.mjs';
import { guardCommand, guardFailure } from './chalko/guard.mjs';
import { parseMcpArguments, runMcpServer } from './mcp-server.mjs';
import { startApiBridge } from './chalko/api-bridge.mjs';
import { parseAcceptArguments, acceptCommand } from './chalko/accept.mjs';
import { requestScopeRecheck, normalizeReviewSupport } from './chalko/scope-recheck.mjs';
import { chalkoCommand, quoteHintArg } from './chalko/command-hint.mjs';
import { nextStep, handoffLines } from './chalko/handoff.mjs';
import { initCommand, parseInitArguments } from './chalko/init.mjs';
import { scanCommand, parseScanArguments } from './chalko/security-scan.mjs';
import { hasUnsafeControlChars, sanitizeReportText, sanitizeJsonStrings } from './chalko/scan-sanitize.mjs';
import { integrityCommand, parseIntegrityArguments } from './chalko/integrity.mjs';
import { failedCheckSummary } from './chalko/check-output.mjs';
import { formatEvidenceCard } from './chalko/evidence-card.mjs';
/** General help; Antigravity qualification detail lives in `chalko doctor --agent antigravity`. */
const HELP =
  [
    'Chalko — The completion gate for coding agents.',
    '',
    'Usage: chalko <preflight|init|install-hooks|status|audit|fix|resume|pause|archive|accept|',
    '              doctor|scan|integrity|supervisor|mcp|api-bridge|gate|permit|guard> [folder] [options]',
    '       chalko --version',
    '',
    'Commands you run:',
    '  preflight [folder] [--agent ID] [--client-mode MODE] [--entry cli|gate] [--max-calls N]',
    '        Use --entry gate --focused-review to preview focused review.',
    '        [--smoke-calls N] [--mode audit|fix] [--improve-ux] [--second-review]',
    '        [--second-review-agent ID] [--second-review-model ID] [--second-review-effort LEVEL]',
    '        [--visual-agent claude|codex|api] [--visual-model ID] [--visual-effort LEVEL]',
    '        [--model ID] [--effort LEVEL] [--verbose] [--json]',
    '        Preview checks, adapter support, UI targets, broken hooks and budgets without running code',
    '  init [folder] [--write] [--json]',
    '        Preview check suggestions and a goal-to-evidence matrix without running checks',
    '  install-hooks [folder] --harness claude|codex|antigravity|all [gate options] [--dry-run]',
    '        [--verify] [--uninstall] [--guard-destructive] [--prompt-evidence]',
    '        Merge or remove the gate Stop hook in the project hook file, plus project-local',
    '        pre-approval of trusted checks and read-only Git. --verify checks configuration and',
    '        runs an isolated synthetic Stop probe. --guard-destructive adds an opt-in tripwire.',
    '        --prompt-evidence (with --trust-checks) measures the UI before each prompt for round one',
    '  status [folder] [--card|--markdown|--statusline|--json]',
    '        Print current evidence gate (recomputes source revision); --card outputs a Markdown summary',
    '  audit   Discover, review and validate; no agent edits',
    '  fix     Audit, repair bounded batches, rerun checks and source review',
    '  resume  Continue the selected folder checkpoint (--mode fix enables repairs on a saved audit)',
    '  pause   Pause an idle checkpoint; stop a running CLI with Ctrl+C',
    '  archive [folder] [--json]',
    '        Move an idle CLI task to .chalko/history so the Stop-hook gate can own the folder',
    '  accept [folder] [--list|--all|--id ID|--clear]',
    '        List open source findings, or accept them once from an interactive terminal so later',
    '        agent sessions can reach Verified',
    '  doctor [folder] [--agent codex|claude|antigravity] [--client-mode MODE] [--hooks-only] [--text]',
    '        [--json]',
    '        Inspect hook health, gate history and provider metadata without a model turn',
    '        Antigravity qualification and limits: run `chalko doctor --agent antigravity`.',
    '  mcp [--config PATH [--state PATH] [--allow-repair]]',
    '        Start the stdio review server. Without --config, only discovery is available.',
    '  --version',
    '        Print the CHALKO version',
    '',
    'Advanced & experimental commands:',
    '  scan [folder] [--pack <name>] [--format text|json|sarif] [--out PATH] [--fail-on LEVEL]',
    '        [--include-tests] [--json]',
    '        [experimental] Run the deterministic offline security scan without running project code',
    '  integrity <generate|verify> [folder] [--manifest PATH] [--private-key PATH] [--public-key PATH]',
    '        [--require-signature] [--allow-unsigned] [--json]',
    '        [experimental] Generate or fail-closed verify an Ed25519-signed SHA-256 manifest',
    '  supervisor start|stop|status|reconcile [folder] [--confirm-unverified-pid] [--json]',
    '        Manage a detached local quota supervisor (required for headless codex exec)',
    '  api-bridge [--port PORT] [--timeout-seconds N]',
    '        [experimental] Serve authenticated local Chat Completions with bounded quota retries',
    '',
    'Hook commands (normally invoked by the host harness):',
    '  gate --harness claude|codex|antigravity [--root DIR] [gate options]',
    '        Stop-hook completion gate: reads hook JSON on stdin, audits without edits, prints one',
    '        decision JSON; fails open',
    '  permit --harness claude|codex|antigravity --root DIR [--check CMD]...',
    '        Permission hook: approves only exact checks and read-only Git; everything else gets',
    '        the neutral answer (never fails open)',
    '  guard --harness claude|codex --root DIR',
    '        Opt-in destructive-command tripwire: denies or stays neutral, never approves',
    '',
    'Gate options:',
    '  --agent ID, --checks-only, --focused-review (one continuation), --trust-checks,',
    '  --max-rounds N (3), --max-calls N (default: sized',
    '  to the project, 8-40 per cycle), --max-minutes N (10/cycle), --model ID, --effort LEVEL,',
    '  --visual-agent claude|codex|api [--visual-model ID] [--visual-effort LEVEL],',
    '  --verify-findings, --allow-untested (skip the regression-test criterion),',
    '  --report-preexisting (report measured pre-existing problems; do not send them back);',
    '  see docs/COMPLETION-GATE.md',
    '',
    'Options:',
    '  --agent claude|codex|antigravity|antigravity-sdk|api|opencode',
    '        API uses Chat Completions with a configured endpoint and model',
    '        OpenCode supports tool-free inline review and proposal repair',
    '        Requires --model opencode/<built-in-model>',
    '  --improve-ux',
    '        Opt into bounded, source-grounded UX improvement attempts',
    '  --checks-only',
    '        Run deterministic checks; source remains unreviewed',
    '  --with-review',
    '        Enable source review, including a checks-only resume',
    '  --partial-audit',
    '        Explicitly allow starting when mandatory completion calls exceed --max-calls (never',
    '        certifies full coverage)',
    '  --smoke-calls N',
    '        Qualification/smoke calls reserved/spent from the same combined budget (0-50)',
    '  --trust-checks',
    '        Authorize repository validation code execution',
    '  --review-strategy independent|combined-small|combined-inline',
    '        Optional combined-small scope for <=24 files/16 KiB; combined-inline (gate default)',
    '        also combines <=60 files/64 KiB inline, with adaptive full/delta re-review',
    '  --review-context tools|inline-small',
    '        Opt-in complete small-repository inline review (Claude, Codex)',
    '        OpenCode requires inline-small',
    '  --repair-strategy auto|proposal|native',
    '        Bounded read-only edit plans or native repair; OpenCode uses proposal repair only',
    '  --workers 1..3',
    '        Parallel read-only agents (default: 2)',
    '  --max-calls N',
    '        Total task agent-call budget (default: 24)',
    '  --max-iterations N',
    '        Repair rounds (default: 3)',
    '  --max-minutes N',
    '        Total active-work budget per task (default: 20)',
    '  --max-tokens N  Stop if actual usage reaches cap or is unavailable; unsupported by OpenCode and',
    '        Antigravity CLI',
    '  --timeout-seconds N',
    '        Base per-process timeout (default: 180 seconds); Codex/Claude calls are sized from it',
    '        by kind and scope',
    '  --call-timeout-seconds N',
    '        Fixed limit for every model call instead of sizing (1-3600 seconds)',
    '  --model ID',
    '        Model for every tier unless --deep-model/--fast-model is set (provider default if',
    '        omitted)',
    '  --deep-model ID',
    '        Architecture/repair/retry model (overrides --model)',
    '  --fast-model ID',
    '        Low-risk text/config review model (overrides --model)',
    '  --effort LEVEL  Effort for every tier; unsupported by OpenCode',
    '        --deep-effort/--fast-effort override it per tier',
    '        (without any: fast low, standard medium, deep high)',
    '  --fast-effort LEVEL',
    '        Low-risk review effort (overrides --effort)',
    '  --deep-effort LEVEL',
    '        Architecture/repair/retry effort (overrides --effort)',
    '        LEVEL is low|medium|high|xhigh|max; provider/model dependent',
    '        OpenCode usage is unknown; no credentials are passed; declared visual review blocks',
    '  --review-agent claude|codex  [--review-model ID] [--review-effort LEVEL]',
    '        Audit/fix start: send independent review calls to this reviewer; repair stays with',
    '        --agent',
    '  --second-review',
    '        Audit/fix start, off by default: review each high-risk scope (security, auth, backend,',
    '        agent surface, architecture) a second time; default reviewer is the other provider',
    '        than the reviewer (claude<->codex)',
    '  --second-review-agent claude|codex',
    '        Choose the second reviewer (implies --second-review); with --review-agent it must be',
    "        the agent's or the reviewer's provider",
    '  --second-review-model ID, --second-review-effort LEVEL',
    "        The second reviewer's model profile",
    '  --visual-agent claude|codex|api  [--visual-model ID] [--visual-effort LEVEL]',
    '        Run static visualReview calls through a vision-capable provider (also on',
    '        Antigravity/OpenCode)',
    '  --recheck-scope ID',
    '        Resume: freshly review this scope; preserve unrelated evidence',
    '  --review-support PATH',
    '        Recheck: bounded supporting repository file (repeatable)',
    '  --background',
    '        Persist policy and start detached supervision (requires an unconstrained host shell to',
    '        outlive launcher exit; inside Windows KILL_ON_JOB_CLOSE containers, keep the runner',
    '        alive or use --watch)',
    '  --watch',
    '        Retry typed quota waits while this process runs',
    '  --new',
    '        Archive existing task before starting another',
    '  --reconcile',
    '        Accept working tree after inspecting interrupted repair; also acknowledge unconfirmed',
    '        process cleanup after inspection',
    '  --json',
    '        Machine-readable report',
    '',
    'Local state: <folder>/.chalko/ (ignored, not published).',
    'Audit/status exit codes: 0 Verified, 2 Needs review, 3 Blocked, 1 invocation error.',
    'Preflight exits 0 when the preview is printed, even with warnings.',
    'Validation executes trusted repository code and may generate build artifacts.',
    'Audit does not authorize deployments, database operations or external writes.',
  ].join('\n') + '\n';
/** Expands one `--args <base64url JSON string array>` token in place. Antigravity hook commands use it because cmd.exe quoting
 * on Windows breaks quoted arguments (see hooks.mjs). Anything malformed is refused rather than guessed. */
export function expandEncodedArgs(argv) {
  const at = argv.indexOf('--args');
  if (at < 0) return argv;
  const token = argv[at + 1];
  if (argv.indexOf('--args', at + 1) >= 0 || typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,16384}$/.test(token))
    throw Error('Invalid --args token');
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw Error('Invalid --args token');
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length > 200 ||
    decoded.some(v => typeof v !== 'string' || v.length > 4096 || v === '--args')
  )
    throw Error('Invalid --args token');
  return [...argv.slice(0, at), ...decoded, ...argv.slice(at + 2)];
}
export function parseArguments(argv) {
  const [command, ...rest] = expandEncodedArgs(argv);
  if (!command || ['--help', '-h', 'help'].includes(command)) return { help: true };
  if (command === 'mcp') return { command, options: parseMcpArguments(rest) };
  if (command === 'init') return parseInitArguments(rest);
  if (command === 'scan') return parseScanArguments(rest);
  if (command === 'integrity') return parseIntegrityArguments(rest);
  if (command === '--version') {
    if (rest.length) throw Error('--version takes no arguments');
    return { command };
  }
  if (command === 'api-bridge') {
    const values = {};
    for (let index = 0; index < rest.length; index += 2) {
      const key = rest[index],
        raw = rest[index + 1],
        value = Number(raw);
      if (
        !['--port', '--timeout-seconds'].includes(key) ||
        Object.hasOwn(values, key) ||
        !/^\d+$/.test(raw ?? '') ||
        !Number.isSafeInteger(value) ||
        value < 1
      )
        throw Error('Usage: chalko api-bridge [--port PORT] [--timeout-seconds N]');
      values[key] = value;
    }
    return {
      command,
      port: values['--port'],
      timeoutMs: values['--timeout-seconds'] === undefined ? undefined : values['--timeout-seconds'] * 1000,
    };
  }
  if (command === 'preflight') {
    const USAGE =
      'Usage: chalko preflight [folder] [--agent ID] [--client-mode MODE] [--entry cli|gate] [--focused-review] [--review-strategy STRATEGY] [--review-context POLICY] [--max-calls N] [--smoke-calls N] [--mode audit|fix] [--improve-ux] [--second-review] [--second-review-agent ID] [--second-review-model ID] [--second-review-effort LEVEL] [--visual-agent claude|codex|api] [--visual-model ID] [--visual-effort LEVEL] [--checks-only] [--model ID] [--effort LEVEL] [--deep-model ID] [--deep-effort LEVEL] [--fast-model ID] [--fast-effort LEVEL] [--verbose] [--json]';
    let folder = null,
      adapter = null,
      clientMode = null,
      entry = null,
      reviewStrategy = null,
      reviewContext = null,
      maxAgentCalls = null,
      smokeCalls = null,
      mode = null,
      improveUX = false,
      checksOnly = false,
      focusedReview = false,
      verbose = false,
      json = false,
      models = null,
      secondReview = false,
      secondReviewAdapter = null,
      secondReviewModels = null,
      visualReviewAdapter = null,
      visualReviewModels = null;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--json') {
        if (json) throw Error(USAGE);
        json = true;
      } else if (arg === '--verbose') {
        if (verbose) throw Error(USAGE);
        verbose = true;
      } else if (arg === '--agent') {
        adapter = rest[++i];
        if (!adapter || adapter.startsWith('-')) throw Error('Missing option value: --agent');
      } else if (arg === '--client-mode') {
        clientMode = rest[++i];
        if (!clientMode || clientMode.startsWith('-')) throw Error('Missing option value: --client-mode');
      } else if (arg === '--entry') {
        entry = rest[++i];
        if (!['cli', 'gate'].includes(entry)) throw Error('Invalid preflight --entry (cli or gate)');
      } else if (arg === '--review-strategy') {
        reviewStrategy = rest[++i];
        if (!['independent', 'combined-small', 'combined-inline'].includes(reviewStrategy))
          throw Error('Invalid preflight --review-strategy (independent, combined-small or combined-inline)');
      } else if (arg === '--review-context') {
        reviewContext = rest[++i];
        if (!['tools', 'inline-small'].includes(reviewContext))
          throw Error('Invalid preflight --review-context (tools or inline-small)');
      } else if (arg === '--max-calls') {
        const v = Number(rest[++i]);
        if (!Number.isSafeInteger(v) || v < 1 || v > 200) throw Error('Invalid numeric option: --max-calls');
        maxAgentCalls = v;
      } else if (arg === '--smoke-calls') {
        const v = Number(rest[++i]);
        if (!Number.isSafeInteger(v) || v < 0 || v > 50) throw Error('Invalid numeric option: --smoke-calls');
        smokeCalls = v;
      } else if (arg === '--mode') {
        mode = rest[++i];
        if (!['audit', 'fix'].includes(mode)) throw Error('Invalid preflight --mode (audit or fix)');
      } else if (arg === '--improve-ux') {
        improveUX = true;
      } else if (arg === '--second-review') {
        secondReview = true;
      } else if (arg === '--second-review-agent') {
        secondReviewAdapter = rest[++i];
        if (!secondReviewAdapter || secondReviewAdapter.startsWith('-'))
          throw Error('Missing option value: --second-review-agent');
      } else if (arg === '--second-review-model' || arg === '--second-review-effort') {
        const field = arg === '--second-review-effort' ? 'effort' : 'model',
          v = rest[++i];
        if (!v || v.startsWith('-')) throw Error('Missing option value: ' + arg);
        if (field === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(v))
          throw Error('Second review effort must be low, medium, high, xhigh or max');
        secondReviewModels ??= { standard: {} };
        secondReviewModels.standard[field] = v;
      } else if (arg === '--visual-agent') {
        visualReviewAdapter = rest[++i];
        if (!visualReviewAdapter || visualReviewAdapter.startsWith('-'))
          throw Error('Missing option value: --visual-agent');
      } else if (arg === '--visual-model' || arg === '--visual-effort') {
        const field = arg === '--visual-effort' ? 'effort' : 'model',
          v = rest[++i];
        if (!v || v.startsWith('-')) throw Error('Missing option value: ' + arg);
        if (field === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(v))
          throw Error('Visual review effort must be low, medium, high, xhigh or max');
        visualReviewModels ??= { standard: {} };
        visualReviewModels.standard[field] = v;
      } else if (arg === '--checks-only') {
        checksOnly = true;
      } else if (arg === '--focused-review') {
        focusedReview = true;
      } else if (
        ['--model', '--deep-model', '--fast-model', '--effort', '--deep-effort', '--fast-effort'].includes(arg)
      ) {
        // Same saved shape as audit/fix, so the preview shows the per-tier routing those commands will run with.
        const field = arg.endsWith('effort') ? 'effort' : 'model',
          v = rest[++i];
        if (!v || v.startsWith('-')) throw Error('Missing option value: ' + arg);
        if (field === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(v))
          throw Error('Effort must be low, medium, high, xhigh or max');
        const tier = arg.startsWith('--fast-') ? 'fast' : arg.startsWith('--deep-') ? 'deep' : 'standard';
        models ??= {};
        models[tier] = { ...models[tier], [field]: v };
      } else if (arg.startsWith('-') || folder !== null) throw Error(USAGE);
      else folder = arg;
    }
    if (focusedReview && (entry !== 'gate' || checksOnly))
      throw Error('--focused-review requires --entry gate and cannot be combined with --checks-only');
    return {
      command,
      root: resolve(folder ?? process.cwd()),
      options: {
        ...(adapter ? { adapter } : {}),
        ...(clientMode ? { clientMode } : {}),
        ...(reviewStrategy ? { reviewStrategy } : {}),
        ...(reviewContext ? { reviewContext } : {}),
        ...(maxAgentCalls !== null ? { maxAgentCalls } : {}),
        ...(smokeCalls !== null ? { smokeCalls } : {}),
        ...(mode ? { mode } : {}),
        ...(improveUX ? { improveUX } : {}),
        ...(checksOnly ? { checksOnly } : {}),
        ...(focusedReview ? { focusedReview } : {}),
        ...(models ? { models } : {}),
        ...(secondReview ? { secondReview } : {}),
        ...(secondReviewAdapter ? { secondReviewAdapter } : {}),
        ...(secondReviewModels ? { secondReviewModels } : {}),
        ...(visualReviewAdapter ? { visualReviewAdapter } : {}),
        ...(visualReviewModels ? { visualReviewModels } : {}),
      },
      flags: { json, verbose, ...(entry ? { entry } : {}) },
    };
  }
  if (command === 'accept') return parseAcceptArguments(rest);
  if (command === 'gate' || command === 'permit' || command === 'guard') return { command, argv: rest };
  if (command === 'install-hooks') return parseInstallArguments(rest);
  if (command === 'supervisor') {
    const operation = rest.shift();
    if (!['start', 'stop', 'status', 'reconcile'].includes(operation))
      throw Error('Supervisor needs start, stop, status or reconcile');
    let json = false,
      confirmUnverifiedPid = false,
      folder = null;
    for (const arg of rest) {
      if (arg === '--json') {
        if (json) throw Error('Supervisor accepts --json at most once');
        json = true;
      } else if (arg === '--confirm-unverified-pid') {
        if (operation !== 'reconcile')
          throw Error('--confirm-unverified-pid is supported only on supervisor reconcile');
        if (confirmUnverifiedPid) throw Error('Duplicate --confirm-unverified-pid option');
        confirmUnverifiedPid = true;
      } else if (arg.startsWith('-'))
        throw Error(
          'Supervisor accepts only an optional folder, --json' +
            (operation === 'reconcile' ? ', and --confirm-unverified-pid' : '') +
            '; saved task policy is used',
        );
      else if (folder !== null) throw Error('Supervisor accepts only one folder');
      else folder = arg;
    }
    return {
      command,
      operation,
      root: resolve(folder ?? process.cwd()),
      options: {},
      flags: { json, ...(confirmUnverifiedPid ? { confirmUnverifiedPid: true } : {}) },
    };
  }
  if (!['audit', 'fix', 'resume', 'status', 'pause', 'archive', 'doctor'].includes(command))
    throw Error('Unknown command');
  const result = { command, root: process.cwd(), options: {}, flags: {} };
  let folder = false;
  const values = {
    '--agent': 'adapter',
    '--client-mode': 'clientMode',
    '--repair-strategy': 'repairStrategy',
    '--review-strategy': 'reviewStrategy',
    '--review-context': 'reviewContext',
    '--workers': 'concurrency',
    '--max-calls': 'maxAgentCalls',
    '--smoke-calls': 'smokeCalls',
    '--max-iterations': 'maxIterations',
    '--max-minutes': 'maxMinutes',
    '--max-tokens': 'maxTokens',
    '--timeout-seconds': 'timeoutSeconds',
    '--call-timeout-seconds': 'callTimeoutSeconds',
  };
  const boolean = {
    '--checks-only': 'checksOnly',
    '--trust-checks': 'trustChecks',
    '--improve-ux': 'improveUX',
    '--partial-audit': 'partialAudit',
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (values[arg]) {
      const v = rest[++i];
      if (!v || v.startsWith('--')) throw Error('Missing option value: ' + arg);
      const strOpt = [
          '--agent',
          '--client-mode',
          '--repair-strategy',
          '--review-strategy',
          '--review-context',
        ].includes(arg),
        minVal = arg === '--smoke-calls' ? 0 : 1;
      result.options[values[arg]] = strOpt ? v : Number(v);
      if (!strOpt && (!Number.isSafeInteger(Number(v)) || Number(v) < minVal))
        throw Error('Invalid numeric option: ' + arg);
    } else if (arg === '--mode') {
      if (command !== 'resume' || rest[++i] !== 'fix' || result.flags.promoteAudit)
        throw Error('--mode fix is accepted once, on resume only');
      result.flags.promoteAudit = true;
    } else if (arg === '--recheck-scope') {
      const v = rest[++i];
      if (!v || v.startsWith('--') || result.flags.recheckScope) throw Error('Provide one --recheck-scope value');
      result.flags.recheckScope = v;
    } else if (arg === '--review-support') {
      const v = rest[++i];
      if (!v || v.startsWith('--')) throw Error('Missing review support path');
      result.flags.reviewSupport ??= [];
      result.flags.reviewSupport.push(v);
    } else if (arg === '--checks-only' || arg === '--with-review') {
      if (Object.hasOwn(result.options, 'checksOnly')) throw Error('Conflicting source-review options');
      result.options.checksOnly = arg === '--checks-only';
    } else if (boolean[arg]) result.options[boolean[arg]] = true;
    else if (['--watch', '--background', '--new', '--json', '--reconcile'].includes(arg))
      result.flags[arg.slice(2)] = true;
    else if (arg === '--statusline') {
      if (command !== 'status') throw Error('--statusline applies only to status');
      result.flags.statusline = true;
    } else if (arg === '--card' || arg === '--markdown') {
      if (command !== 'status') throw Error(arg + ' applies only to status');
      result.flags.card = true;
    } else if (arg === '--hooks-only') {
      if (command !== 'doctor') throw Error('--hooks-only applies only to doctor');
      result.flags.hooksOnly = true;
    } else if (arg === '--text') {
      if (command !== 'doctor') throw Error('--text applies only to doctor');
      result.flags.text = true;
    } else if (['--review-agent', '--review-model', '--review-effort'].includes(arg)) {
      // Explicit reviewer for audit/fix; a running task keeps the reviewer it started with.
      const v = rest[++i];
      if (!['audit', 'fix'].includes(command))
        throw Error('--review-agent, --review-model and --review-effort apply when starting audit or fix');
      if (!v || v.startsWith('--')) throw Error('Missing option value: ' + arg);
      if (arg === '--review-agent') {
        if (result.options.reviewAdapter) throw Error('Provide one --review-agent');
        result.options.reviewAdapter = v;
      } else {
        const field = arg === '--review-effort' ? 'effort' : 'model';
        if (field === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(v))
          throw Error('Review effort must be low, medium, high, xhigh or max');
        result.options.reviewModels ??= { standard: {} };
        result.options.reviewModels.standard[field] = v;
      }
    } else if (
      ['--second-review', '--second-review-agent', '--second-review-model', '--second-review-effort'].includes(arg)
    ) {
      // Opt-in second review of high-risk scopes, chosen when starting audit or fix like --review-agent.
      if (!['audit', 'fix'].includes(command))
        throw Error(
          '--second-review, --second-review-agent, --second-review-model and --second-review-effort apply when starting audit or fix',
        );
      if (arg === '--second-review') {
        result.options.secondReview = true;
        continue;
      }
      const v = rest[++i];
      if (!v || v.startsWith('--')) throw Error('Missing option value: ' + arg);
      if (arg === '--second-review-agent') {
        if (result.options.secondReviewAdapter) throw Error('Provide one --second-review-agent');
        result.options.secondReviewAdapter = v;
      } else {
        const field = arg === '--second-review-effort' ? 'effort' : 'model';
        if (field === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(v))
          throw Error('Second review effort must be low, medium, high, xhigh or max');
        result.options.secondReviewModels ??= { standard: {} };
        result.options.secondReviewModels.standard[field] = v;
      }
    } else if (['--visual-agent', '--visual-model', '--visual-effort'].includes(arg)) {
      if (!['audit', 'fix'].includes(command))
        throw Error('--visual-agent, --visual-model and --visual-effort apply when starting audit or fix');
      const v = rest[++i];
      if (!v || v.startsWith('--')) throw Error('Missing option value: ' + arg);
      if (arg === '--visual-agent') {
        if (result.options.visualReviewAdapter) throw Error('Provide one --visual-agent');
        result.options.visualReviewAdapter = v;
      } else {
        const field = arg === '--visual-effort' ? 'effort' : 'model';
        if (field === 'effort' && !['low', 'medium', 'high', 'xhigh', 'max'].includes(v))
          throw Error('Visual review effort must be low, medium, high, xhigh or max');
        result.options.visualReviewModels ??= { standard: {} };
        result.options.visualReviewModels.standard[field] = v;
      }
    } else if (
      ['--model', '--deep-model', '--fast-model', '--effort', '--deep-effort', '--fast-effort'].includes(arg)
    ) {
      const field = arg.endsWith('effort') ? 'effort' : 'model',
        v = rest[++i];
      if (!v || v.startsWith('--')) throw Error('Missing ' + field);
      if (
        field === 'effort' &&
        (!['low', 'medium', 'high', 'xhigh', 'max'].includes(v) || !['audit', 'fix', 'resume'].includes(command))
      )
        throw Error(
          'Effort policy supports audit/fix/resume and low, medium, high, xhigh or max; provider/model capabilities still apply',
        );
      const tier = arg.startsWith('--fast-') ? 'fast' : arg.startsWith('--deep-') ? 'deep' : 'standard';
      result.options.models ??= {};
      result.options.models[tier] = { ...result.options.models[tier], [field]: v };
    } else if (arg.startsWith('-')) throw Error('Unknown option: ' + arg);
    else if (folder) throw Error('Only one repository folder is accepted');
    else {
      result.root = resolve(arg);
      folder = true;
    }
  }
  for (const [key, max] of [
    ['concurrency', 3],
    ['maxAgentCalls', 200],
    ['smokeCalls', 50],
    ['maxIterations', 10],
    ['maxMinutes', 240],
  ])
    if (result.options[key] > max) throw Error('Invalid numeric option: ' + key);
  if (result.options.timeoutSeconds !== undefined) {
    if (result.options.timeoutSeconds > 3600) throw Error('Timeout cannot exceed 3600 seconds');
    result.options.timeoutMs = result.options.timeoutSeconds * 1000;
    delete result.options.timeoutSeconds;
  }
  if (result.options.callTimeoutSeconds !== undefined) {
    if (result.options.callTimeoutSeconds > 3600) throw Error('Call timeout cannot exceed 3600 seconds');
    result.options.callTimeoutMs = result.options.callTimeoutSeconds * 1000;
    delete result.options.callTimeoutSeconds;
  }
  if (result.flags.statusline && result.flags.json) throw Error('Choose --statusline or --json');
  if (result.options.reviewContext !== undefined && !['audit', 'fix', 'resume'].includes(command))
    throw Error('Review context policy applies only to audit, fix or resume');
  if (result.options.adapter === 'opencode') {
    if (result.options.maxTokens !== undefined)
      throw Error('OpenCode reports no qualified token usage; --max-tokens is unavailable');
    if (result.options.models && Object.values(result.options.models).some(profile => profile?.effort !== undefined))
      throw Error('OpenCode effort variants are not qualified; omit --effort');
    if (result.options.repairStrategy === 'native') throw Error('OpenCode supports read-only proposal repair only');
    if (result.options.reviewContext !== undefined && result.options.reviewContext !== 'inline-small')
      throw Error('OpenCode requires bounded inline review context');
    if (result.options.reviewContext === undefined) result.options.reviewContext = 'inline-small';
  }
  if (result.options.improveUX && !['fix', 'resume'].includes(command))
    throw Error('UX improvement execution supports fix or resume only');
  if (result.flags.reviewSupport && !result.flags.recheckScope)
    throw Error('--review-support requires --recheck-scope');
  if (result.flags.recheckScope) {
    if (command !== 'resume' || result.options.checksOnly === true || result.flags.new)
      throw Error('Scope recheck requires resume with source review enabled');
    result.flags.reviewSupport = normalizeReviewSupport(result.flags.reviewSupport ?? []);
  }
  if (result.flags.background && (!['audit', 'fix', 'resume'].includes(command) || result.flags.watch))
    throw Error('Background execution supports audit/fix/resume and cannot be combined with --watch');
  if (result.flags.promoteAudit && result.flags.new)
    throw Error('--mode fix preserves the saved task and cannot be combined with --new');
  if (result.flags.promoteAudit && (result.options.checksOnly === true || result.options.partialAudit === true))
    throw Error('--mode fix requires full source review and cannot be combined with --checks-only or --partial-audit');
  if (
    command === 'archive' &&
    (Object.keys(result.options).length || Object.keys(result.flags).some(flag => flag !== 'json'))
  )
    throw Error('Archive accepts only an optional folder and --json');
  if (['audit', 'fix', 'resume'].includes(command) && !result.options.checksOnly && !result.options.partialAudit)
    result.options.requireScopeBudgetFit = true;
  return result;
}
/** The next-step line (handoff.mjs nextStep; statusReport carries the same in handoff.next). */
function nextHint(state, report) {
  return nextStep(state, report)?.text ?? null;
}

function preflightRunnerHint(command, root, { adapterContract: contract, review, routing }, options) {
  const mode = options.mode ?? 'audit';
  const minimumCalls = review.callsSpent + review.qualificationReserve + review.minimumMandatoryCalls;
  const overLimit = review.fitsMinimumMandatory === false && minimumCalls > 200;
  if (overLimit && mode === 'fix')
    return (
      '- Full fix needs ' +
      minimumCalls +
      ' calls, above the 200-call cap. Preview a smaller scope or run the checks only.'
    );
  if (['antigravity', 'opencode', 'api'].includes(contract.adapter) && !routing?.standard?.model)
    return '- Select an explicit --model for ' + contract.displayName + ', then preview the plan again.';
  const profileArgs = [
    contract.clientMode,
    ...Object.values(options.models ?? {}).map(profile => profile.model),
    options.secondReviewModels?.standard?.model,
    options.visualReviewModels?.standard?.model,
  ];
  if (
    profileArgs.some(
      value =>
        value && (hasUnsafeControlChars(value) || (process.platform === 'win32' && /["%!“”„‟\x24\x60]/.test(value))),
    )
  )
    return '- Build the command with the selected values in your shell. The preview cannot safely quote this profile.';

  const nextArgs = [mode, root, '--agent', contract.adapter, '--trust-checks'];
  const option = (flag, value) => {
    if (value !== undefined && value !== null) nextArgs.push(flag, quoteHintArg(String(value)));
  };
  if (options.clientMode || contract.adapter === 'codex') option('--client-mode', contract.clientMode);
  if (contract.requiresSupervisorWrapper) nextArgs.push('--background');
  if (options.reviewStrategy) nextArgs.push('--review-strategy', options.reviewStrategy);
  if (options.reviewContext) nextArgs.push('--review-context', options.reviewContext);
  if (options.improveUX && mode === 'fix') nextArgs.push('--improve-ux');
  for (const [tier, prefix] of [
    ['standard', ''],
    ['deep', 'deep-'],
    ['fast', 'fast-'],
  ]) {
    option('--' + prefix + 'model', options.models?.[tier]?.model);
    if (options.models?.[tier]?.effort) nextArgs.push('--' + prefix + 'effort', options.models[tier].effort);
  }
  if (review.secondReviewAdapter) {
    if (options.secondReviewAdapter) nextArgs.push('--second-review-agent', review.secondReviewAdapter);
    else nextArgs.push('--second-review');
    option('--second-review-model', options.secondReviewModels?.standard?.model);
    if (options.secondReviewModels?.standard?.effort)
      nextArgs.push('--second-review-effort', options.secondReviewModels.standard.effort);
  }
  if (options.visualReviewAdapter) {
    nextArgs.push('--visual-agent', options.visualReviewAdapter);
    option('--visual-model', options.visualReviewModels?.standard?.model);
    if (options.visualReviewModels?.standard?.effort)
      nextArgs.push('--visual-effort', options.visualReviewModels.standard.effort);
  }
  if (options.smokeCalls !== undefined) nextArgs.push('--smoke-calls', String(options.smokeCalls));
  const maxCalls = review.fitsMinimumMandatory === false && !overLimit ? minimumCalls : options.maxAgentCalls;
  if (maxCalls !== undefined) nextArgs.push('--max-calls', String(maxCalls));
  if (overLimit) nextArgs.push('--partial-audit');

  const label =
    contract.adapter === 'codex' && contract.clientMode === 'codex-exec'
      ? 'Codex exec + supervisor'
      : 'agent (' + contract.adapter + ')';
  const note = overLimit ? ' (partial audit; full scope needs ' + minimumCalls + ' calls, above the 200-call cap)' : '';
  return '- With ' + label + note + ': ' + command + ' ' + nextArgs.join(' ');
}
/** One line per preview/status: the model and effort each risk tier runs with, and whether it was selected or a default. */
function routingSummary(routing) {
  if (!routing) return null;
  const field = (value, source) =>
    source === 'unsupported' ? null : source === 'provider-default' ? 'provider default' : value + ' [' + source + ']';
  const line =
    'Model routing: ' +
    ['fast', 'standard', 'deep']
      .map(tier => {
        const r = routing[tier];
        return (
          tier + ' ' + [field(r.model, r.modelSource), field(r.effort, r.effortSource)].filter(Boolean).join(' / ')
        );
      })
      .join(' | ');
  const stale = routing.mismatchedCalls ?? [];
  if (!stale.length) return line;
  const shown = r => (r.model ?? 'provider default') + ' / ' + (r.effort ?? 'provider default');
  const jobs = [...new Set(stale.map(c => c.job))];
  return (
    line +
    '\nRouting note: ' +
    stale.length +
    (stale.length >= 20 ? '+' : '') +
    ' recorded call(s) ran with another model/effort than this routing (latest: ' +
    stale.at(-1).job +
    ' on ' +
    shown(stale.at(-1).route) +
    ', now ' +
    shown(stale.at(-1).current) +
    '; jobs: ' +
    jobs.slice(0, 8).join(', ') +
    (jobs.length > 8 ? ', ...' : '') +
    ')'
  );
}
function isMissingTask(error) {
  return error?.code === 'ENOENT' && (error.path?.endsWith('.chalko') || error.path?.endsWith('task.json'));
}
async function statusBeforeTask(root, error) {
  if (!isMissingTask(error)) return null;
  const record = await readOwnerRecord(root, 'gate');
  if (record?.taskId !== null || !record.journeyStop) return null;
  const { status, reason } = record.journeyStop;
  return {
    name: 'CHALKO',
    root,
    taskId: null,
    mode: 'audit',
    status: status === 'Blocked' ? 'blocked' : 'needs_review',
    gate: {
      status,
      decision: record.lastDecision,
      kind: record.lastKind,
      round: record.rounds,
      at: record.lastAt,
      revision: null,
      reasons: [reason],
      scope: 'Last Stop before task creation. No checks or reviews ran.',
    },
    stopReason: reason,
    checks: [],
    findings: [],
    reviewedScopes: 0,
    totalScopes: 0,
  };
}
function friendlyMissingTask(error, root) {
  if (isMissingTask(error)) {
    const q = quoteHintArg(root),
      cmd = chalkoCommand();
    return Error(
      'No saved CHALKO task checkpoint in ' +
        root +
        '. Preview it first with: ' +
        cmd +
        ' preflight ' +
        q +
        '\nThen start with: ' +
        cmd +
        ' audit ' +
        q +
        ' --checks-only --trust-checks (or add --agent <id> [--background])',
    );
  }
  return error;
}
async function print(state, json) {
  const report = await statusReport(state);
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(
      'CHALKO | ' +
        report.gate.status +
        (report.partialAudit ? ' [PARTIAL AUDIT]' : '') +
        '\n' +
        report.root +
        '\n' +
        report.files +
        (report.files === 1 ? ' source file | ' : ' source files | ') +
        report.reviewedScopes +
        '/' +
        report.totalScopes +
        ' review scopes | ' +
        report.checks.filter(c => c.current && c.evidence?.status === 'passed' && c.evidence.exitCode === 0).length +
        '/' +
        report.checks.length +
        ' checks | ' +
        report.repairs +
        ' repair batches',
    );
    for (const reason of report.gate.reasons) {
      const checkMatch = reason.match(/^Check failed: ([^\s(]+)/);
      if (checkMatch) {
        const finding = (report.findings ?? []).find(f => f.id === 'check:' + checkMatch[1] && f.status === 'open');
        const summary =
          finding?.summary ?? (finding?.detail ? failedCheckSummary(checkMatch[1], finding.detail) : null);
        console.log('• ' + reason + (summary ? ' — ' + sanitizeReportText(summary) : ''));
      } else console.log('• ' + reason);
    }
    if (report.contract) {
      const { counts, open } = report.contract;
      console.log(
        'Contract | ' +
          counts.met +
          ' met, ' +
          counts.not_met +
          ' not met, ' +
          counts.unverified +
          ' unverified, ' +
          counts.not_applicable +
          ' not applicable',
      );
      for (const i of open)
        console.log(sanitizeReportText('  [' + i.status + '] ' + i.path + ':' + i.line + ' ' + i.text));
      // Paragraphs read only as background are not checked; list them so a person can see what was left out.
      for (const b of report.contract.background ?? [])
        console.log(
          sanitizeReportText(
            '  Read as background, not checked: ' +
              b.count +
              ' paragraph(s) in ' +
              b.path +
              ' (lines ' +
              b.lines.join(', ') +
              (b.count > b.lines.length ? ', …' : '') +
              ')',
          ),
        );
    }
    if (report.scopeCoverage?.unreviewedScopes?.length)
      console.log(
        'Unreviewed scopes (' +
          report.scopeCoverage.unreviewedScopes.length +
          '/' +
          report.scopeCoverage.totalScopes +
          '): ' +
          report.scopeCoverage.unreviewedScopes.map(s => s.id).join(', '),
      );
    if (report.unrunTestScripts?.length)
      console.log('Unconfigured test scripts outside gate: ' + report.unrunTestScripts.join(', '));
    if (!state.options.checksOnly && report.routing) console.log(routingSummary(report.routing));
    const second = report.routing?.secondReviewer;
    if (!state.options.checksOnly && second) {
      const relation =
        second.profileRelation === 'different-provider'
          ? 'independent session, different provider'
          : second.profileRelation === 'different-profile'
            ? 'independent session, different model/effort profile'
            : 'independent session';
      console.log(
        sanitizeReportText(
          'Second review: ' +
            second.adapter +
            ' (' +
            relation +
            '; ' +
            second.quotaRole +
            ' quota) on ' +
            second.scopes.length +
            ' high-risk scope(s), listed as <scope>~second',
        ),
      );
    }
    for (const [stage, u] of Object.entries(report.usageByStage ?? {}))
      console.log(
        'Stage ' +
          stage +
          ': ' +
          u.calls +
          ' call(s), ' +
          u.totalBudgetTokens +
          ' tokens (new ' +
          u.inputTokens +
          ', cacheRead ' +
          u.cachedInputTokens +
          ', cacheWrite ' +
          u.cacheWriteInputTokens +
          ', out ' +
          u.outputTokens +
          '), promptBytes ' +
          u.promptBytes +
          ', files ' +
          u.files,
      );
    if (report.visualReview?.configured)
      console.log(
        'UI/UX improvement inspection: ' +
          report.visualReview.improvementReview.status +
          ' | ' +
          report.visualReview.opportunities.length +
          ' proposed; benefits unverified' +
          (report.visualReview.verificationStage ? ' (' + report.visualReview.verificationStage + ')' : '') +
          (report.uiuxApplication?.policy.mode === 'auto'
            ? ' | auto-apply: ' +
              [
                ['applied_verified', 'criterion-verified'],
                ['rejected_already_satisfied', 'already satisfied'],
                ['applied_unverified', 'unverified'],
                ['regressed', 'regressed'],
              ]
                .map(([k, label]) => (report.uiuxApplication.counts[k] || 0) + ' ' + label)
                .join(', ')
            : ''),
      );
    if (report.stopReason) console.log('Stopped: ' + report.stopReason);
    for (const line of handoffLines(report.handoff)) console.log(line);
    const hint = report.handoff?.decision?.options?.length ? null : nextHint(state, report);
    if (hint) console.log('Next: ' + hint);
    const evidencePath = await checkpointLocation(state.root).catch(() => join(state.root, '.chalko/task.json'));
    console.log('Evidence: ' + evidencePath);
  }
  return report.gate.status === 'Verified' ? 0 : report.gate.status === 'Blocked' ? 3 : 2;
}
// Moves an idle CLI task to .chalko/history so the Stop-hook gate can own the folder. The archived copy keeps the
// checkpoint, quota deadline and budgets. Every refusal is decided read-only, before anything changes.
async function archiveIdleTask(saved, root, json) {
  if (saved.origin === 'gate')
    throw Error('The completion gate owns this task and replaces it itself; archive applies only to a CLI task.');
  const supervisor = await supervisorStatus(root);
  if (supervisor.running || supervisor.ownershipAmbiguous)
    throw Error(
      supervisor.ownershipAmbiguous
        ? supervisor.reason || 'Supervisor process ownership is unverified. Reconcile it before archiving.'
        : 'A live supervisor owns this task. Stop it with supervisor stop before archiving.',
    );
  const recovery = await supervisorRecoveryBlock(root, { taskId: saved.id });
  if (recovery) throw Error(recovery.reason);
  if (saved.pendingMutation || interruptionUnresolved(saved.interruption))
    throw Error(
      'An interrupted repair or unconfirmed process cleanup needs reconciliation first. Inspect the working tree, then run resume --reconcile.',
    );
  // The task may still live in the former .vyrun/ folder, which is read when .chalko/task.json is absent. That
  // file has its own lock, held while it is copied and removed; the caller already holds the .chalko lock.
  const source = await checkpointLocation(root);
  const primary = join(await realpath(root), '.chalko', 'task.json');
  const releaseLegacy = resolve(source) === resolve(primary) ? null : await ownCheckpoint(source);
  try {
    await privateDirectory(join(root, '.chalko/history'));
    const archived = '.chalko/history/' + Date.now() + '-' + randomUUID() + '.json';
    await copyFile(source, join(root, archived), constants.COPYFILE_EXCL);
    await unlink(source);
    return reportArchive(saved, archived, json);
  } finally {
    await releaseLegacy?.();
  }
}
function reportArchive(saved, archived, json) {
  if (json) console.log(JSON.stringify({ archived, taskId: saved.id, status: saved.status }, null, 2));
  else
    console.log(
      'CHALKO | Archived task ' +
        saved.id +
        ' to ' +
        archived +
        '. Its checkpoint, quota deadline and budgets are kept there. The completion gate can now own this folder.',
    );
  return 0;
}
async function reconcileStoppedWork(state, { inspect = false, interactive = false, stopping = () => false } = {}) {
  const recovery = await supervisorRecoveryBlock(state.root, { taskId: state.id });
  if (stopping()) return false;
  if (recovery) {
    state.status = 'blocked';
    state.stopReason = recovery.reason;
    state.stopDetail = { ...recovery, at: new Date().toISOString() };
    await saveTask(state);
    return false;
  }
  await inspectSavedProcessLogs(state);
  if (stopping()) return false;
  const record = state.interruption;
  if (!interruptionUnresolved(record)) return true;
  const list = record?.processes ?? [],
    unconfirmed = record?.terminationUnconfirmed ?? [];
  const pids = [
    ...new Set(
      [
        ...(Array.isArray(list) ? list : []).filter(p => p?.confirmed !== true).map(p => p?.pid),
        ...(Array.isArray(unconfirmed) ? unconfirmed : []).map(p => (typeof p === 'object' ? p?.pid : p)),
      ].filter(pid => Number.isSafeInteger(pid) && pid > 0),
    ),
  ];
  const live = pids.filter(pid => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code !== 'ESRCH';
    }
  });
  if (!inspect || !interactive || live.length) {
    state.status = 'blocked';
    state.stopReason = live.length
      ? 'Process termination is unconfirmed and recorded PID(s) are still alive; inspect owned processes before resuming: ' +
        live.join(', ')
      : !interactive && inspect
        ? 'Unconfirmed process cleanup requires a trusted interactive terminal after inspecting owned processes and descendants.'
        : 'Process termination remains unconfirmed; inspect owned processes and descendants, then explicitly resume --reconcile. A missing PID is not proof of tree cleanup.';
    await saveTask(state);
    return false;
  }
  const receipt = {
    ...record,
    reconciledAt: new Date().toISOString(),
    reconciliation: 'Explicit interactive --reconcile after process inspection; termination remains unconfirmed.',
  };
  state.interruption = receipt;
  state.interruptionHistory = [...(state.interruptionHistory ?? []), receipt].slice(-20);
  await saveTask(state);
  return true;
}

async function runGateHook(argv, stdin) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    console.log(JSON.stringify(await gateCommand(argv, { stdin, signal: controller.signal })));
    return 0;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

// Commands that act on a project folder. A mistyped path must not create a folder
// tree with a checkpoint in it (audit/fix) or report on a folder that is not there.
// Hook commands (gate, permit, guard) keep their own fail-open handling.
const FOLDER_COMMANDS = new Set([
  'preflight',
  'init',
  'install-hooks',
  'status',
  'audit',
  'fix',
  'resume',
  'pause',
  'archive',
  'accept',
  'doctor',
  'scan',
  'integrity',
  'supervisor',
]);
async function requireProjectFolder(root) {
  let info;
  try {
    info = await stat(root);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw Error('Folder not found: ' + root);
    throw error;
  }
  if (!info.isDirectory()) throw Error('Not a folder: ' + root);
}
export async function main(
  argv = process.argv.slice(2),
  {
    inspectAgent: diagnose = inspectAgent,
    inspectHookHealth: inspectHooks = inspectHookHealth,
    stdin = process.stdin,
    stderr = process.stderr,
  } = {},
) {
  let parsed;
  try {
    parsed = parseArguments(argv);
  } catch (error) {
    if (!stdin?.isTTY && argv[0] === 'permit') {
      console.log(JSON.stringify(permitFailure(argv.slice(1))));
      return 0;
    }
    if (!stdin?.isTTY && argv[0] === 'guard') {
      console.log(JSON.stringify(guardFailure(argv.slice(1))));
      return 0;
    }
    if (!stdin?.isTTY && argv[0] === 'gate') return runGateHook(argv.slice(1), stdin);
    throw error;
  }
  if (parsed.help) {
    console.log(HELP);
    return 0;
  }
  const { command, root, options, flags } = parsed;
  if (FOLDER_COMMANDS.has(command)) await requireProjectFolder(root);
  if (command === 'mcp') {
    await runMcpServer(options);
    return 0;
  }
  if (command === 'init') return initCommand(parsed);
  if (command === 'scan') return scanCommand(parsed);
  if (command === 'integrity') return integrityCommand(parsed);
  if (command === '--version') {
    console.log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  if (command === 'api-bridge') {
    const bridge = await startApiBridge(parsed);
    console.log('CHALKO API bridge | ' + bridge.baseUrl);
    await new Promise(done => {
      const stop = () => {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        void bridge.close().then(done);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }
  if (command === 'preflight') {
    const [readiness, hostContainment, hookHealth] = await Promise.all([
      projectReadiness(root, {
        options,
        harness: options.adapter ?? null,
        clientMode: options.clientMode ?? null,
        entry: flags.entry ?? 'cli',
      }),
      inspectWindowsJobContainment().catch(() => ({
        platform: process.platform,
        inspectable: false,
        inJob: null,
        killOnJobClose: null,
        limitFlags: null,
      })),
      inspectHooks(root).catch(() => null),
    ]);
    const safeRoot = sanitizeReportText(root);
    if (flags.json)
      console.log(
        JSON.stringify(sanitizeJsonStrings({ root: safeRoot, ...readiness, hostContainment, hookHealth }), null, 2),
      );
    else {
      const q = sanitizeReportText(quoteHintArg(root)),
        cmd = sanitizeReportText(chalkoCommand());
      console.log('CHALKO | Project preview\n' + safeRoot);
      console.log(
        readiness.files +
          (readiness.files === 1 ? ' source file | ' : ' source files | ') +
          sanitizeReportText(readiness.stack.join(', ') || 'No framework detected'),
      );
      if (readiness.adapterContract) {
        const c = readiness.adapterContract;
        if (flags.verbose) {
          const label = options.adapter
            ? c.displayName
            : 'Default runner preview: ' + c.displayName + ' (pass --agent <id> to preview another adapter)';
          console.log(
            'Adapter contract: ' +
              label +
              ' (' +
              c.clientMode +
              ', ' +
              c.platform +
              '/' +
              c.arch +
              ') | badges: ' +
              c.statusBadges.join(', '),
          );
          if (c.clientVersion) console.log('- Client version: ' + sanitizeReportText(c.clientVersion));
          if (c.qualificationNote) console.log('- Qualification: ' + sanitizeReportText(c.qualificationNote));
          console.log(
            '- Passive hooks: ' +
              (c.passiveHooksSupported ? 'supported' : 'unsupported (' + c.capabilities.passiveHooks.mode + ')') +
              ' | Supervisor wrapper: ' +
              (c.requiresSupervisorWrapper ? 'required' : 'optional for interactive'),
          );
          if (c.executionLifetimes) {
            console.log(
              '- Launcher-alive supervision: ' +
                c.executionLifetimes.launcherAlive.evidence +
                ' | Detached after launcher exit: ' +
                c.executionLifetimes.detachedAfterLauncherExit.evidence,
            );
          }
        } else {
          console.log(
            options.adapter
              ? 'Adapter: ' + c.displayName + ' (' + c.clientMode + ')'
              : 'Default runner: ' + c.displayName + ' (' + c.clientMode + '; pass --agent <id> to preview another)',
          );
          if (c.clientVersion) console.log('- Client version: ' + sanitizeReportText(c.clientVersion));
          if (c.requiresSupervisorWrapper) {
            console.log(
              '- Passive hooks: ' +
                (c.passiveHooksSupported ? 'supported' : 'unsupported (' + c.capabilities.passiveHooks.mode + ')') +
                ' | Supervisor wrapper: required',
            );
          }
        }
      }
      if (flags.verbose && hostContainment.killOnJobClose === true) {
        console.log(
          '- Host container: Windows Job Object (KILL_ON_JOB_CLOSE) active; `--background` / `supervisor start` descendants terminate when this runner exits unless kept alive (--watch or Wait-Process).',
        );
      }
      console.log('Required checks (' + readiness.checks.length + ')');
      for (const check of readiness.checks)
        console.log(
          '- ' +
            sanitizeReportText(check.id) +
            ': ' +
            sanitizeReportText(JSON.stringify(check.command)) +
            (check.blocked ? ' (blocked: ' + sanitizeReportText(check.blocked) + ')' : ''),
        );
      if (readiness.unrunTestScripts?.length)
        console.log(
          'Unconfigured test scripts (explicit coverage gap): ' +
            sanitizeReportText(readiness.unrunTestScripts.join(', ')),
        );
      if (readiness.coveredTestScripts?.length)
        console.log(
          'Test scripts whose files a required check already runs: ' +
            sanitizeReportText(readiness.coveredTestScripts.map(s => s.script + ' (via ' + s.by + ')').join(', ')),
        );
      if (readiness.review)
        console.log(
          'Review policy (' +
            readiness.review.entry +
            '): ' +
            readiness.review.reviewStrategy +
            ' / ' +
            readiness.review.reviewContext +
            ' | Budget-scope plan: minimum mandatory ' +
            readiness.review.minimumMandatoryCalls +
            ' call(s) (' +
            readiness.review.scopes +
            ' scopes' +
            (readiness.review.visualCalls ? ' + ' + readiness.review.visualCalls + ' visual' : '') +
            '), estimated full completion ~' +
            readiness.review.estimatedFullCompletionCalls +
            ' call(s) (includes smoke reserve ' +
            readiness.review.qualificationReserve +
            ', repair reserve ' +
            readiness.review.repairReserve +
            ', final visual ' +
            readiness.review.finalVerificationReserve +
            '), available workflow ' +
            readiness.review.availableWorkflowCalls,
        );
      if (readiness.review && readiness.routing) console.log(sanitizeReportText(routingSummary(readiness.routing)));
      console.log(
        'Rendered UI: ' +
          sanitizeReportText(readiness.ui.kind) +
          (readiness.ui.reason ? ' (' + sanitizeReportText(readiness.ui.reason) + ')' : ''),
      );
      for (const warning of readiness.warnings) console.log('- ' + sanitizeReportText(warning));
      if (hookHealth && !hookHealth.ok) {
        const firstIssue = hookHealth.issues?.[0] ? ' (' + sanitizeReportText(hookHealth.issues[0]) + ')' : '';
        console.log(
          '- Installed hook issue detected' +
            firstIssue +
            '. Run `' +
            cmd +
            ' doctor ' +
            q +
            ' --hooks-only` to inspect or reinstall hooks.',
        );
      }
      if (!flags.verbose) console.log('Pass --verbose for adapter qualification and host diagnostics.');
      const c = readiness.adapterContract;
      console.log('Preview complete. Next steps:');
      console.log('- Checks only: ' + cmd + ' audit ' + q + ' --checks-only --trust-checks');
      if (flags.entry === 'gate') {
        console.log(
          '- Stop-hook setup: see docs/COMPLETION-GATE.md for install-hooks --dry-run for the selected harness.',
        );
      } else if (readiness.runnerBlocker) {
        console.log('- Resolve the runner setup: ' + sanitizeReportText(readiness.runnerBlocker));
      } else if (c?.runnerSupported && readiness.review) {
        console.log(sanitizeReportText(preflightRunnerHint(cmd, q, readiness, options)));
      } else if (!options.checksOnly) {
        console.log(
          '- MCP/host setup: open "Connect a project" in the panel (`npm run dev`) to generate MCP + skill files.',
        );
      }
    }
    return 0;
  }
  if (command === 'accept') return acceptCommand(parsed, { stdin, stderr });
  // Harnesses always pipe the hook event; a terminal on stdin means a person typed the command, so explain instead of waiting.
  if ((command === 'gate' || command === 'permit' || command === 'guard') && stdin?.isTTY) {
    stderr.write(
      'chalko ' +
        command +
        ' is a hook entry point: it reads one ' +
        (command === 'gate' ? 'Stop' : 'PreToolUse') +
        ' event as JSON on stdin and prints one decision JSON.\nInstall it with: ' +
        chalkoCommand() +
        ' install-hooks <project> --harness claude|codex|antigravity|all --trust-checks\nSee docs/COMPLETION-GATE.md.\n',
    );
    return 2;
  }
  // Exactly one JSON object on stdout and exit 0; gate errors fail open inside gateCommand.
  if (command === 'gate') return runGateHook(parsed.argv, stdin);
  // Exactly one JSON object; any permit error yields the neutral (no-approval) answer.
  if (command === 'permit') {
    console.log(JSON.stringify(await permitCommand(parsed.argv)));
    return 0;
  }
  // Opt-in guard: exactly one JSON object; it denies or stays neutral, and errors stay neutral (fail-open tripwire).
  if (command === 'guard') {
    console.log(JSON.stringify(await guardCommand(parsed.argv)));
    return 0;
  }
  if (command === 'install-hooks') return installHooksCommand(parsed);
  if (command === 'supervisor') {
    if (parsed.operation === 'reconcile' && !stdin?.isTTY) {
      stderr.write(
        'Supervisor reconciliation requires a trusted interactive terminal after you inspect the owned processes and descendants. The prior termination receipt remains unconfirmed.\n',
      );
      return 2;
    }
    let status;
    try {
      status = await {
        start: r => startSupervisor(r, { inspectContainment: inspectWindowsJobContainment }),
        stop: stopSupervisor,
        status: supervisorStatus,
        reconcile: r =>
          reconcileSupervisorTermination(r, { confirmUnverifiedPid: flags.confirmUnverifiedPid === true }),
      }[parsed.operation](root);
    } catch (error) {
      throw friendlyMissingTask(error, root);
    }
    console.log(
      flags.json
        ? JSON.stringify(status, null, 2)
        : 'CHALKO supervisor | ' +
            status.phase +
            ' | ' +
            (status.running ? 'running' : 'stopped') +
            (status.reason ? ' | ' + status.reason : '') +
            (status.processExitPending ? ' | process exit pending' : '') +
            (status.containmentWarning ? '\nWarning: ' + status.containmentWarning : ''),
    );
    return parsed.operation === 'reconcile' && status.reconciled
      ? 0
      : ['failed', 'blocked'].includes(status.phase)
        ? 3
        : status.processExitPending
          ? 2
          : 0;
  }
  if (command === 'doctor') {
    if (
      Object.keys(options).some(k => k !== 'adapter' && k !== 'clientMode') ||
      Object.keys(flags).some(f => !['json', 'hooksOnly', 'text'].includes(f))
    )
      throw Error('Doctor accepts only folder, --agent, --client-mode, --hooks-only, --text and --json');
    if (flags.text && flags.json) throw Error('Choose --text or --json');
    if (flags.hooksOnly && (options.adapter || options.clientMode))
      throw Error('--hooks-only cannot be combined with --agent or --client-mode');
    if (flags.hooksOnly) {
      const hooks = await inspectHooks(root);
      if (flags.json)
        console.log(
          JSON.stringify(
            sanitizeJsonStrings({ root, hooks, providerInvoked: false, taskStateModified: false }),
            null,
            2,
          ),
        );
      else console.log(formatHookHealthText(hooks));
      return 0;
    }
    const adapter = options.adapter ?? 'antigravity';
    if (!['codex', 'claude', 'antigravity'].includes(adapter))
      throw Error(
        'Doctor supports codex, claude or antigravity; the SDK uses separate authentication. Use ' +
          chalkoCommand() +
          ' preflight <folder> --agent <id> to inspect other adapters offline',
      );
    const [capabilities, hooks] = await Promise.all([
      diagnose({ root, adapter, ...(options.clientMode ? { clientMode: options.clientMode } : {}) }),
      inspectHooks(root),
    ]);
    const combined = {
      ...capabilities,
      hooks,
      ...(adapter === 'antigravity' ? { qualificationNotes: ANTIGRAVITY_QUALIFICATION_NOTES } : {}),
    };
    if (flags.text) console.log(formatDoctorText(combined));
    else console.log(JSON.stringify(sanitizeJsonStrings(combined), null, 2));
    return 0;
  }
  if (command === 'status' && flags.statusline) {
    // A status bar shows one line and never an error: no task, or an unreadable checkpoint, is a line too (exit 0).
    let line;
    try {
      line = formatStatusLine(await statusReport(await readTaskSnapshot(root)));
    } catch (error) {
      try {
        const report = await statusBeforeTask(root, error);
        line = report ? formatStatusLine(report) : unavailableStatusLine(error);
      } catch (recordError) {
        line = unavailableStatusLine(recordError);
      }
    }
    console.log(line);
    return 0;
  }
  if (flags.card && (flags.json || flags.statusline))
    throw Error('Choose one output mode for status: default, --card/--markdown, --statusline or --json');
  if (command === 'status') {
    let snap;
    try {
      snap = await readTaskSnapshot(root);
    } catch (error) {
      const report = await statusBeforeTask(root, error);
      if (!report) throw friendlyMissingTask(error, root);
      if (flags.json) console.log(JSON.stringify(report, null, 2));
      else if (flags.card) console.log(formatEvidenceCard(report));
      else console.log('CHALKO | ' + report.gate.status + '\n' + report.stopReason);
      return report.gate.status === 'Blocked' ? 3 : 2;
    }
    if (flags.card) {
      const report = await statusReport(snap);
      console.log(formatEvidenceCard(report, { state: snap, observe: report.observe ?? null }));
      return report.gate.status === 'Verified' ? 0 : report.gate.status === 'Blocked' ? 3 : 2;
    }
    return print(snap, flags.json);
  }
  if (flags.background && ['audit', 'fix'].includes(command)) {
    const sup = await supervisorStatus(root);
    if (sup.running || sup.ownershipAmbiguous)
      throw Error(
        sup.ownershipAmbiguous
          ? sup.reason || 'Supervisor process ownership is unverified. Reconcile it before starting another task.'
          : 'A live supervisor already owns this folder. Stop it before replacing its task.',
      );
  }
  await privateDirectory(join(root, '.chalko'));
  const release = await ownCheckpoint(join(root, '.chalko/task.json'));
  let state,
    ownsTask = true;
  // The stop request and the termination outcome are separate checkpoint facts:
  // state.interruption.stopRequestedAt is saved before any process is stopped, then
  // terminationConfirmedAt (every owned tree verifiably gone) or terminationUnconfirmed
  // (PIDs without that evidence) after the bounded stop. A repeated SIGINT/SIGTERM
  // during the handler is counted and otherwise ignored: the first stop already
  // force-kills every owned tree, and Node's default handler would exit before the
  // outcome is written. Repeats are saved through one coalesced save, drained before
  // the lock is released; a repeat after that point is only noted on stderr. A third
  // signal forces an immediate exit without the record (contained checks still end
  // with their owner), and the handler exits on its own after HANDLER_LIMIT_MS.
  // The stop is final: this process refuses later launches and stops late starts.
  const HANDLER_LIMIT_MS = 10000;
  let interrupting = null,
    stopRecord = null,
    signals = 0,
    saving = null,
    saveAgain = false,
    finalizing = false;
  const note = text => {
    try {
      stderr.write('CHALKO: ' + text + '\n');
    } catch {}
  };
  // At most one checkpoint save in flight; later requests fold into one follow-up.
  const saveRecord = () => {
    if (!state) return Promise.resolve();
    if (saving) {
      saveAgain = true;
      return saving;
    }
    return (saving = (async () => {
      do {
        saveAgain = false;
        try {
          await saveTask(state);
        } catch (error) {
          note('interrupt record not saved: ' + error.message);
        }
      } while (saveAgain);
      saving = null;
    })());
  };
  const interrupt = signal => {
    signals++;
    if (interrupting) {
      if (signals >= 3) {
        note('third stop signal; forcing exit without waiting for the termination record.');
        process.exit(130);
      }
      note(
        'already stopping; waiting for owned processes to exit before recording the outcome. Send a third signal to force exit.',
      );
      if (!finalizing && stopRecord) {
        stopRecord.repeatedSignals++;
        void saveRecord();
      }
      return;
    }
    interrupting = (async () => {
      setTimeout(() => {
        note('stop handler exceeded ' + HANDLER_LIMIT_MS + ' ms; exiting without a complete record.');
        process.exit(130);
      }, HANDLER_LIMIT_MS).unref?.();
      const prior = interruptionUnresolved(state?.interruption) ? state.interruption : null;
      const record = (stopRecord = {
        signal,
        executionId: state?.execution?.id ?? null,
        stopRequestedAt: new Date().toISOString(),
        termination: 'pending',
        terminationConfirmedAt: null,
        terminationUnconfirmed: prior?.terminationUnconfirmed ?? null,
        processes: prior?.processes ?? null,
        repeatedSignals: 0,
      });
      // A checkpoint error must not prevent stopping the owned processes.
      if (state)
        try {
          if (prior) state.interruptionHistory = [...(state.interruptionHistory ?? []), prior].slice(-20);
          state.interruption = record;
          recordOperatorAction(state, 'interrupt');
          state.resumeAfterQuota ||= state.status === 'waiting_limit';
          state.status = state.active?.kind === 'repair' ? 'blocked' : 'paused';
          state.stopReason = 'User interrupted the CLI';
          state.pendingMutation ||= state.active?.kind === 'repair';
          accountExecution(state);
        } catch (error) {
          record.error = String(error?.message ?? error).slice(0, 500);
          note('interrupt checkpoint update failed: ' + record.error);
        }
      let processes = null;
      try {
        const stopped = await stopAllProcesses({ final: true, onStopRequested: saveRecord });
        // Children that registered while the stop ran are stopped too and reported.
        processes = [...stopped, ...(await lateProcessTerminations())];
      } catch (error) {
        note('process stop failed: ' + error.message);
      }
      if (Array.isArray(processes)) {
        record.processes = processes;
        record.terminationUnconfirmed = processes.filter(p => p?.confirmed !== true).map(p => p?.pid ?? null);
        record.termination = record.terminationUnconfirmed.length ? 'unconfirmed' : 'confirmed';
        if (!record.terminationUnconfirmed.length) record.terminationConfirmedAt = new Date().toISOString();
      } else {
        record.termination = 'unknown';
        record.processes = null;
        record.terminationUnconfirmed = null;
      }
      if (state) {
        const observed =
          state.interruption !== record && interruptionUnresolved(state.interruption) ? state.interruption : prior;
        if (!observed) state.interruption = record;
        else {
          // Stopping this invocation cannot confirm termination of an earlier process tree.
          state.interruptionHistory = [...(state.interruptionHistory ?? []), record].slice(-20);
          state.interruption =
            record.termination === 'confirmed'
              ? observed
              : {
                  ...record,
                  termination: 'unconfirmed',
                  processes: [
                    ...(Array.isArray(observed.processes) ? observed.processes : []),
                    ...(record.processes ?? []),
                  ],
                  terminationUnconfirmed: [
                    ...(Array.isArray(observed.terminationUnconfirmed) ? observed.terminationUnconfirmed : []),
                    ...(record.terminationUnconfirmed ?? []),
                  ],
                };
        }
      }
      await saveRecord();
      while (saving) await saving;
      finalizing = true;
      try {
        await release();
      } catch (error) {
        note('checkpoint lock not released: ' + error.message);
      }
      process.exit(130);
    })();
  };
  const onSigint = () => interrupt('SIGINT'),
    onSigterm = () => interrupt('SIGTERM');
  if (!flags.background) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }
  try {
    if (command === 'audit' || command === 'fix') {
      let existingPath = null;
      try {
        existingPath = await checkpointLocation(root);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      if (existingPath && !flags.new)
        throw Error(
          'Checkpoint exists. Use resume, or --new to archive and start another task.' +
            (command === 'fix' ? ' To enable repairs on a saved audit, use resume --mode fix.' : ''),
        );
      if (existingPath) {
        const prior = await readTaskSnapshot(root);
        if (!(await reconcileStoppedWork(prior, { inspect: flags.reconcile, interactive: stdin?.isTTY }))) {
          state = prior;
          return print(state, flags.json);
        }
        // Retain the active checkpoint until createTask prepares and atomically
        // saves its replacement. A failed preparation may leave this safe copy.
        await privateDirectory(join(root, '.chalko/history'));
        await copyFile(
          existingPath,
          join(root, '.chalko/history', Date.now() + '-' + randomUUID() + '.json'),
          constants.COPYFILE_EXCL,
        );
      }
      if (!existingPath) {
        const recovery = await supervisorRecoveryBlock(root);
        if (recovery) throw Error(recovery.reason);
      }
      state = await createTask(root, command, options);
    } else {
      let saved;
      try {
        saved = await loadTask(root);
      } catch (error) {
        throw friendlyMissingTask(error, root);
      }
      const previousAdapter = saved.options.adapter;
      const models = { ...saved.options.models };
      for (const [tier, profile] of Object.entries(options.models ?? {}))
        models[tier] = { ...models[tier], ...profile };
      const merged = { ...saved.options, ...options, models };
      if (flags.promoteAudit) {
        if (saved.origin === 'gate' || !['audit', 'fix'].includes(saved.mode))
          throw Error('--mode fix requires a saved CLI audit or fix task');
        if (saved.auditScope === 'partial' || merged.partialAudit)
          throw Error('A partial audit cannot be promoted to full repair');
        if (merged.checksOnly) throw Error('A checks-only audit requires explicit --with-review to enable repairs');
        assertTaskPolicy('fix', resolveExecutionOptions(merged), await discover(root));
        if (interrupting) {
          await interrupting;
          return 130;
        }
      }
      // Archive refuses before taking the task, so a refusal never rewrites the checkpoint it protects.
      if (command === 'archive') return await archiveIdleTask(saved, root, flags.json);
      state = saved;
      state.options = merged;
      if (Object.keys(options.models ?? {}).length) recordRoutingOverride(state);
      if (command === 'pause') {
        recordOperatorAction(state, 'pause');
        state.resumeAfterQuota ||= state.status === 'waiting_limit';
        state.status = 'paused';
        state.stopReason = 'User paused';
        await saveTask(state);
        return print(state, flags.json);
      }
      const reconciled =
        command !== 'resume' ||
        (await reconcileStoppedWork(state, {
          inspect: flags.reconcile,
          interactive: stdin?.isTTY,
          stopping: () => Boolean(interrupting),
        }));
      if (interrupting) {
        await interrupting;
        return 130;
      }
      if (!reconciled) return print(state, flags.json);
      if (state.pendingMutation && !flags.reconcile) return print(state, flags.json);
      if (flags.reconcile) {
        recordOperatorAction(state, 'reconcile');
        state.pendingMutation = false;
        state.stopReason = null;
        if (state.repairApplication?.status === 'interrupted') state.repairApplication.status = 'reconciled_unverified';
        if (state.mutationAttempt) state.mutationAttempt.reconciledAt = new Date().toISOString();
      }
      if (command === 'resume' && options.adapter !== undefined) selectProviderQuota(state, previousAdapter);
      if (flags.recheckScope) await requestScopeRecheck(state, flags.recheckScope, flags.reviewSupport);
      if (interrupting) {
        await interrupting;
        return 130;
      }
      const promoting = flags.promoteAudit && state.mode === 'audit';
      if (promoting) {
        state.mode = 'fix';
        recordOperatorAction(state, 'promote-audit');
      }
      if (
        promoting ||
        options.trustChecks !== undefined ||
        options.improveUX !== undefined ||
        options.repairStrategy !== undefined
      )
        await recordTaskAuthority(state);
      if (promoting || flags.recheckScope) await saveTask(state);
      if (interrupting) {
        await interrupting;
        return 130;
      }
      if (state.status !== 'waiting_limit')
        state.status = state.resumeAfterQuota && Date.parse(state.retryAt) > Date.now() ? 'waiting_limit' : 'pending';
    }
    if (flags.background) {
      state.backgroundRequestedAt = new Date().toISOString();
      await saveTask(state);
      // The detached worker must acquire this checkpoint itself. Never hand off
      // while this short-lived launcher still holds its task lock.
      await release();
      ownsTask = false;
      const supervisor = await startSupervisor(root, { inspectContainment: inspectWindowsJobContainment });
      if (supervisor.taskId !== state.id)
        throw Error('Supervisor is attached to a different task; inspect local status');
      const report = await statusReport(await readTaskSnapshot(root)),
        output = { ...report, background: { requested: true, supervisor } };
      if (flags.json) console.log(JSON.stringify(output, null, 2));
      else
        console.log(
          'CHALKO | ' +
            report.gate.status +
            ' | background supervisor ' +
            supervisor.pid +
            ' (' +
            supervisor.phase +
            ')\n' +
            report.root +
            (supervisor.containmentWarning ? '\nWarning: ' + supervisor.containmentWarning : '') +
            '\nUse status to inspect progress; process startup is not proof of completion.',
        );
      return report.gate.status === 'Verified' ? 0 : report.gate.status === 'Blocked' ? 3 : 2;
    }
    do {
      state = await runTask(state);
      if (!flags.watch || state.status !== 'waiting_limit' || state.pendingMutation) break;
      // A running supervisor can wait; no claim of waking a closed terminal/host.
      const reset = Date.parse(state.retryAt);
      if (!Number.isFinite(reset)) {
        state.status = 'blocked';
        state.stopReason = 'Saved quota wait has no valid reset deadline; automatic watch stopped';
        await saveTask(state);
        break;
      }
      const wait = Math.max(0, reset - Date.now());
      await new Promise(done => setTimeout(done, Math.min(wait, 30000)));
    } while (flags.watch && state.status === 'waiting_limit');
    // A run that completed here without an interrupt supersedes an earlier interrupt record.
    if (
      state.interruption !== undefined &&
      !interrupting &&
      !interruptionUnresolved(state.interruption) &&
      !['paused', 'waiting_limit', 'blocked'].includes(state.status) &&
      !state.pendingMutation
    ) {
      delete state.interruption;
      await saveTask(state);
    }
    return await print(state, flags.json);
  } catch (error) {
    if (error.code === 'invalid_scope_recheck') throw error;
    // A failure during an in-progress interrupt keeps the paused record, but is
    // printed and saved with it rather than lost.
    if (interrupting) {
      note('error while stopping after an interrupt: ' + error.message);
      if (state?.interruption && !finalizing) {
        state.interruption.error = String(error.message).slice(0, 500);
        void saveRecord();
      }
    } else if (state && ownsTask) {
      state.status = 'blocked';
      state.stopReason = error.message;
      await saveTask(state);
    }
    throw error;
  } finally {
    // Keep the signal handlers and checkpoint lock until an in-progress interrupt
    // has written its termination outcome; that handler ends the process itself.
    if (interrupting) await interrupting;
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    await release();
  }
}
if (isDirectModule(import.meta.url))
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(
        'CHALKO: ' +
          String(error?.message ?? error)
            .split(/\r?\n/)
            .map(sanitizeReportText)
            .join('\n'),
      );
      process.exitCode = 1;
    });
