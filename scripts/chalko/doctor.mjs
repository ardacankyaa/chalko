import path from 'node:path';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { runCommand } from './process.mjs';
import { inspectAntigravity } from './antigravity.mjs';
import { probeAntigravityLimits, ANTIGRAVITY_METADATA_VERSIONS } from './antigravity-limits.mjs';
import { probeCodexLimits } from './codex-limits.mjs';
import { inspectCodexIsolation, inspectClaudeVersion } from './provider-preflight.mjs';
import { inspectWindowsJobContainment } from './windows-job.mjs';
import { inspectInstalledHook, PERMISSION_RECORD } from './hooks.mjs';
import { HARNESSES } from './gate.mjs';
import { sanitizeReportText, sanitizeJsonStrings } from './scan-sanitize.mjs';
import { evaluateAdapterContract, supportMatrix } from '../../src/adapter-contract.mjs';

const MAX_PERMISSION_BYTES = 262144,
  MAX_GATE_JSON_BYTES = 2 * 1024 * 1024,
  MAX_GATE_LOG_TAIL_BYTES = 65536;
const safeText = (value, max = 300) => {
  if (typeof value !== 'string') return null;
  const clean = sanitizeReportText(value);
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
};
async function readSafeProjectFile(root, relPath, { maxBytes, tailOnly = false } = {}) {
  const parts = relPath.split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return { status: 'missing', text: null, truncated: false, error: null };
      return { status: 'invalid', text: null, truncated: false, error: safeText(error.message, 200) };
    }
    if (info.isSymbolicLink())
      return {
        status: 'invalid',
        text: null,
        truncated: false,
        error: safeText('Refusing symbolic link or junction: ' + relPath, 200),
      };
    if (i < parts.length - 1 && !info.isDirectory())
      return {
        status: 'invalid',
        text: null,
        truncated: false,
        error: safeText('Path component is not a directory: ' + relPath, 200),
      };
    if (i === parts.length - 1) {
      if (!info.isFile())
        return {
          status: 'invalid',
          text: null,
          truncated: false,
          error: safeText('Not a regular file: ' + relPath, 200),
        };
      if (!tailOnly && info.size > maxBytes)
        return {
          status: 'invalid',
          text: null,
          truncated: false,
          error: safeText('File exceeds ' + maxBytes + ' bytes: ' + relPath, 200),
        };
      if (info.size === 0) return { status: 'empty', text: '', truncated: false, error: null };
      if (tailOnly && info.size > maxBytes) {
        let handle = null;
        try {
          handle = await open(current, 'r');
          const buf = Buffer.alloc(maxBytes);
          const { bytesRead } = await handle.read(buf, 0, maxBytes, info.size - maxBytes);
          return { status: 'ok', text: buf.subarray(0, bytesRead).toString('utf8'), truncated: true, error: null };
        } catch (error) {
          return { status: 'invalid', text: null, truncated: false, error: safeText(error.message, 200) };
        } finally {
          await handle?.close().catch(() => {});
        }
      }
    }
  }
  try {
    const text = await readFile(current, 'utf8');
    return { status: text.trim() ? 'ok' : 'empty', text, truncated: false, error: null };
  } catch (error) {
    return { status: 'invalid', text: null, truncated: false, error: safeText(error.message, 200) };
  }
}
async function inspectPermissionsRecord(root) {
  const res = await readSafeProjectFile(root, PERMISSION_RECORD, { maxBytes: MAX_PERMISSION_BYTES });
  if (res.status === 'missing') return { present: false, valid: true, claudeRuleCount: 0, error: null };
  if (res.status !== 'ok')
    return { present: true, valid: false, claudeRuleCount: 0, error: res.error || 'Empty ' + PERMISSION_RECORD };
  let data;
  try {
    data = JSON.parse(res.text.replace(/^\uFEFF/, ''));
  } catch {
    return { present: true, valid: false, claudeRuleCount: 0, error: 'Malformed JSON in ' + PERMISSION_RECORD };
  }
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    (data.claude !== undefined && (!Array.isArray(data.claude) || data.claude.some(r => typeof r !== 'string')))
  ) {
    return { present: true, valid: false, claudeRuleCount: 0, error: 'Invalid schema in ' + PERMISSION_RECORD };
  }
  return {
    present: true,
    valid: true,
    claudeRuleCount: Array.isArray(data.claude) ? data.claude.length : 0,
    error: null,
  };
}
function summarizeGateJson(data, maxHistory) {
  const evalObj =
    data.lastEvaluated && typeof data.lastEvaluated === 'object' && !Array.isArray(data.lastEvaluated)
      ? {
          revision: safeText(data.lastEvaluated.revision, 128),
          status: safeText(data.lastEvaluated.status, 64),
          ...(typeof data.lastEvaluated.contextHash === 'string'
            ? { contextHash: safeText(data.lastEvaluated.contextHash, 128) }
            : {}),
          ...(typeof data.lastEvaluated.journeysHash === 'string'
            ? { journeysHash: safeText(data.lastEvaluated.journeysHash, 128) }
            : {}),
        }
      : null;
  const rawHistory = Array.isArray(data.history) ? data.history : [];
  const history = rawHistory
    .slice(-maxHistory)
    .filter(h => h && typeof h === 'object' && !Array.isArray(h))
    .map(h => ({
      at: safeText(h.at, 64),
      cycleId: safeText(h.cycleId, 128),
      rounds: Number.isSafeInteger(h.rounds) ? h.rounds : null,
      decision: safeText(h.decision, 32),
      kind: safeText(h.kind, 64),
      status: safeText(h.status, 64),
      revision: safeText(h.revision, 128),
    }));
  return {
    harness: safeText(data.harness, 32),
    lastDecision: safeText(data.lastDecision, 32),
    lastKind: safeText(data.lastKind, 64),
    lastAt: safeText(data.lastAt, 64),
    rounds: Number.isSafeInteger(data.rounds) ? data.rounds : null,
    suspended: typeof data.suspended === 'boolean' ? data.suspended : null,
    lastEvaluated: evalObj,
    historyTotal: rawHistory.length,
    history,
  };
}
async function inspectGateStateFile(root, maxHistory) {
  const res = await readSafeProjectFile(root, '.chalko/gate.json', { maxBytes: MAX_GATE_JSON_BYTES });
  if (res.status === 'missing') return { present: false, status: 'missing', summary: null, error: null };
  if (res.status === 'empty') return { present: true, status: 'empty', summary: null, error: null };
  if (res.status !== 'ok') return { present: true, status: 'invalid', summary: null, error: res.error };
  let data;
  try {
    data = JSON.parse(res.text.replace(/^\uFEFF/, ''));
  } catch {
    return { present: true, status: 'invalid', summary: null, error: 'Malformed JSON in .chalko/gate.json' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return { present: true, status: 'invalid', summary: null, error: '.chalko/gate.json must contain a JSON object' };
  return { present: true, status: 'ok', summary: summarizeGateJson(data, maxHistory), error: null };
}
function sanitizeGateLogEntry(entry) {
  const reasons = Array.isArray(entry.reasons)
    ? entry.reasons
        .filter(r => typeof r === 'string')
        .slice(0, 6)
        .map(r => safeText(r, 300))
    : undefined;
  return {
    at: safeText(entry.at, 64),
    harness: safeText(entry.harness, 32),
    decision: safeText(entry.decision, 32),
    kind: safeText(entry.kind, 64),
    ...(typeof entry.status === 'string' ? { status: safeText(entry.status, 64) } : {}),
    ...(Number.isSafeInteger(entry.round) ? { round: entry.round } : {}),
    ...(Number.isSafeInteger(entry.items) ? { items: entry.items } : {}),
    ...(Number.isSafeInteger(entry.deferred) ? { deferred: entry.deferred } : {}),
    ...(entry.failed === true ? { failed: true } : {}),
    ...(reasons?.length ? { reasons } : {}),
    ...(typeof entry.message === 'string' ? { message: safeText(entry.message, 300) } : {}),
    ...(typeof entry.error === 'string' ? { error: safeText(entry.error, 300) } : {}),
    ...(typeof entry.warning === 'string' ? { warning: safeText(entry.warning, 300) } : {}),
    ...(typeof entry.movedFrom === 'string' ? { movedFrom: safeText(entry.movedFrom, 300) } : {}),
    ...(Number.isSafeInteger(entry.durationMs) ? { durationMs: entry.durationMs } : {}),
  };
}
async function inspectGateLogFile(root, maxEntries) {
  const res = await readSafeProjectFile(root, '.chalko/gate.log', {
    maxBytes: MAX_GATE_LOG_TAIL_BYTES,
    tailOnly: true,
  });
  if (res.status === 'missing')
    return { present: false, status: 'missing', entries: [], malformedLines: 0, truncated: false, error: null };
  if (res.status === 'empty')
    return { present: true, status: 'empty', entries: [], malformedLines: 0, truncated: false, error: null };
  if (res.status !== 'ok')
    return { present: true, status: 'invalid', entries: [], malformedLines: 0, truncated: false, error: res.error };
  let rawLines = res.text.split(/\r?\n/);
  if (res.truncated && rawLines.length > 1) rawLines = rawLines.slice(1);
  const nonEmpty = rawLines.filter(line => line.trim().length > 0);
  const entries = [];
  let malformedLines = 0;
  for (const line of nonEmpty.slice(-Math.max(maxEntries * 3, maxEntries))) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(sanitizeGateLogEntry(parsed));
      else malformedLines++;
    } catch {
      malformedLines++;
    }
  }
  return {
    present: true,
    status: 'ok',
    entries: entries.slice(-maxEntries),
    malformedLines,
    truncated: res.truncated,
    error: null,
  };
}
/** Read-only inspection of installed CHALKO hooks across all harnesses, permission ownership record, and bounded gate history/log tail. */
export async function inspectHookHealth(root, { maxLogEntries = 10, maxHistoryEntries = 10, deps = {} } = {}) {
  if (typeof root !== 'string' || !root || /[\0\r\n]/.test(root))
    throw Error('Invalid project path for hook health inspection');
  const resolved = path.resolve(root);
  let canonicalRoot;
  try {
    const info = await lstat(resolved);
    if (!info.isDirectory() && !info.isSymbolicLink()) throw Error('Project path is not a directory');
    canonicalRoot = await realpath(resolved);
  } catch (error) {
    return sanitizeJsonStrings({
      schema: 1,
      root: resolved,
      exists: false,
      ok: false,
      status: 'issues',
      installedHarnesses: [],
      harnesses: Object.fromEntries(
        HARNESSES.map(h => [h, { harness: h, installed: false, status: 'not_installed', healthy: null, issues: [] }]),
      ),
      permissionsRecord: { present: false, valid: true, claudeRuleCount: 0, error: null },
      gateState: { present: false, status: 'missing', summary: null, error: null },
      gateLog: { present: false, status: 'missing', entries: [], malformedLines: 0, truncated: false, error: null },
      issues: [safeText('Project directory unavailable: ' + error.message, 240)],
    });
  }
  const harnesses = {},
    installedHarnesses = [],
    issues = [];
  for (const h of HARNESSES) {
    const item = await inspectInstalledHook(canonicalRoot, h, { deps });
    const { parsed, ...publicItem } = item;
    harnesses[h] = publicItem;
    if (item.installed) installedHarnesses.push(h);
    if (item.healthy === false) for (const issue of item.issues) issues.push(h + ': ' + issue);
  }
  const [permissionsRecord, gateState, gateLog] = await Promise.all([
    inspectPermissionsRecord(canonicalRoot),
    inspectGateStateFile(canonicalRoot, maxHistoryEntries),
    inspectGateLogFile(canonicalRoot, maxLogEntries),
  ]);
  if (!permissionsRecord.valid && permissionsRecord.error) issues.push(permissionsRecord.error);
  if (gateState.status === 'invalid' && gateState.error) issues.push(gateState.error);
  if (gateLog.status === 'invalid' && gateLog.error) issues.push(gateLog.error);
  const status = issues.length > 0 ? 'issues' : installedHarnesses.length === 0 ? 'not_installed' : 'healthy';
  return sanitizeJsonStrings({
    schema: 1,
    root: canonicalRoot,
    exists: true,
    ok: issues.length === 0,
    status,
    installedHarnesses,
    harnesses,
    permissionsRecord,
    gateState,
    gateLog,
    issues,
  });
}
/** Human-readable sanitized summary of hook health and gate history. */
export function formatHookHealthText(health) {
  const safe = v => sanitizeReportText(String(v ?? ''));
  const hasInstalled = Boolean(
    health.installedHarnesses?.length ||
    health.status === 'healthy' ||
    Object.values(health.harnesses ?? {}).some(h => h?.installed),
  );
  const suffix = !health.ok ? ' (issues found)' : !hasInstalled ? ' (not installed)' : ' (healthy)';
  const lines = ['CHALKO doctor | hooks' + suffix, safe(health.root)];
  for (const h of HARNESSES) {
    const item = health.harnesses?.[h];
    if (!item) continue;
    const state = !item.installed
      ? 'not installed'
      : item.healthy
        ? 'ok'
        : item.movedCheckout
          ? 'moved checkout'
          : item.status;
    const detail = item.installed
      ? ' | node=' +
        (item.nodeExists ? 'ok' : 'missing') +
        ' cli=' +
        (item.cliExists ? 'ok' : 'missing') +
        ' root=' +
        (item.rootMatches ? 'match' : 'mismatch')
      : '';
    lines.push('• ' + safe(h) + ' (' + safe(item.file) + '): ' + safe(state) + detail);
    for (const issue of item.issues ?? []) lines.push('  ! ' + safe(issue));
  }
  const perm = health.permissionsRecord;
  if (perm)
    lines.push(
      'Permissions record (' +
        PERMISSION_RECORD +
        '): ' +
        (!perm.present
          ? 'absent'
          : perm.valid
            ? 'ok (' + perm.claudeRuleCount + ' Claude rule(s))'
            : 'invalid (' + safe(perm.error) + ')'),
    );
  const gs = health.gateState;
  if (gs?.summary) {
    const s = gs.summary;
    lines.push(
      'Gate state (.chalko/gate.json): harness=' +
        safe(s.harness ?? 'unknown') +
        ' last=' +
        safe(s.lastDecision ?? 'unknown') +
        '/' +
        safe(s.lastKind ?? 'unknown') +
        ' rounds=' +
        (s.rounds ?? 'unknown') +
        ' at=' +
        safe(s.lastAt ?? 'unknown') +
        (s.lastEvaluated ? ' | evaluated=' + safe(s.lastEvaluated.status ?? 'unknown') : ''),
    );
  } else {
    lines.push('Gate state (.chalko/gate.json): ' + safe(gs?.status ?? 'missing'));
  }
  const gl = health.gateLog;
  if (gl?.entries?.length) {
    lines.push('Recent gate log (.chalko/gate.log, last ' + gl.entries.length + ' entry/entries):');
    for (const e of gl.entries) {
      lines.push(
        '  - ' +
          safe(e.at ?? 'unknown') +
          ' [' +
          safe(e.harness ?? '?') +
          '] ' +
          safe(e.decision ?? '?') +
          '/' +
          safe(e.kind ?? '?') +
          (e.warning ? ' warning=' + safe(e.warning) : e.reasons?.length ? ' — ' + safe(e.reasons[0]) : ''),
      );
    }
  } else {
    lines.push('Recent gate log (.chalko/gate.log): ' + safe(gl?.status ?? 'missing'));
  }
  return lines.join('\n');
}
/** Greedy word wrap for terminal text output; words longer than the width stay whole. */
function wrapText(text, width) {
  const out = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else line = line ? line + ' ' + word : word;
  }
  if (line) out.push(line);
  return out;
}
/** Antigravity CLI qualification and limits, shown by `chalko doctor --agent antigravity` instead of the general help. */
export const ANTIGRAVITY_QUALIFICATION_NOTES = [
  'Antigravity CLI qualification: Windows x64, default installed Google CLI 1.5.3, and --model gemini-3.8-flash-low only; native requests are serial.',
  'Usage is unknown, so --max-tokens and dollar caps are unsupported.',
  'No effort override, image input, native writes, visual review, or custom executable is qualified. Native proposals are read-only for the host.',
  'tools: [] may retain intrinsic send_message; any observed tool attempt disqualifies.',
  'Gemini API/Vertex are separate routes with no fallback.',
  'No account binding, quota recovery, quality or token-efficiency benefit is claimed.',
];

/** Human-readable sanitized summary combining provider metadata and hook health. */
export function formatDoctorText(report) {
  const safe = v => sanitizeReportText(String(v ?? ''));
  const lines = [
    'CHALKO doctor | ' +
      safe(report.adapter ?? 'unknown') +
      ' | installed=' +
      (report.installed ? 'yes' : 'no') +
      (report.version ? ' (' + safe(report.version) + ')' : '') +
      ' | quota=' +
      safe(report.quota?.kind ?? 'unknown') +
      (report.quota?.reason ? ' (' + safe(report.quota.reason) + ')' : ''),
  ];
  if (report.adapter === 'antigravity')
    lines.push('', ...ANTIGRAVITY_QUALIFICATION_NOTES.flatMap(note => wrapText(note, 100)));
  if (report.hooks) lines.push('', formatHookHealthText(report.hooks));
  return lines.join('\n');
}

const unknown = reason => ({ kind: 'unknown', reason, retryAt: null });
export function inspectAdapterSupport({
  adapter,
  clientMode,
  platform = process.platform,
  arch = process.arch,
  clientVersion = null,
  model = null,
  effort,
} = {}) {
  if (!adapter) return { schema: 1, platform, arch, adapters: supportMatrix({ platform, arch }) };
  return evaluateAdapterContract({ adapter, clientMode, platform, arch, clientVersion, model, effort });
}
/** Metadata only. No task checkpoint, inference, login or account mutation.
 * A ready account observation does not prove a model-specific quota or recovery.
 */
export async function inspectAgent(
  options,
  {
    execute = runCommand,
    inspectLimits = probeCodexLimits,
    inspectAntigravity: inspectAgy = inspectAntigravity,
    inspectContainment = inspectWindowsJobContainment,
  } = {},
) {
  const { root, adapter } = options ?? {};
  const timeoutMs = options?.timeoutMs ?? (adapter === 'antigravity' ? 60000 : 30000);
  if (
    typeof root !== 'string' ||
    !path.isAbsolute(root) ||
    /[\0\r\n]/.test(root) ||
    !['claude', 'codex', 'antigravity'].includes(adapter) ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60000
  )
    throw Error('Invalid doctor request');
  const clientMode =
    options?.clientMode ??
    (adapter === 'codex' ? 'codex-exec' : adapter === 'antigravity' ? 'antigravity-cli' : 'claude-code');
  const buildContract = ({ version = null } = {}) =>
    evaluateAdapterContract({
      adapter,
      clientMode,
      platform: process.platform,
      arch: process.arch,
      clientVersion: version,
      model: options?.model ?? null,
      effort: options?.effort,
    });
  const common = { providerInvoked: false, taskStateModified: false, liveRecoveryTestedByDoctor: false };
  const hostContainment =
    adapter === 'antigravity'
      ? null
      : await inspectContainment({ timeoutMs: Math.min(2500, timeoutMs) }).catch(() => ({
          platform: process.platform,
          inspectable: false,
          inJob: null,
          killOnJobClose: null,
          limitFlags: null,
        }));
  const containmentBoundary =
    hostContainment?.killOnJobClose === true
      ? [
          'Current host process runs inside a Windows Job Object with KILL_ON_JOB_CLOSE; `--background` / `supervisor start` descendants terminate when the launching runner closes unless a long-lived runner stays alive (--watch or Wait-Process).',
        ]
      : [];
  if (adapter === 'antigravity') {
    const deadline = Date.now() + timeoutMs,
      capabilities = await inspectAgy({ root, timeoutMs }, { execute });
    const contract = buildContract({ version: capabilities.version ?? null });
    if (!capabilities.installed || !ANTIGRAVITY_METADATA_VERSIONS.includes(capabilities.version))
      return { ...capabilities, ...common, contract, quota: unknown('metadata_version_unqualified') };
    const remaining = deadline - Date.now();
    if (remaining < 1) return { ...capabilities, ...common, contract, quota: unknown('metadata_deadline') };
    const observed = await probeAntigravityLimits({ root, model: options.model, timeoutMs: remaining }, { execute });
    return {
      ...capabilities,
      ...common,
      contract,
      providerInvoked: observed.providerInvoked,
      quota: observed.classification,
      quotaMetadata: {
        observed: observed.snapshot !== null,
        version: observed.version,
        observedAt: observed.snapshot?.observedAt ?? null,
        source: observed.source,
        groups: observed.snapshot?.groups ?? [],
        scope:
          'Vendor-reported shared-family quota windows. Not isolated execution, ordinary billing authorization or a natural reset/resume test.',
      },
    };
  }
  const report = {
    adapter,
    ...common,
    installed: false,
    version: null,
    quota: unknown('not_observed'),
    contract: buildContract(),
  };
  const deadline = Date.now() + timeoutMs;
  try {
    if (adapter === 'claude') {
      const version = await inspectClaudeVersion(
        { root, timeoutMs: Math.min(10000, Math.max(1, deadline - Date.now())) },
        { execute },
      );
      if (!version) return { ...report, reason: 'provider_version_unavailable' };
      const contract = buildContract({ version });
      const usage = contract.capabilities.usageAccounting;
      return {
        ...report,
        installed: true,
        version,
        contract,
        hostContainment,
        minimumVersionSatisfied: usage.supported,
        usageScope: usage.supported ? usage.mode : null,
        quota: unknown('no_supported_preflight_quota_endpoint'),
        boundaries: [
          'Version inspection does not verify authentication or quota.',
          'Typed stream-json quota events are handled only during an authorized task.',
          'Doctor does not test automatic resumption.',
          ...containmentBoundary,
        ],
      };
    }
    const result = await execute({
      command: [adapter, '--version'],
      cwd: root,
      timeoutMs: Math.min(10000, Math.max(1, deadline - Date.now())),
      maxOutputBytes: 4096,
    });
    const version = result.status === 'passed' && typeof result.output === 'string' ? result.output.trim() : null;
    const parsed = version
      ? /^(?:codex-cli\s+)?(\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[a-z0-9.-]{1,64})?)$/i.exec(version)
      : null;
    if (!parsed) return { ...report, reason: 'provider_version_unavailable' };
    report.installed = true;
    report.version = parsed[1];
    report.contract = buildContract({ version: parsed[1] });
    let isolated;
    try {
      isolated = await inspectCodexIsolation({ root, deadline }, { execute });
    } catch {
      return { ...report, hostContainment, isolationVerified: false, quota: unknown('codex_isolation_unavailable') };
    }
    const remaining = deadline - Date.now();
    if (remaining < 1)
      return { ...report, hostContainment, isolationVerified: true, quota: unknown('metadata_deadline') };
    const limits = await inspectLimits({
      root,
      isolationArgs: isolated.isolationArgs,
      limitId: 'codex',
      timeoutMs: Math.min(10000, remaining),
    });
    const c = limits.classification;
    return {
      ...report,
      hostContainment,
      isolationVerified: true,
      disabledMcpServerCount: isolated.disabledMcpServers.length,
      interactiveContract: evaluateAdapterContract({
        adapter: 'codex',
        clientMode: 'codex-interactive',
        platform: process.platform,
        arch: process.arch,
        clientVersion: parsed[1],
      }),
      quota: {
        kind: ['ready', 'quota', 'billing', 'unknown'].includes(c?.kind) ? c.kind : 'unknown',
        reason: typeof c?.reason === 'string' ? c.reason : null,
        retryAt: typeof c?.retryAt === 'string' ? c.retryAt : null,
        scope: 'general-account',
        observedAt: new Date().toISOString(),
      },
      boundaries: [
        'General-account metadata does not establish a selected model quota.',
        'No inference or automatic-resumption trial was performed.',
        'Only this invocation has MCP, hooks, apps, plugins and web isolation overrides.',
        'Headless `codex exec` does not trigger passive .codex/hooks.json hooks; use `chalko supervisor` wrapper (keeping the runner open inside KILL_ON_JOB_CLOSE containers).',
        ...containmentBoundary,
      ],
    };
  } catch {
    return { ...report, quota: unknown('provider_metadata_unavailable') };
  }
}
