// The wire contract between a harness hook and the gate: what a Stop or UserPromptSubmit event may contain, and the exact object
// each harness expects back on stdout.
import { isAbsolute } from 'node:path';

export const HARNESSES = Object.freeze(['claude', 'codex', 'antigravity']);
/** Set while the gate runs, so a CHALKO process started by the gate (a reviewer, a check) never gates itself. */
export const GATE_MARKER = 'CHALKO_GATE_ACTIVE';
export const MAX_INPUT_BYTES = 1024 * 1024;
export const MAX_REASON = 6000;
export const MAX_MESSAGE = 2000;
export const STOP_INTERRUPTED = 'The Chalko Stop hook was interrupted; the work was not verified.';

export function clip(value, max) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function text(value, max, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max || value.includes('\0'))
    throw Error('Invalid event field: ' + name);
  return value;
}

function bool(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') throw Error('Invalid event field: ' + name);
  return value;
}

function assertEventObject(harness, input) {
  if (!HARNESSES.includes(harness)) throw Error('Unsupported harness: ' + harness);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Hook event must be a JSON object');
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES) throw Error('Hook event is too large');
}

/**
 * Validates a harness Stop payload. Unknown fields are ignored; known fields are type- and size-checked.
 * @returns {{ harness: string, root: string | null, sessionId: string | null, turnId?: string | null,
 *   continuation: boolean | null, idle: boolean | null, terminationReason: string | null }}
 */
export function normalizeStopEvent(harness, input) {
  assertEventObject(harness, input);
  if (harness === 'antigravity') {
    const paths = input.workspacePaths ?? [];
    if (!Array.isArray(paths) || paths.length > 64) throw Error('Invalid event field: workspacePaths');
    for (const path of paths)
      if (text(path, 4096, 'workspacePaths') === null) throw Error('Invalid event field: workspacePaths');
    return {
      harness,
      root: paths.find(path => isAbsolute(path)) ?? null,
      sessionId: text(input.conversationId, 200, 'conversationId'),
      continuation: null,
      idle: bool(input.fullyIdle, 'fullyIdle'),
      terminationReason: text(input.terminationReason, 100, 'terminationReason'),
    };
  }
  const name = text(input.hook_event_name, 64, 'hook_event_name');
  if (name !== null && name !== 'Stop') throw Error('The gate handles only Stop events');
  const cwd = text(input.cwd, 4096, 'cwd');
  return {
    harness,
    root: cwd && isAbsolute(cwd) ? cwd : null,
    sessionId: text(input.session_id, 200, 'session_id'),
    ...(harness === 'codex' ? { turnId: text(input.turn_id, 200, 'turn_id') } : {}),
    continuation: bool(input.stop_hook_active, 'stop_hook_active'),
    idle: null,
    terminationReason: null,
  };
}

/** Validates a UserPromptSubmit payload (Claude Code and Codex), which opens a new gate cycle. */
export function normalizePromptEvent(harness, input) {
  assertEventObject(harness, input);
  if (harness === 'antigravity') throw Error('Antigravity has no prompt event');
  if (input.hook_event_name !== 'UserPromptSubmit') throw Error('Expected a UserPromptSubmit event');
  const cwd = text(input.cwd, 4096, 'cwd');
  return {
    harness,
    root: cwd && isAbsolute(cwd) ? cwd : null,
    sessionId: text(input.session_id, 200, 'session_id'),
    ...(harness === 'codex' ? { turnId: text(input.turn_id, 200, 'turn_id') } : {}),
  };
}

/**
 * The stdout object for one decision. 'continue' sends the agent back with a reason; 'allow' lets it stop. Allow never emits
 * continue:false, which would force-stop a Codex session.
 * @param {string} harness
 * @param {{ decision?: 'continue' | 'allow', reason?: string, message?: string }} [outcome]
 */
export function formatDecision(harness, { decision, reason, message } = {}) {
  if (!HARNESSES.includes(harness)) return {};
  if (decision === 'continue') {
    const body = typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON) : '';
    if (!body) throw Error('A continuation needs a reason');
    return harness === 'antigravity' ? { decision: 'continue', reason: body } : { decision: 'block', reason: body };
  }
  if (decision !== 'allow') throw Error('Unknown gate decision: ' + decision);
  if (harness === 'antigravity') return { decision: 'stop' };
  const body = typeof message === 'string' ? message.trim().slice(0, MAX_MESSAGE) : '';
  return body ? { systemMessage: body } : {};
}

/**
 * Reads one JSON document from a stream, bounded in size and time.
 * @param {import('node:stream').Readable} stream
 * @param {{ maxBytes?: number, timeoutMs?: number, signal?: AbortSignal }} [limits]
 */
export function readBoundedJson(stream, { maxBytes = MAX_INPUT_BYTES, timeoutMs = 10000, signal } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const end = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', end);
      if (error) {
        stream.destroy?.();
        rejectPromise(error);
      } else {
        stream.pause?.();
        resolvePromise(value);
      }
    };
    const onData = chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += bytes.length;
      if (size > maxBytes) return end(Error('Hook event exceeds ' + maxBytes + ' bytes'));
      chunks.push(bytes);
    };
    const onEnd = () => {
      let value;
      try {
        value = JSON.parse(
          Buffer.concat(chunks)
            .toString('utf8')
            .replace(/^\uFEFF/, ''),
        );
      } catch {
        return end(Error('Hook event is not valid JSON'));
      }
      end(null, value);
    };
    const abort = () => end(Error(STOP_INTERRUPTED));
    const timer = setTimeout(() => end(Error('Timed out reading the hook event')), timeoutMs);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', end);
    stream.resume?.();
  });
}
