import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { normalizeUsage } from './usage.mjs';

// Codex writes each session to a rollout log, $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local time>-<session id>.jsonl (CODEX_HOME
// defaults to ~/.codex). The first line is {type:"session_meta",payload:{id}}; after each completed model request it appends
// {type:"event_msg",payload:{type:"token_count",info:{total_token_usage,last_token_usage}}}, where total_token_usage is the session's
// cumulative count (input_tokens includes cached_input_tokens). A call stopped at its time limit never prints `turn.completed`, so its
// usage would be unknown and the token budget unenforceable. This reads that one session's log
// afterwards. Assumptions (observed format, not a documented contract): the layout and fields above. Anything else is "unavailable" and
// the usage stays unknown. A request still running when the process was stopped is not in the log, and a forced kill can drop lines
// Codex had not flushed: a line that does not parse is a detected gap and makes the log unavailable; an undetected loss stays possible.
// contextWindow (info.model_context_window of the final token_count) bounds one request's input; the caller charges the unlogged
// request at twice it (input bound + output bound), a conservative assumption-based bound, not a provider guarantee.

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_SESSION_LOG_BYTES = 16 * 1024 * 1024;
const DAY = 86_400_000;
const COUNT = v => Number.isSafeInteger(v) && v >= 0;

/** The Codex sessions folder: $CODEX_HOME/sessions, or ~/.codex/sessions. */
export function defaultCodexSessionsDir(env = process.env) {
  const home =
    typeof env.CODEX_HOME === 'string' && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(homedir(), '.codex');
  return join(home, 'sessions');
}
const inside = (root, path) => {
  const r = relative(root, path);
  return !!r && !r.startsWith('..' + sep) && r !== '..' && !isAbsolute(r);
};
const pad = n => String(n).padStart(2, '0');
/** Day folders that can hold a session started between startedAt and finishedAt (local and UTC dates, one day either side). */
function dayFolders(startedAt, finishedAt) {
  const days = new Set();
  for (let t = startedAt - DAY; t <= finishedAt + DAY; t += DAY / 2) {
    const d = new Date(t);
    days.add([d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('/'));
    days.add([d.getUTCFullYear(), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())].join('/'));
  }
  return [...days].slice(0, 8);
}
const unavailable = reason => ({ status: 'unavailable', reason });
function counters(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const c = {
    input: raw.input_tokens,
    cached: raw.cached_input_tokens ?? 0,
    output: raw.output_tokens,
    reasoning: raw.reasoning_output_tokens ?? 0,
  };
  return Object.values(c).every(COUNT) && c.cached <= c.input && c.reasoning <= c.output ? c : null;
}

/**
 * Recover the final cumulative usage of one Codex session from its own rollout log.
 * Reads only a file whose name ends in -<sessionId>.jsonl in a day folder near the call, whose real path is inside the real sessions
 * folder, at most maxBytes, and whose session_meta id equals sessionId. Returns {status:'recovered',usage,contextWindow,file} or
 * {status:'unavailable',reason}; it never throws for a missing or malformed log.
 */
export async function recoverCodexSessionUsage({
  sessionId,
  sessionsDir = defaultCodexSessionsDir(),
  startedAt,
  finishedAt = Date.now(),
  maxBytes = MAX_SESSION_LOG_BYTES,
  // Optional: also return `before`, the cumulative usage of the last token_count logged before this time (by the line's top-level
  // timestamp; a line without one counts as after it), so a caller can charge only what a request used.
  since,
} = {}) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return unavailable('invalid_session_id');
  if (typeof sessionsDir !== 'string' || !isAbsolute(sessionsDir)) return unavailable('invalid_sessions_dir');
  if (
    !Number.isFinite(startedAt) ||
    !Number.isFinite(finishedAt) ||
    finishedAt < startedAt ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  )
    return unavailable('invalid_window');
  let root;
  try {
    root = await realpath(sessionsDir);
  } catch {
    return unavailable('sessions_dir_missing');
  }
  const suffix = '-' + sessionId.toLowerCase() + '.jsonl',
    matches = [];
  for (const day of dayFolders(startedAt, finishedAt)) {
    let names;
    try {
      names = await readdir(join(root, ...day.split('/')));
    } catch {
      continue;
    }
    for (const name of names)
      if (name.startsWith('rollout-') && name.toLowerCase().endsWith(suffix))
        matches.push(join(root, ...day.split('/'), name));
  }
  const files = [...new Set(matches)];
  if (!files.length) return unavailable('session_log_missing');
  if (files.length > 1) return unavailable('session_log_ambiguous');
  let real;
  try {
    real = await realpath(files[0]);
  } catch {
    return unavailable('session_log_missing');
  }
  if (!inside(root, real)) return unavailable('outside_sessions_dir');
  let text;
  const handle = await open(real, 'r').catch(() => null);
  if (!handle) return unavailable('session_log_unreadable');
  try {
    const info = await handle.stat();
    if (!info.isFile()) return unavailable('session_log_unreadable');
    if (info.size > maxBytes) return unavailable('log_too_large');
    const buffer = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) {
      const { bytesRead } = await handle.read(buffer, read, info.size - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    text = buffer.subarray(0, read).toString('utf8');
  } finally {
    await handle.close();
  }
  let meta = null,
    last = null,
    window = null,
    previous = null,
    before = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    // A line that is not JSON (typically a torn last line after a forced kill) is a detected gap: lines may be missing.
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return unavailable('log_line_unparseable');
    }
    if (!value || typeof value !== 'object') continue;
    if (value.type === 'session_meta' && meta === null) {
      meta = value.payload?.id ?? null;
      continue;
    }
    if (value.type !== 'event_msg' || value.payload?.type !== 'token_count' || !value.payload.info) continue;
    const total = counters(value.payload.info.total_token_usage);
    if (!total) return unavailable('invalid_token_count');
    if (previous && (total.input < previous.input || total.output < previous.output || total.cached < previous.cached))
      return unavailable('counters_decreased');
    const w = value.payload.info.model_context_window;
    previous = total;
    last = total;
    const at = Date.parse(value.timestamp);
    if (Number.isFinite(since) && Number.isFinite(at) && at < since) before = total;
    window = Number.isSafeInteger(w) && w > 0 ? w : null;
  }
  if (typeof meta !== 'string' || meta.toLowerCase() !== sessionId.toLowerCase())
    return unavailable('session_meta_mismatch');
  if (!last) return unavailable('no_token_count');
  const cumulative = c =>
    normalizeUsage(
      {
        input_tokens: c.input,
        cached_input_tokens: c.cached,
        output_tokens: c.output,
        reasoning_output_tokens: c.reasoning,
      },
      { adapter: 'codex', scope: 'session_cumulative' },
    );
  const usage = cumulative(last);
  if (usage?.accountingStatus !== 'complete') return unavailable('invalid_token_count');
  usage.source = 'provider_reported_recovered';
  return {
    status: 'recovered',
    usage,
    contextWindow: window,
    file: relative(root, real).split(sep).join('/'),
    ...(Number.isFinite(since) ? { before: before ? cumulative(before) : null } : {}),
  };
}
