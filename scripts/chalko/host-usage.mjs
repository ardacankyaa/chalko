// Host-agent token use for the current request, read from the host's own session log, so the Stop gate can check its budget before it
// opens another round. Observed formats, not documented contracts:
// - Claude Code transcript (the Stop event's transcript_path): JSONL lines with a top-level ISO `timestamp` and, for model replies,
//   message.{id, usage}; one reply is written as several lines with the same message.id, so each id counts once (its last usage).
// - Codex rollout log (recoverCodexSessionUsage): cumulative token_count events; the request's use is the last cumulative count minus the
//   last one logged before the request started.
// Anything else is "unavailable": unknown usage is never counted as zero.
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { normalizeUsage } from './usage.mjs';
import { recoverCodexSessionUsage } from './codex-session-usage.mjs';

export const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const unavailable = reason => ({ status: 'unavailable', reason });

async function readBounded(path, maxBytes) {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return { error: 'transcript_unreadable' };
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { error: 'transcript_unreadable' };
    if (info.size > maxBytes) return { error: 'transcript_too_large' };
    const buffer = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) {
      const { bytesRead } = await handle.read(buffer, read, info.size - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    return { text: buffer.subarray(0, read).toString('utf8') };
  } finally {
    await handle.close();
  }
}

/** Claude Code: tokens (input incl. cache read/write + output) of model replies logged at or after `since`. A torn last line (a write in
 * progress) is skipped; any other unparseable line or reply without complete counters makes the total unavailable. */
export async function claudeTranscriptUsageSince(transcriptPath, since, { maxBytes = MAX_TRANSCRIPT_BYTES } = {}) {
  if (typeof transcriptPath !== 'string' || !isAbsolute(transcriptPath) || !transcriptPath.endsWith('.jsonl'))
    return unavailable('no_transcript');
  const { text, error } = await readBounded(transcriptPath, maxBytes);
  if (error) return unavailable(error);
  const lines = text.split('\n'),
    replies = new Map();
  let lastLine = lines.length - 1;
  while (lastLine >= 0 && !lines[lastLine].trim()) lastLine--;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    let value;
    try {
      value = JSON.parse(lines[i]);
    } catch {
      // Only the last line may be torn by a write in progress; anything earlier is a gap.
      if (i === lastLine) continue;
      return unavailable('transcript_line_unparseable');
    }
    const usage = value?.message?.usage;
    if (!usage || value.message.role !== 'assistant') continue;
    const at = Date.parse(value.timestamp);
    if (!Number.isFinite(at)) return unavailable('transcript_timestamp_missing');
    if (at < since) continue;
    replies.set(String(value.message.id ?? 'line-' + i), usage);
  }
  let tokens = 0;
  for (const usage of replies.values()) {
    const n = normalizeUsage(usage, { adapter: 'claude', scope: 'call' });
    if (n?.accountingStatus !== 'complete') return unavailable('transcript_usage_incomplete');
    tokens += n.totalBudgetTokens;
  }
  return { status: 'measured', tokens, replies: replies.size, source: 'claude_transcript' };
}

/** Tokens the host agent used for this request so far, or { status: 'unavailable', reason }. */
export async function hostUsageSince({ harness, transcriptPath, sessionId, since, now = Date.now(), deps = {} }) {
  if (!Number.isFinite(since)) return unavailable('request_start_unknown');
  if (harness === 'claude') return claudeTranscriptUsageSince(transcriptPath, since);
  if (harness === 'codex') {
    const recovered = await (deps.recoverCodexSessionUsage ?? recoverCodexSessionUsage)({
      sessionId,
      startedAt: since,
      finishedAt: now,
      since,
    });
    if (recovered.status !== 'recovered') return unavailable(recovered.reason ?? 'session_log_unavailable');
    const total = recovered.usage.totalBudgetTokens,
      before = recovered.before?.totalBudgetTokens ?? 0;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(before) || before > total)
      return unavailable('invalid_token_count');
    return { status: 'measured', tokens: total - before, source: 'codex_rollout' };
  }
  return unavailable('unsupported_harness');
}

/** Before another round: the request's use so far, the largest round (the estimate for the next one, a heuristic, since context grows),
 * and whether that fits in the budget. `previous` are the uses measured at this cycle's earlier stops. Unknown use never fits. */
export function roundBudget({ max, used, previous = [] }) {
  if (!Number.isSafeInteger(used)) return { fits: false, used: null, estimate: null, remaining: null, previous };
  const stops = [...previous, used],
    rounds = stops.map((s, i) => Math.max(0, s - (i ? stops[i - 1] : 0))),
    estimate = Math.max(...rounds),
    remaining = Math.max(0, max - used);
  return { fits: estimate <= remaining, used, estimate, remaining, rounds, stops };
}
