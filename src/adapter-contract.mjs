/** Shared declarative adapter and harness capability contract (browser-safe ESM).
 * One source for runtime execution guards, doctor/preflight diagnostics, setup exports
 * and the control panel. Protocol support and live verification are kept separate, and
 * unsupported or unknown capabilities never fall back silently to another provider.
 */

export const CAPABILITY_KEYS = Object.freeze([
  'sourceReview',
  'fileEditOrProposal',
  'visualInput',
  'sessionResume',
  'passiveHooks',
  'supervisorWrapperRequirement',
  'quotaDeadlineMetadata',
  'usageAccounting',
  'modelEffortSelection',
  'processCancelAndTermination',
]);

export const EVIDENCE_LEVELS = Object.freeze({
  NATIVE_VERIFIED: 'native-verified',
  PROTOCOL_SYNTHETIC: 'protocol-synthetic',
  UNSUPPORTED_OR_UNKNOWN: 'unsupported-or-unknown',
});

export const SUPPORT_BADGES = Object.freeze([
  'native_verified',
  'protocol_synthetic',
  'unsupported_or_unknown',
  'requires_supervisor_wrapper',
]);

// The one Claude Code profile that was run live end to end. Matching requires an exact
// client version, model, effort, platform and architecture; any other profile stays
// protocol-level (offline tests only).
export const CLAUDE_VERIFIED_EVIDENCE = Object.freeze({
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  clientVersion: '2.1.325',
  platform: 'win32',
  arch: 'x64',
  scope:
    'One fixed web-app task (API checks, rendered UI checks and four UX review criteria, graded by an independent static-and-visual reviewer) with no unknown-usage calls. Not repeated on other tasks, models or platforms.',
});

// The one Codex profile observed live. The launching runner stayed alive for the whole
// run, so this says nothing about detached continuation.
export const CODEX_LAUNCHER_ALIVE_EVIDENCE = Object.freeze({
  model: 'gpt-6-astra',
  effort: 'medium',
  clientVersion: '0.169.0-alpha.11.1',
  clientMode: 'codex-exec',
  platform: 'win32',
  arch: 'x64',
  nodeVersion: '24.15.0',
  launcherLifetime: 'launcher-alive-wait-process',
  scope:
    'One isolated async-worker backend task on Node 24.15.0, with the launching runner kept alive via Wait-Process. Does not prove independent detached operation after launcher exit, IDE/App integration, UI/UX quality or natural quota recovery.',
});

export const ANTIGRAVITY_PINNED = Object.freeze({
  version: '1.5.3',
  platform: 'win32',
  arch: 'x64',
  size: 225159320,
  sha256: '47b1bec8c4a6d4afa1587177530e329cee4f5c6e76573a12ac9ab47b846e50e6',
  models: Object.freeze(['gemini-3.8-flash-low']),
});

export const PROVIDER_MODEL_CATALOG = Object.freeze({
  advisory: true,
  verifiedOn: '2026-11-20',
  claude: Object.freeze({
    frontier: 'claude-fable-5-2',
    deep: 'claude-opus-5-5',
    standard: 'claude-sonnet-5-5',
    fast: 'claude-haiku-5-5',
    models: Object.freeze(['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']),
    promptGuidance:
      'Use contract-first prompts with explicit file paths, acceptance checks and stop conditions; current Claude models (claude-fable-5-2, claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5) use adaptive thinking modulated via --effort rather than manual thinking budgets.',
  }),
  codex: Object.freeze({
    deep: 'gpt-6.2-astra',
    standard: 'gpt-6.2-sol',
    historicalPinned: 'gpt-6-astra',
    models: Object.freeze(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra']),
    promptGuidance:
      'Keep prompts concise, evidence-grounded and scoped to target files and checks; set reasoning depth via --model and -c model_reasoning_effort=<level> instead of chain-of-thought boilerplate.',
  }),
  antigravity: Object.freeze({
    nativeQualified: 'gemini-3.8-flash-low',
    standard: 'gemini-4-neon-high',
    fast: 'gemini-4-hydrogen-medium',
    deep: 'gemini-4-argon-high',
    models: Object.freeze([
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-4-argon-low',
      'gemini-4-argon-medium',
      'gemini-4-argon-high',
      'gemini-4-hydrogen-low',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-xhigh',
      'gemini-3.8-flash-low',
      'gemini-3.8-flash-medium',
      'gemini-3.8-flash-high',
      'claude-opus-5-5-low',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-low',
      'claude-sonnet-5-5-medium',
      'claude-sonnet-5-5-high',
      'gpt-oss-120b-medium',
    ]),
    promptGuidance:
      'Automated Antigravity qualification remains pinned to gemini-3.8-flash-low on CLI 1.5.3. Keep prompts direct with explicit read-only vs workspace-edit boundaries and verification steps; Gemini 4 Neon/Hydrogen/Argon CLI models are advisory until native qualification.',
  }),
});

export const SUPPORTED_RUNTIME_ADAPTERS = Object.freeze([
  'claude',
  'codex',
  'antigravity',
  'antigravity-sdk',
  'api',
  'opencode',
]);

const cap = (supported, evidence, mode, note, extra = {}) =>
  Object.freeze({ supported, evidence, mode, note, ...extra });

function claudePinnedMatch({ clientVersion, model, effort, platform = 'win32', arch = 'x64' } = {}) {
  const version =
    typeof clientVersion === 'string'
      ? clientVersion
          .replace(/^Claude Code\s+/i, '')
          .replace(/\s+\(Claude Code\)$/i, '')
          .trim()
      : null;
  return (
    version === CLAUDE_VERIFIED_EVIDENCE.clientVersion &&
    model === CLAUDE_VERIFIED_EVIDENCE.model &&
    effort === CLAUDE_VERIFIED_EVIDENCE.effort &&
    platform === 'win32' &&
    arch === 'x64'
  );
}

const claudeProfileLabel =
  'Claude Code ' +
  CLAUDE_VERIFIED_EVIDENCE.clientVersion +
  ' with ' +
  CLAUDE_VERIFIED_EVIDENCE.model +
  ' at ' +
  CLAUDE_VERIFIED_EVIDENCE.effort +
  ' effort on ' +
  CLAUDE_VERIFIED_EVIDENCE.platform +
  '/' +
  CLAUDE_VERIFIED_EVIDENCE.arch;

/** Explain why a Claude context does or does not match the one verified profile.
 * Values that were never supplied are reported as not detected/selected, not as mismatches.
 */
function claudeQualificationNote({ clientVersion, model, effort, platform = 'win32', arch = 'x64' } = {}) {
  if (claudePinnedMatch({ clientVersion, model, effort, platform, arch }))
    return 'Matches the verified profile: ' + claudeProfileLabel + ', on one fixed web-app task only.';
  const version =
    typeof clientVersion === 'string'
      ? clientVersion
          .replace(/^Claude Code\s+/i, '')
          .replace(/\s+\(Claude Code\)$/i, '')
          .trim()
      : null;
  const reasons = [];
  const check = (label, actual, expected, missing) => {
    if (actual === null || actual === undefined || actual === '') reasons.push(label + ' ' + missing);
    else if (actual !== expected) reasons.push(label + ' ' + actual + ' differs from ' + expected);
  };
  check('client version', version, CLAUDE_VERIFIED_EVIDENCE.clientVersion, 'not detected');
  check('model', model, CLAUDE_VERIFIED_EVIDENCE.model, 'not selected');
  check('effort', effort, CLAUDE_VERIFIED_EVIDENCE.effort, 'not selected');
  check(
    'platform',
    platform + '/' + arch,
    CLAUDE_VERIFIED_EVIDENCE.platform + '/' + CLAUDE_VERIFIED_EVIDENCE.arch,
    'unknown',
  );
  return (
    'The verified profile could not be matched: ' +
    reasons.join('; ') +
    '. Live verification covers only ' +
    claudeProfileLabel +
    '.'
  );
}

function claudeCapabilities(context = {}) {
  const pinned = claudePinnedMatch(context);
  const ev = pinned ? EVIDENCE_LEVELS.NATIVE_VERIFIED : EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC;
  const scopeNote = pinned
    ? 'Verified live with ' + claudeProfileLabel + ', on one fixed web-app task only.'
    : 'Protocol and offline tests passed; the context could not be matched to the verified live profile (see qualificationNote).';
  const versionStr =
    typeof context.clientVersion === 'string'
      ? context.clientVersion
          .replace(/^Claude Code\s+/i, '')
          .replace(/\s+\(Claude Code\)$/i, '')
          .trim()
      : null;
  let usageScope = 'session_cumulative',
    usageSupported = true,
    usageEvidence = ev;
  const m = versionStr ? /^(\d+)\.(\d+)\.(\d+)/.exec(versionStr) : null;
  if (m) {
    const [, maj, min, pat] = m.map(Number);
    if (maj < 2 || (maj === 2 && (min < 1 || (min === 1 && pat < 248)))) {
      usageSupported = false;
      usageScope = null;
      usageEvidence = EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN;
    } else if (maj === 2 && min === 1 && pat < 277) usageScope = 'call';
  }
  return Object.freeze({
    sourceReview: cap(true, ev, 'tools-or-inline', scopeNote),
    fileEditOrProposal: cap(
      true,
      ev,
      'native-and-proposal',
      'Native file tools (Read/Glob/Grep/Edit/Write with protected-path deny rules) plus read-only edit proposals. ' +
        scopeNote,
    ),
    visualInput: cap(
      true,
      ev,
      'stream-json-base64',
      'Images sent inline via stream-json base64 content; host still owns layout capture metrics.',
    ),
    sessionResume: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'session-id',
      'Supports --resume <uuid> for interrupted runs; natural multi-day quota wait/resume remains synthetic/unproven.',
    ),
    passiveHooks: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'project-hooks',
      'Project-scoped .claude/settings.local.json Stop + UserPromptSubmit hooks require an active interactive Claude session.',
    ),
    supervisorWrapperRequirement: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'optional-for-unattended',
      'Interactive sessions use passive hooks; headless/unattended wait-after-quota requires chalko supervisor wrapper.',
      { required: false, requiredForUnattended: true, code: 'optional-supervisor-for-unattended' },
    ),
    quotaDeadlineMetadata: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'stream-json-rate-limit',
      'Typed rate_limit_event.resetsAt during execution; no preflight doctor quota endpoint (doctor remains unknown).',
    ),
    usageAccounting: cap(
      usageSupported,
      usageEvidence,
      usageScope ?? 'unsupported',
      usageSupported
        ? 'Reported via modelUsage / normalized telemetry (' + usageScope + ').'
        : 'Claude Code <2.1.248 lacks qualified restricted/usage scope.',
    ),
    modelEffortSelection: cap(
      true,
      ev,
      'explicit-cli-flags',
      'Explicit --model and --effort forwarded to CLI; no silent downgrade.',
    ),
    processCancelAndTermination: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'managed-process-tree',
      'Windows job-object / POSIX process-group termination + verification receipt; POSIX descendant confirmation has documented limits.',
    ),
  });
}

function codexPinnedLauncherAliveMatch({
  clientVersion,
  clientMode = 'codex-exec',
  model,
  effort,
  platform = 'win32',
  arch = 'x64',
} = {}) {
  const version = typeof clientVersion === 'string' ? clientVersion.replace(/^codex-cli\s+/i, '').trim() : null;
  return (
    clientMode === 'codex-exec' &&
    version === CODEX_LAUNCHER_ALIVE_EVIDENCE.clientVersion &&
    model === CODEX_LAUNCHER_ALIVE_EVIDENCE.model &&
    effort === CODEX_LAUNCHER_ALIVE_EVIDENCE.effort &&
    platform === 'win32' &&
    arch === 'x64'
  );
}

function codexCapabilities({ clientMode = 'codex-exec' } = {}) {
  const execMode = clientMode === 'codex-exec';
  return Object.freeze({
    sourceReview: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'tools-or-inline',
      'Supports read-only sandbox tools and inline-small review; live full-product run unproven.',
    ),
    fileEditOrProposal: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'native-and-proposal',
      'Supports workspace-write repair (--sandbox workspace-write, network off) and read-only edit proposals; isolated MCP overrides verified.',
    ),
    visualInput: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'argv-png-files',
      'Supports --image PNG attachments in visual-review purpose (protocol/offline tested).',
    ),
    sessionResume: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'exec-resume',
      'Supports thread_id / exec resume with repeated sandbox config overrides.',
    ),
    passiveHooks: execMode
      ? cap(
          false,
          EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
          'unsupported',
          'Headless `codex exec` does NOT trigger passive project SessionStart/Stop hooks (.codex/hooks.json). Requires supervisor wrapper.',
        )
      : cap(
          true,
          EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
          'project-hooks',
          'Interactive Codex CLI loads trusted .codex/hooks.json (Stop + UserPromptSubmit). Live client session not tested.',
        ),
    supervisorWrapperRequirement: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      execMode ? 'requires-supervisor-wrapper' : 'optional-for-unattended',
      execMode
        ? '`codex exec` requires `chalko supervisor` wrapper; inside kill-on-close Windows Job Objects/short-lived runners, a long-lived runner keeping the parent alive (--watch or waiting on supervisor) is required.'
        : 'Interactive session uses passive hooks while open; closed-host resume requires `chalko supervisor` wrapper.',
      { required: execMode, requiredForUnattended: true, code: 'requires-supervisor-wrapper' },
    ),
    quotaDeadlineMetadata: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'app-server-limits',
      execMode
        ? 'Preflight `codex app-server` probes general-account or slug limits, but bare `codex exec` output alone emits no typed reset deadline (`exec_has_no_typed_quota`). Natural exhaust -> wait -> auto-resume unproven.'
        : 'Requires isolated `codex app-server` metadata probe; live non-Claude reset resume unproven.',
    ),
    usageAccounting: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'turn',
      'Turn-level usage reported via turn.completed; multi-turn cumulative savings unproven.',
    ),
    modelEffortSelection: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'explicit-cli-flags',
      'Explicit --model and model_reasoning_effort; refuses per-call --max-budget-usd and ambiguous quota buckets.',
    ),
    processCancelAndTermination: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'managed-process-tree',
      'Managed process tree termination and owner receipt; POSIX nested process group confirmation remains limited.',
    ),
  });
}

function antigravityCapabilities({
  clientMode = 'antigravity-cli',
  clientVersion = null,
  model = null,
  platform = 'win32',
  arch = 'x64',
} = {}) {
  const desktop = clientMode === 'antigravity-desktop' || clientMode === 'desktop';
  const versionMissing = !clientVersion,
    modelMissing = !model;
  const pinnedPlatform = platform === ANTIGRAVITY_PINNED.platform && arch === ANTIGRAVITY_PINNED.arch;
  const compatibleVersion = versionMissing || clientVersion === ANTIGRAVITY_PINNED.version;
  const compatibleModel = modelMissing || ANTIGRAVITY_PINNED.models.includes(model);
  const cliQualified = !desktop && pinnedPlatform && compatibleVersion && compatibleModel;
  const cliNativeVerified = cliQualified && !versionMissing && !modelMissing;
  if (desktop) {
    return Object.freeze({
      sourceReview: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'mcp-host-only',
        'Antigravity Desktop/IDE runs via workspace skill + MCP queue bridge under host permissions; desktop execution is unverified.',
      ),
      fileEditOrProposal: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'mcp-host-only',
        'Desktop edits belong to host tools; automated native repair runner is not qualified for App/IDE.',
      ),
      visualInput: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'unsupported',
        'Desktop image/multimodal bridge path is unqualified.',
      ),
      sessionResume: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'unverified-app-sidecar',
        'App sidecar (`agentapi send-message`) is deferred and unverified; MCP cannot wake a stopped host.',
      ),
      passiveHooks: cap(
        true,
        EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
        'workspace-hooks',
        'Documented `.agents/hooks.json` workspace format checked; installed desktop execution unverified.',
      ),
      supervisorWrapperRequirement: cap(
        true,
        EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
        'requires-supervisor-wrapper',
        'MCP bridge and passive hooks cannot resume a stopped App/IDE; external supervisor/sidecar contract remains unqualified.',
        { required: true, requiredForUnattended: true, code: 'requires-supervisor-wrapper' },
      ),
      quotaDeadlineMetadata: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'unsupported',
        'CLI shared-family quota metadata does not cover App/Desktop binding or typed reset waits.',
      ),
      usageAccounting: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'unknown',
        'Desktop usage is unobserved and cannot satisfy token caps.',
      ),
      modelEffortSelection: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'advisory',
        'MCP queue routing is advisory only; desktop host model/effort selection is outside CHALKO control.',
      ),
      processCancelAndTermination: cap(
        false,
        EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
        'unverified',
        'Desktop conversation termination is outside CLI child tree supervision.',
      ),
    });
  }
  const execEvidence = cliNativeVerified
    ? EVIDENCE_LEVELS.NATIVE_VERIFIED
    : cliQualified
      ? EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC
      : EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN;
  const whyCli = cliNativeVerified
    ? 'Qualified on pinned Windows x64 Antigravity CLI 1.5.3 with gemini-3.8-flash-low for serial inline review only.'
    : cliQualified
      ? 'Supported on Windows x64 only when explicit CLI 1.5.3 and --model gemini-3.8-flash-low are verified/selected; missing version or model stays unverified.'
      : 'Requires pinned Windows x64 CLI 1.5.3 and gemini-3.8-flash-low (other versions/platforms/models are unqualified).';
  return Object.freeze({
    sourceReview: cap(cliQualified, execEvidence, 'inline-only', whyCli, {
      models: ANTIGRAVITY_PINNED.models,
      build: ANTIGRAVITY_PINNED,
    }),
    fileEditOrProposal: cap(
      cliQualified,
      cliQualified ? EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC : EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'edit-proposal-only',
      'Read-only host-applied edit proposals only; native file write mode (`readOnly: false`) is unsupported and refused.',
    ),
    visualInput: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unsupported',
      'Visual image inputs are unsupported and rejected on Antigravity CLI.',
    ),
    sessionResume: cap(
      cliQualified,
      cliQualified ? EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC : EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'acp-load-session',
      'ACP session/load supported in protocol when agentCapabilities.loadSession=true; natural quota auto-resume unproven.',
    ),
    passiveHooks: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'workspace-hooks',
      'Project `.agents/hooks.json` (PreToolUse permit + Stop gate); live CLI hook execution observed only in bounded probes.',
    ),
    supervisorWrapperRequirement: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'requires-supervisor-wrapper',
      'Unattended multi-round recovery or wakeup requires `chalko supervisor`; typed Antigravity reset contract is absent.',
      { required: true, requiredForUnattended: true, code: 'requires-supervisor-wrapper' },
    ),
    quotaDeadlineMetadata: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'metadata-doctor-no-reset',
      'Doctor reads shared-family quota windows on CLI 1.5.3, but ACP/runner has NO typed reset contract (`typedResetContract: false`).',
    ),
    usageAccounting: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unknown',
      'Native ACP usage counters remain unqualified (`--max-tokens` and `--max-budget-usd` refused).',
    ),
    modelEffortSelection: cap(
      cliQualified,
      execEvidence,
      'pinned-model-id-only',
      'Only `gemini-3.8-flash-low` on CLI 1.5.3 is qualified; separate `--effort` flag is rejected.',
    ),
    processCancelAndTermination: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'managed-process-tree',
      'ACP child tree termination and binary hash verification enforced before launch.',
    ),
  });
}

function antigravitySdkCapabilities() {
  return Object.freeze({
    sourceReview: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'python-bridge-tools',
      'Isolated Python bridge (google-antigravity 0.1.22) with host-manifest read_file; protocol/offline tested only.',
    ),
    fileEditOrProposal: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'sha-pinned-write-tool',
      'Host-filtered writableFiles excluding protected validation paths via SHA-checked write_file; offline tested.',
    ),
    visualInput: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unsupported',
      'Multimodal visual review inputs are not supported by the SDK bridge.',
    ),
    sessionResume: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'uuid-conversation',
      'UUID conversation_id RESUME mode inside .chalko/antigravity-sdk/sessions (separate from CLI credentials).',
    ),
    passiveHooks: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unsupported',
      'All CLI hooks, plugins and builtins are disabled in bridge execution (`hooks=[]`).',
    ),
    supervisorWrapperRequirement: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'requires-supervisor-wrapper',
      'Uses separate Gemini/Vertex API credentials and requires `chalko supervisor` wrapper for unattended wait/resume across quota stops.',
      { required: true, requiredForUnattended: true, code: 'requires-supervisor-wrapper' },
    ),
    quotaDeadlineMetadata: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'stop-reason-quota-no-retryAt',
      'Detects `StopReason.QUOTA_EXHAUSTED` as `status: quota` without provider `retryAt`; harness applies bounded access checks (`QUOTA_RECHECK_MS`).',
    ),
    usageAccounting: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'turn',
      'Extracts `usage_metadata` token counts cleanly when valid; reports `unknown` when missing.',
    ),
    modelEffortSelection: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'explicit-model-and-thinking-level',
      'Requires explicit `gemini-*` model when `effort` (`minimal..extra_high`) is set.',
    ),
    processCancelAndTermination: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'managed-process-tree',
      'Terminates child Python bridge tree on abort/timeout and attaches termination confirmation outcome.',
    ),
  });
}

function apiCapabilities() {
  return Object.freeze({
    sourceReview: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'inline-only',
      'Inline-small Chat Completions review only; no native repository file tools.',
    ),
    fileEditOrProposal: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'edit-proposal-only',
      'Read-only JSON edit proposals only (`readOnly: false` native repair rejected as `api_tools_unavailable`).',
    ),
    visualInput: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'api-base64',
      'Base64 PNG attachments for `visual-review` over Chat Completions multimodal messages.',
    ),
    sessionResume: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'stateless',
      'HTTP Chat Completions is stateless per call (`sessionId: null`); checkpoints preserve task state instead.',
    ),
    passiveHooks: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unsupported',
      'Direct API adapter has no client passive hook layer.',
    ),
    supervisorWrapperRequirement: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'requires-supervisor-wrapper',
      'Unattended backoff/Retry-After resumption across HTTP 429 windows requires `chalko supervisor` or `--watch`.',
      { required: true, requiredForUnattended: true, code: 'requires-supervisor-wrapper' },
    ),
    quotaDeadlineMetadata: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'http-429-retry-after',
      'Separates HTTP 402/billing (`blocked`), 429 `Retry-After` (`quota` + `retryAt`), transient DeepSeek/QPS `429` (`api_throttle_backoff`), and unclassified HTTP/transport errors.',
    ),
    usageAccounting: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'call',
      'Normalizes `prompt_tokens`/`completion_tokens`; rejects incomplete usage under `--max-tokens`.',
    ),
    modelEffortSelection: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'request-model-and-reasoning-effort',
      'Sends exact `model` and optional `reasoning_effort` over explicit HTTPS or loopback endpoint.',
    ),
    processCancelAndTermination: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'abort-controller',
      'Tracks active `AbortController` requests via `stopApiRequests` and request signal cancellation.',
    ),
  });
}

function opencodeCapabilities() {
  return Object.freeze({
    sourceReview: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'inline-only',
      'Pinned OpenCode 1.18.31 anonymous Zen transport with inline-small review only; tools denied (`OPENCODE_PERMISSION: * deny`).',
    ),
    fileEditOrProposal: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'edit-proposal-only',
      'Read-only edit proposals only (`readOnly: false` rejected).',
    ),
    visualInput: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unsupported',
      'Visual image inputs are unsupported and rejected (`opencode_inline_only`).',
    ),
    sessionResume: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'ses-id-relay',
      'Resumes `ses_*` sessions via isolated DB and single-session loopback relay check.',
    ),
    passiveHooks: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unsupported',
      'Isolated runtime explicitly disables project config, plugins and skills.',
    ),
    supervisorWrapperRequirement: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'requires-supervisor-wrapper',
      'Anonymous 429 Wait/Retry-After recovery across terminal exits requires `chalko supervisor` or `--watch`.',
      { required: true, requiredForUnattended: true, code: 'requires-supervisor-wrapper' },
    ),
    quotaDeadlineMetadata: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'relay-429-retry-after',
      'Relay classifies HTTP 402/billing (`blocked`), strict RFC `Retry-After` (`quota` + `retryAt`), and `429` without deadline (`unknown`).',
    ),
    usageAccounting: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unknown',
      'Auxiliary and failed step usage is unqualified (`--max-tokens` and `--max-budget-usd` refused).',
    ),
    modelEffortSelection: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'built-in-anonymous-models-only',
      'Allowlist of `opencode/<free-model>` only; `--effort` refused (`opencode_variant_unqualified`).',
    ),
    processCancelAndTermination: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'managed-process-tree',
      'Terminates child OpenCode tree, closes relay connections, and reports termination outcome.',
    ),
  });
}

function mcpHarnessCapabilities(harness) {
  const labels = {
    cursor: 'Cursor',
    deepseek: 'DeepSeek Harness',
    omp: 'OMP (Oh My Pi)',
    'opencode-v2': 'OpenCode 2',
    generic: 'Generic MCP client',
  };
  const name = labels[harness] || harness;
  return Object.freeze({
    sourceReview: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'mcp-host-only',
      name +
        ' executes inspections using its own host tools via the stdio MCP queue; CHALKO has no native runner for it.',
    ),
    fileEditOrProposal: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'mcp-host-only',
      'Repairs stay disabled in MCP setup by default and rely on host permissions when enabled with `--allow-repair`.',
    ),
    visualInput: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'mcp-host-only',
      'Visual inspection relies entirely on host browser/image tools; no CHALKO visual runner.',
    ),
    sessionResume: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'mcp-checkpoint-only',
      'MCP persists queue state only; it cannot wake a stopped host conversation.',
    ),
    passiveHooks: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unsupported',
      'No CHALKO passive Stop/Permit hook installer exists for ' + name + '.',
    ),
    supervisorWrapperRequirement: cap(
      true,
      EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC,
      'requires-supervisor-wrapper',
      'MCP + skill cannot wake a stopped ' +
        name +
        ' session; unattended retry requires an external runner or explicit restart.',
      { required: true, requiredForUnattended: true, code: 'requires-supervisor-wrapper' },
    ),
    quotaDeadlineMetadata: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'mcp-report-quota',
      'Host can call `report_review_quota`, which only saves a checkpoint; no vendor reset verification.',
    ),
    usageAccounting: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'unknown',
      'Host token usage is unobserved across the stdio MCP bridge.',
    ),
    modelEffortSelection: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'advisory',
      '`claim_review_job` route hints are advisory only; host governs actual model/effort.',
    ),
    processCancelAndTermination: cap(
      false,
      EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      'host-managed',
      'Process lifecycle belongs to the host ' + name + ' client; MCP lock protects checkpoint writes.',
    ),
  });
}

export function evaluateAdapterContract({
  adapter,
  clientMode,
  platform = 'win32',
  arch = 'x64',
  clientVersion = null,
  model = null,
  effort,
} = {}) {
  const rawKey = String(adapter || '').trim();
  if (!rawKey) throw Error('Adapter identifier is required');
  const key =
    rawKey === 'codex-exec' || rawKey === 'codex-interactive'
      ? 'codex'
      : rawKey === 'antigravity-cli' || rawKey === 'antigravity-desktop'
        ? 'antigravity'
        : rawKey;
  const resolvedMode =
    clientMode ||
    (rawKey !== key ? rawKey : key === 'codex' ? 'codex-exec' : key === 'antigravity' ? 'antigravity-cli' : key);
  let capabilities,
    displayName,
    runnerSupported = true;
  if (key === 'claude') {
    displayName = 'Claude Code';
    capabilities = claudeCapabilities({ clientVersion, model, effort, platform, arch });
  } else if (key === 'codex') {
    displayName =
      resolvedMode === 'codex-interactive' ? 'Codex CLI (interactive hooks)' : 'Codex CLI (`codex exec` headless)';
    capabilities = codexCapabilities({ clientMode: resolvedMode });
  } else if (key === 'antigravity') {
    const desktop = resolvedMode === 'antigravity-desktop' || resolvedMode === 'desktop';
    displayName = desktop ? 'Antigravity Desktop / IDE' : 'Antigravity CLI (ACP)';
    runnerSupported = !desktop;
    capabilities = antigravityCapabilities({
      clientMode: desktop ? 'antigravity-desktop' : 'antigravity-cli',
      clientVersion,
      model,
      platform,
      arch,
    });
  } else if (key === 'antigravity-sdk') {
    displayName = 'Antigravity Python SDK (Gemini / Vertex)';
    capabilities = antigravitySdkCapabilities();
  } else if (key === 'api') {
    displayName = 'Chat Completions API';
    capabilities = apiCapabilities();
  } else if (key === 'opencode') {
    displayName = 'OpenCode CLI (1.18.31 anonymous relay)';
    capabilities = opencodeCapabilities();
  } else if (['cursor', 'deepseek', 'opencode-v2', 'omp', 'generic'].includes(key)) {
    displayName = {
      cursor: 'Cursor',
      deepseek: 'DeepSeek Harness',
      'opencode-v2': 'OpenCode 2',
      omp: 'OMP (Oh My Pi)',
      generic: 'Generic MCP client',
    }[key];
    runnerSupported = false;
    capabilities = mcpHarnessCapabilities(key);
  } else {
    throw Error('Unsupported adapter contract target: ' + key);
  }

  const values = Object.values(capabilities);
  const hasNativeVerified = values.some(c => c.evidence === EVIDENCE_LEVELS.NATIVE_VERIFIED);
  const hasProtocolOnly = values.some(c => c.evidence === EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC);
  const hasUnsupportedOrUnknown = values.some(c => c.evidence === EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN);
  const requiresSupervisorWrapper = capabilities.supervisorWrapperRequirement.required === true;
  const statusBadges = [
    ...(hasNativeVerified ? ['native_verified'] : []),
    ...(hasProtocolOnly ? ['protocol_synthetic'] : []),
    ...(hasUnsupportedOrUnknown ? ['unsupported_or_unknown'] : []),
    ...(requiresSupervisorWrapper ? ['requires_supervisor_wrapper'] : []),
  ];
  const primaryCategory =
    requiresSupervisorWrapper && !runnerSupported
      ? 'requires_supervisor_wrapper'
      : hasNativeVerified
        ? 'native_verified'
        : hasProtocolOnly
          ? 'protocol_synthetic'
          : 'unsupported_or_unknown';
  const blockers = [];
  if (!capabilities.passiveHooks.supported) blockers.push(capabilities.passiveHooks.note);
  if (!capabilities.usageAccounting.supported) blockers.push(capabilities.usageAccounting.note);
  if (!capabilities.visualInput.supported) blockers.push(capabilities.visualInput.note);
  if (requiresSupervisorWrapper) blockers.push(capabilities.supervisorWrapperRequirement.note);

  const codexLauncherVerified =
    key === 'codex' &&
    codexPinnedLauncherAliveMatch({ clientVersion, clientMode: resolvedMode, model, effort, platform, arch });
  const executionLifetimes = Object.freeze({
    launcherAlive: cap(
      runnerSupported,
      codexLauncherVerified
        ? EVIDENCE_LEVELS.NATIVE_VERIFIED
        : runnerSupported
          ? EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC
          : EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      runnerSupported ? 'supervised-while-launcher-alive' : 'host-managed-only',
      codexLauncherVerified
        ? 'Observed once with codex-cli 0.169.0-alpha.11.1, gpt-6-astra/medium, on Node 24.15.0 while the launching runner stayed alive via Wait-Process. Does not prove detached execution after launcher exit.'
        : runnerSupported
          ? 'Runs supervised workflow while the launching runner/shell remains alive (--watch or waiting on supervisor).'
          : 'Host-managed conversation only; CHALKO does not own the launching process.',
    ),
    detachedAfterLauncherExit: cap(
      runnerSupported,
      runnerSupported ? EVIDENCE_LEVELS.PROTOCOL_SYNTHETIC : EVIDENCE_LEVELS.UNSUPPORTED_OR_UNKNOWN,
      runnerSupported ? 'unconstrained-host-only' : 'unsupported',
      runnerSupported
        ? 'Independent detached continuation after launcher exit works only outside kill-on-close containers/Windows Job Objects; short-lived tool runners with KILL_ON_JOB_CLOSE terminate descendants on exit and require a long-lived runner. Wait-Process runs are NOT detached proof.'
        : 'Host-managed MCP/desktop clients cannot be resumed by a standalone detached runner after host exit.',
    ),
  });

  return Object.freeze({
    schema: 1,
    adapter: key,
    displayName,
    clientMode: resolvedMode,
    platform,
    arch,
    clientVersion: clientVersion ?? null,
    model: model ?? null,
    effort: effort ?? null,
    runnerSupported,
    requiresSupervisorWrapper,
    passiveHooksSupported: capabilities.passiveHooks.supported,
    statusBadges,
    primaryCategory,
    qualificationNote:
      key === 'claude' ? claudeQualificationNote({ clientVersion, model, effort, platform, arch }) : null,
    verifiedEvidence:
      key === 'claude' && claudePinnedMatch({ clientVersion, model, effort, platform, arch })
        ? CLAUDE_VERIFIED_EVIDENCE
        : null,
    launcherVerifiedEvidence: codexLauncherVerified ? CODEX_LAUNCHER_ALIVE_EVIDENCE : null,
    executionLifetimes,
    capabilities,
    blockers,
  });
}

export function assertCapability(contract, capability, { purpose } = {}) {
  if (!contract || !contract.capabilities || !CAPABILITY_KEYS.includes(capability))
    throw Error('Invalid capability assertion for ' + String(capability));
  const entry = contract.capabilities[capability];
  if (!entry?.supported) {
    throw Error(
      'Missing capability ' +
        capability +
        ' for ' +
        contract.adapter +
        ' (' +
        contract.clientMode +
        '): ' +
        entry.note +
        ' Fallback to another provider is disabled.',
    );
  }
  if (capability === 'fileEditOrProposal' && purpose === 'native' && entry.mode === 'edit-proposal-only') {
    throw Error(
      'Native file editing is unsupported for ' +
        contract.adapter +
        ' (' +
        contract.clientMode +
        '): read-only edit proposals only. Fallback to another provider is disabled.',
    );
  }
  return entry;
}

export function supportMatrix({ platform = 'win32', arch = 'x64' } = {}) {
  const targets = [
    {
      adapter: 'claude',
      clientMode: 'claude-code',
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      clientVersion: '2.1.325',
      installMethod: 'CLI runner + .claude/settings.local.json hooks / skill + .mcp.json',
    },
    {
      adapter: 'codex',
      clientMode: 'codex-interactive',
      installMethod: 'Interactive Codex CLI + .codex/hooks.json / .codex/config.toml',
    },
    {
      adapter: 'codex',
      clientMode: 'codex-exec',
      installMethod: 'Headless `codex exec` runner + `chalko supervisor` wrapper',
    },
    {
      adapter: 'antigravity',
      clientMode: 'antigravity-cli',
      model: 'gemini-3.8-flash-low',
      clientVersion: '1.5.3',
      installMethod: 'Pinned CLI ACP runner + .agents/hooks.json / .agents/mcp_config.json',
    },
    {
      adapter: 'antigravity',
      clientMode: 'antigravity-desktop',
      installMethod: 'Workspace .agents/skills + .agents/mcp_config.json (Desktop/IDE)',
    },
    {
      adapter: 'antigravity-sdk',
      clientMode: 'antigravity-sdk',
      installMethod: 'Isolated Python bridge (google-antigravity 0.1.22, Gemini/Vertex keys)',
    },
    {
      adapter: 'api',
      clientMode: 'api',
      installMethod: 'HTTPS/loopback Chat Completions adapter + `chalko supervisor`/`--watch`',
    },
    { adapter: 'opencode', clientMode: 'opencode', installMethod: 'Isolated OpenCode 1.18.31 anonymous Zen relay' },
    {
      adapter: 'cursor',
      clientMode: 'mcp-bridge',
      installMethod: '.cursor/rules/harness-review.mdc + .cursor/mcp.json',
    },
    { adapter: 'deepseek', clientMode: 'mcp-bridge', installMethod: 'chalko.cordis.yml --patch + portable skill' },
    { adapter: 'opencode-v2', clientMode: 'mcp-bridge', installMethod: 'opencode.jsonc + portable skill' },
    { adapter: 'omp', clientMode: 'mcp-bridge', installMethod: '.omp/mcp.json + portable skill' },
    {
      adapter: 'generic',
      clientMode: 'mcp-bridge',
      installMethod: 'mcp-example.json + harness-review-instructions.md',
    },
  ];
  return targets.map(t => ({ ...evaluateAdapterContract({ ...t, platform, arch }), installMethod: t.installMethod }));
}

export function integrationContractForHarness(harness, { platform = 'win32', arch = 'x64' } = {}) {
  if (harness === 'codex')
    return evaluateAdapterContract({ adapter: 'codex', clientMode: 'codex-interactive', platform, arch });
  if (['codex-exec', 'codex-interactive'].includes(harness))
    return evaluateAdapterContract({ adapter: 'codex', clientMode: harness, platform, arch });
  if (harness === 'claude')
    return evaluateAdapterContract({ adapter: 'claude', clientMode: 'claude-code', platform, arch });
  if (harness === 'antigravity' || harness === 'antigravity-cli')
    return evaluateAdapterContract({ adapter: 'antigravity', clientMode: 'antigravity-cli', platform, arch });
  if (harness === 'antigravity-desktop')
    return evaluateAdapterContract({ adapter: 'antigravity', clientMode: 'antigravity-desktop', platform, arch });
  if (['antigravity-sdk', 'api', 'opencode'].includes(harness))
    return evaluateAdapterContract({ adapter: harness, clientMode: harness, platform, arch });
  return evaluateAdapterContract({ adapter: harness, clientMode: 'mcp-bridge', platform, arch });
}
