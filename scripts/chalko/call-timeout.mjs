// Per-call provider time limits. Size each timeout by call kind and input size so deep source reviews and repair plans that emit
// complete replacement files have time to finish, while a small review does not get the same allowance. Every limit is capped at
// the task's remaining active-minute budget.

/** Adapters whose calls are sized. API, OpenCode and Antigravity keep the flat --timeout-seconds limit (their transports have their own
 * qualified bounds and no timeout evidence yet). */
export const SIZED_ADAPTERS = Object.freeze(['codex', 'claude']);
/** Multiples of the base limit (--timeout-seconds, default 180 s) per call kind. */
export const CALL_KIND_FACTOR = Object.freeze({
  'review-fast': 1,
  'review-standard': 1,
  'review-deep': 1.5,
  architecture: 2,
  'repair-plan': 2,
  'visual-diagnosis': 2,
  'visual-review': 1,
  'native-repair': 4,
});
/** Prompt size above this many bytes adds SIZE_STEP_FACTOR x base per started step, at most SIZE_MAX_FACTOR x base. */
export const SIZE_FREE_BYTES = 32 * 1024,
  SIZE_STEP_BYTES = 32 * 1024,
  SIZE_STEP_FACTOR = 0.5,
  SIZE_MAX_FACTOR = 2;
/** A sized limit never exceeds this multiple of the base, nor the agent bound of one hour. */
export const MAX_FACTOR = 6,
  MAX_CALL_TIMEOUT_MS = 3_600_000;
const SIZED_BY_PROMPT = new Set([
  'review-fast',
  'review-standard',
  'review-deep',
  'architecture',
  'repair-plan',
  'native-repair',
]);

/** The kind of a harness job for sizing. */
export function callKind(job, readOnly) {
  if (!readOnly) return 'native-repair';
  if (job?.kind === 'repair-plan' || job?.purpose === 'edit-proposal') return 'repair-plan';
  if (job?.kind === 'visual-diagnosis' || job?.id === 'visual-diagnosis') return 'visual-diagnosis';
  if (job?.kind === 'visual' || job?.purpose === 'visual-review') return 'visual-review';
  if (['architecture', 'comprehensive'].includes(job?.kind)) return 'architecture';
  return 'review';
}

/**
 * The limit for one provider call.
 * - explicitMs (--call-timeout-seconds) replaces sizing for every adapter.
 * - Codex/Claude: base x kind factor (+ prompt size), at least twice a limit that already expired for this job (previousTimeoutMs),
 *   at least the base, at most MAX_FACTOR x base and one hour.
 * - Other adapters: the base, unchanged.
 * Always bounded by remainingMs (the active-minute budget left), and at least 1 ms.
 */
export function callTimeoutMs({
  adapter,
  baseMs,
  explicitMs,
  kind = 'review',
  tier = 'standard',
  promptBytes = 0,
  previousTimeoutMs,
  remainingMs = Infinity,
}) {
  if (!Number.isSafeInteger(baseMs) || baseMs < 1) throw TypeError('Invalid base call timeout');
  const bound = ms => Math.max(1, Math.min(ms, Number.isFinite(remainingMs) ? Math.floor(remainingMs) : ms));
  if (Number.isSafeInteger(explicitMs) && explicitMs > 0)
    return { timeoutMs: bound(explicitMs), basis: 'explicit', kind, factor: null };
  if (!SIZED_ADAPTERS.includes(adapter)) return { timeoutMs: bound(baseMs), basis: 'base', kind, factor: 1 };
  const key = kind === 'review' ? 'review-' + (['fast', 'deep'].includes(tier) ? tier : 'standard') : kind;
  let factor = CALL_KIND_FACTOR[key] ?? 1;
  if (SIZED_BY_PROMPT.has(key) && promptBytes > SIZE_FREE_BYTES)
    factor += Math.min(
      SIZE_MAX_FACTOR,
      SIZE_STEP_FACTOR * Math.ceil((promptBytes - SIZE_FREE_BYTES) / SIZE_STEP_BYTES),
    );
  const ceiling = Math.min(MAX_FACTOR * baseMs, MAX_CALL_TIMEOUT_MS);
  let ms = Math.round(baseMs * factor);
  const retry = Number.isSafeInteger(previousTimeoutMs) && previousTimeoutMs > 0;
  if (retry) ms = Math.max(ms, 2 * previousTimeoutMs);
  ms = Math.max(baseMs, Math.min(ms, ceiling));
  return {
    timeoutMs: bound(ms),
    basis: retry ? 'sized-after-timeout' : 'sized',
    kind: key,
    factor: Math.round((ms / baseMs) * 100) / 100,
  };
}
