import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPolicyFile } from './discovery.mjs';
import { hash } from './evidence.mjs';
import { buildReviewJobs } from './harness.mjs';

export const HARNESSES = Object.freeze(['claude', 'codex', 'antigravity']);
export const GATE_MARKER = 'CHALKO_GATE_ACTIVE';
export const GATE_DEFAULTS = Object.freeze({ maxRounds: 3, maxAgentCalls: 8, maxMinutes: 10 });
export const ADAPTIVE_CALL_CAP = 40;
export const ADAPTERS = ['claude', 'codex', 'antigravity', 'antigravity-sdk', 'api'];
export const VISUAL_ADAPTERS = ['claude', 'codex', 'api'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MODEL = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
export const STOP_INTERRUPTED = 'The CHALKO Stop hook was interrupted; the work was not verified.';
export const MAX_INPUT = 1048576;
export const MAX_REASON = 6000;
export const MAX_MESSAGE = 2000;
export const TOKENS = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'totalBudgetTokens',
  'unknownCalls',
];
export const severity = { critical: 0, high: 1, medium: 2, low: 3 };

export const clip = (v, n) => {
  const s = String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
export const field = (v, max, name) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw Error('Invalid stop event field: ' + name);
  return v;
};
export const flag = (v, name) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'boolean') throw Error('Invalid stop event field: ' + name);
  return v;
};
export const within = (root, file) => {
  const r = relative(root, file);
  return !!r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep);
};
export const listed = (files, n = 6) => files.slice(0, n).join(', ') + (files.length > n ? ', …' : '');
export const snapshot = usage =>
  Object.fromEntries(TOKENS.map(k => [k, Number.isSafeInteger(usage?.[k]) ? usage[k] : null]));
export const usesPromptBaseline = harness => harness === 'claude' || harness === 'codex';

/** chalko.config.json (or legacy vyrun.config.json) bytes ('absent' when missing). Pinned from a matching pre-prompt snapshot, otherwise at the first stop of each harness session. */
export async function policyFingerprint(root) {
  return (await gatePolicySnapshot(root)).fingerprint;
}

export async function gatePolicySnapshot(root) {
  const loaded = await readPolicyFile(root);
  return { fingerprint: loaded ? hash(loaded.text) : 'absent', text: loaded?.text };
}

export const gateRoundLimit = (maxRounds, visualReview) =>
  visualReview?.polish === true ? Math.min(2, maxRounds) : maxRounds;

/** Validates one harness Stop payload. Unknown extra fields are ignored; known fields are type- and size-checked. */
export function normalizeStopEvent(harness, input) {
  if (!HARNESSES.includes(harness)) throw Error('Unsupported harness');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Stop event must be a JSON object');
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT) throw Error('Oversized stop event');
  if (harness === 'antigravity') {
    const paths = input.workspacePaths ?? [];
    if (!Array.isArray(paths) || paths.length > 64) throw Error('Invalid stop event field: workspacePaths');
    for (const p of paths)
      if (field(p, 4096, 'workspacePaths') === null) throw Error('Invalid stop event field: workspacePaths');
    if (
      input.executionNum !== undefined &&
      input.executionNum !== null &&
      (!Number.isSafeInteger(input.executionNum) || input.executionNum < 0)
    )
      throw Error('Invalid stop event field: executionNum');
    for (const key of ['transcriptPath', 'artifactDirectoryPath', 'modelName']) field(input[key], 4096, key);
    return {
      harness,
      root: paths.find(p => isAbsolute(p)) ?? null,
      sessionId: field(input.conversationId, 200, 'conversationId'),
      continuation: null,
      idle: flag(input.fullyIdle, 'fullyIdle'),
      terminationReason: field(input.terminationReason, 100, 'terminationReason'),
      lastMessage: null,
    };
  }
  const name = field(input.hook_event_name, 64, 'hook_event_name');
  if (name !== null && name !== 'Stop') throw Error('The completion gate handles only Stop events');
  for (const key of ['transcript_path', 'model', 'turn_id']) field(input[key], 4096, key);
  const cwd = field(input.cwd, 4096, 'cwd'),
    message = harness === 'codex' ? field(input.last_assistant_message, MAX_INPUT, 'last_assistant_message') : null;
  return {
    harness,
    root: cwd && isAbsolute(cwd) ? cwd : null,
    sessionId: field(input.session_id, 200, 'session_id'),
    ...(harness === 'codex' ? { turnId: field(input.turn_id, 200, 'turn_id') } : {}),
    transcriptPath: field(input.transcript_path, 4096, 'transcript_path'),
    continuation: flag(input.stop_hook_active, 'stop_hook_active'),
    idle: null,
    terminationReason: null,
    lastMessage: message === null ? null : clip(message, 2000),
  };
}

/** Exact stdout object per harness. Allow never emits continue:false (that force-stops Codex). */
export function formatDecision(harness, { decision, reason, message } = {}) {
  if (!HARNESSES.includes(harness)) return {};
  if (decision === 'continue') {
    const text = typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON) : '';
    if (!text) throw Error('A continuation needs a reason');
    return harness === 'antigravity' ? { decision: 'continue', reason: text } : { decision: 'block', reason: text };
  }
  if (decision !== 'allow') throw Error('Unknown gate decision');
  if (harness === 'antigravity') return { decision: 'stop' };
  const text = typeof message === 'string' ? message.trim().slice(0, MAX_MESSAGE) : '';
  return text ? { systemMessage: text } : {};
}

export function parseGateArguments(argv) {
  const out = { harness: null, root: undefined, options: {} },
    seen = new Set();
  const numbers = {
    '--max-rounds': ['maxRounds', 10],
    '--max-calls': ['maxAgentCalls', 200],
    '--max-minutes': ['maxMinutes', 240],
    // Host-agent tokens for one request (its own turns, read from the host session log); checked before another round is opened.
    '--max-agent-tokens': ['maxAgentTokens', 100_000_000],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (seen.has(arg)) throw Error('Duplicate gate option: ' + arg);
    seen.add(arg);
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw Error('Missing option value: ' + arg);
      return v;
    };
    if (arg === '--harness') {
      out.harness = value();
      if (!HARNESSES.includes(out.harness)) throw Error('Gate harness must be claude, codex or antigravity');
    } else if (arg === '--root') out.root = resolve(value());
    else if (arg === '--agent') {
      const v = value();
      if (!ADAPTERS.includes(v)) throw Error('Gate agent must be claude, codex, antigravity, antigravity-sdk or api');
      out.options.adapter = v;
    } else if (numbers[arg]) {
      const [key, max] = numbers[arg],
        n = Number(value());
      if (!Number.isSafeInteger(n) || n < 1 || n > max) throw Error('Invalid numeric option: ' + arg);
      out.options[key] = n;
    } else if (arg === '--capture-baseline') out.captureBaseline = true;
    // Opt-in first-round evidence for the prompt snapshot hook only (install-hooks --prompt-evidence); it is not a Stop gate option.
    else if (arg === '--prompt-evidence') out.promptEvidence = true;
    else if (arg === '--checks-only') out.options.checksOnly = true;
    else if (arg === '--focused-review') out.options.focusedReview = true;
    else if (arg === '--trust-checks') out.options.trustChecks = true;
    else if (arg === '--require-install-pin') out.options.requireInstallPin = true;
    else if (arg === '--verify-findings') out.options.verifyFindings = true;
    // Keep measured pre-existing UI problems in the report instead of sending them back once (the pre-2026-12-05 behavior).
    else if (arg === '--report-preexisting') out.options.reportPreexisting = true;
    else if (arg === '--allow-untested') out.options.requireTests = false;
    else if (arg === '--model') {
      const v = value();
      if (!MODEL.test(v)) throw Error('Invalid model identifier');
      out.options.model = v;
    } else if (arg === '--effort') {
      const v = value();
      if (!EFFORTS.includes(v)) throw Error('Effort must be low, medium, high, xhigh or max');
      out.options.effort = v;
    } else if (arg === '--visual-agent') {
      const v = value();
      if (!VISUAL_ADAPTERS.includes(v)) throw Error('Visual reviewer (--visual-agent) must be claude, codex or api');
      out.options.visualReviewAdapter = v;
    } else if (arg === '--visual-model') {
      const v = value();
      if (!MODEL.test(v)) throw Error('Invalid model identifier');
      out.options.visualModel = v;
    } else if (arg === '--visual-effort') {
      const v = value();
      if (!EFFORTS.includes(v)) throw Error('Effort must be low, medium, high, xhigh or max');
      out.options.visualEffort = v;
    } else throw Error('Unknown gate option: ' + arg);
  }
  if ((out.options.visualModel || out.options.visualEffort) && !out.options.visualReviewAdapter)
    throw Error('--visual-model/--visual-effort need --visual-agent');
  if (out.options.focusedReview && (out.options.checksOnly || (out.options.maxRounds ?? 1) > 1))
    throw Error('--focused-review requires source review and permits one continuation round');
  if (!out.harness) throw Error('Gate needs --harness claude|codex|antigravity');
  if (out.captureBaseline && (!usesPromptBaseline(out.harness) || Object.keys(out.options).length))
    throw Error('Baseline capture accepts only Claude/Codex harness and project root');
  if (out.options.maxAgentTokens !== undefined && out.harness === 'antigravity')
    throw Error('--max-agent-tokens needs a Claude Code or Codex session log; Antigravity does not report usage');
  if (out.promptEvidence && !out.captureBaseline) throw Error('--prompt-evidence applies only to --capture-baseline');
  return out;
}

// Fingerprint of CHALKO's own gate and check code. A continuation that ends with the same project revision is still progress when this changed:
// a fixed checker (for example the built-in UI check) must get its re-run instead of a 'source unchanged' stop.
let toolPrint = null;
export async function toolFingerprint(
  dirs = [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../lib/', import.meta.url))],
) {
  if (toolPrint && arguments.length === 0) return toolPrint;
  const parts = [];
  for (const dir of dirs) {
    let names = [];
    try {
      names = (await readdir(dir)).filter(n => /\.(?:mjs|cs)$/.test(n)).sort();
    } catch {
      continue;
    }
    for (const n of names) parts.push(n + '\0' + hash(await readFile(join(dir, n), 'utf8')));
  }
  const print = parts.length ? hash(parts.join('\n')) : null;
  if (arguments.length === 0) toolPrint = print;
  return print;
}

/** One full review of every scope plus a re-review reserve for each continuation round, between the default and the cap.
 * An edit re-reviews the scopes that hold or import it and the architecture pass; a quarter of the scopes per round covers
 * the measured case (one domain file reached 3 of 15 source scopes). A flat +4 ran out on that project's third stop. */
export function adaptiveCallBudget(manifest, task, maxRounds = GATE_DEFAULTS.maxRounds) {
  const scopes = buildReviewJobs(manifest, '', {
    strategy: task.reviewStrategy,
    reviewContext: task.reviewContext,
  }).length;
  return Math.min(
    ADAPTIVE_CALL_CAP,
    Math.max(GATE_DEFAULTS.maxAgentCalls, scopes + maxRounds * Math.max(2, Math.ceil(scopes / 4))),
  );
}

/** Gate-only policy; default Antigravity hosts run checks only; explicit native selection opts into qualified source review.
 * combined-inline: one tool-free combined review when the inventory fits INLINE_BUDGET, then delta re-reviews (review-delta.mjs). */
export function gatePolicy(harness, options = {}) {
  const adapter = options.adapter ?? (harness === 'antigravity' ? 'antigravity' : harness),
    native = adapter === 'antigravity',
    checksOnly = options.checksOnly === true || (native && options.adapter !== 'antigravity');
  const profile = {
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
  };
  const models = Object.keys(profile).length
    ? { standard: { ...profile }, deep: { ...profile }, fast: { ...profile } }
    : {};
  const visualProfile = {
    ...(options.visualModel ? { model: options.visualModel } : {}),
    ...(options.visualEffort ? { effort: options.visualEffort } : {}),
  };
  const visualReviewModels =
    options.visualReviewModels ?? (Object.keys(visualProfile).length ? { standard: { ...visualProfile } } : {});
  const visualNote = options.visualReviewAdapter
    ? ' Visual review uses --visual-agent ' + options.visualReviewAdapter + '.'
    : '';
  return {
    maxRounds: options.focusedReview ? 1 : (options.maxRounds ?? GATE_DEFAULTS.maxRounds),
    focusedReview: options.focusedReview === true,
    requireTests: options.requireTests !== false,
    requireInstallPin: options.requireInstallPin === true,
    verifyFindings: options.verifyFindings === true,
    reportPreexisting: options.reportPreexisting === true,
    maxAgentTokens: Number.isSafeInteger(options.maxAgentTokens) ? options.maxAgentTokens : null,
    adaptiveCalls: options.maxAgentCalls === undefined && !checksOnly,
    note: native
      ? checksOnly
        ? 'Source review not run: default Antigravity gate runs checks only. Explicit --agent antigravity --model gemini-3.8-flash-low opts into qualified bounded inline source review.' +
          visualNote
        : 'Antigravity review uses bounded inline source only on the qualified Windows x64 build and model; usage and quota recovery remain unknown.' +
          visualNote
      : null,
    task: {
      adapter,
      checksOnly,
      focusedReview: options.focusedReview === true && !checksOnly,
      ...(native && !checksOnly ? { concurrency: 1, maxBudgetUsd: null } : {}),
      trustChecks: options.trustChecks === true,
      maxAgentCalls: options.maxAgentCalls ?? GATE_DEFAULTS.maxAgentCalls,
      maxMinutes: options.maxMinutes ?? GATE_DEFAULTS.maxMinutes,
      maxIterations: 1,
      reviewStrategy: 'combined-inline',
      reviewContext: ['claude', 'codex'].includes(adapter) || (native && !checksOnly) ? 'inline-small' : 'tools',
      models,
      ...(options.visualReviewAdapter ? { visualReviewAdapter: options.visualReviewAdapter, visualReviewModels } : {}),
    },
  };
}

export function readBoundedJson(stream, { maxBytes = MAX_INPUT, timeoutMs = 10000, signal } = {}) {
  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0,
      settled = false;
    const end = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      stream.removeListener('data', data);
      stream.removeListener('end', finish);
      stream.removeListener('error', end);
      if (error) {
        stream.destroy?.();
        fail(error);
      } else {
        stream.pause?.();
        done(value);
      }
    };
    const data = chunk => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += b.length;
      if (size > maxBytes) return end(Error('Stop event exceeds ' + maxBytes + ' bytes'));
      chunks.push(b);
    };
    const finish = () => {
      let value;
      try {
        value = JSON.parse(
          Buffer.concat(chunks)
            .toString('utf8')
            .replace(/^\uFEFF/, ''),
        );
      } catch {
        return end(Error('Stop event is not valid JSON'));
      }
      end(null, value);
    };
    const abort = () => end(Error(STOP_INTERRUPTED));
    const timer = setTimeout(() => end(Error('Timed out reading the stop event')), timeoutMs);
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    stream.on('data', data);
    stream.once('end', finish);
    stream.once('error', end);
    stream.resume?.();
  });
}
