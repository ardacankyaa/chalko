// The Stop and UserPromptSubmit hooks. A prompt opens a gate cycle with a baseline; each Stop evaluates the project and either
// sends the agent back or lets it stop. Any internal error lets the agent stop: a broken gate must never trap a session.
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite } from '../platform/atomic-write.mjs';
import { outputFolder } from '../platform/folder.mjs';
import { readConfigPin } from '../state/config-pin.mjs';
import {
  ACCEPTED_RECORD,
  ERROR_RECORD,
  FINDINGS_RECORD,
  openProjectState,
  sessionRecordName,
} from '../state/store.mjs';
import { captureBaseline, evaluate } from '../evaluate/evaluate.mjs';
import { sessionHead } from '../platform/git.mjs';
import { decide, STATUS } from './decide.mjs';
import { activeHold, holdOf, RELEASED_RECORD, withHold } from './hold.mjs';
import { expandEncodedArgs, parseGateOptions } from './options.mjs';
import {
  GATE_MARKER,
  clip,
  formatDecision,
  normalizePromptEvent,
  normalizeStopEvent,
  readBoundedJson,
} from './protocol.mjs';
import { allowMessage, continuationReason, reportMarkdown } from './report.mjs';
import { carriedBaseline, cycleBaseline, recordForms } from './session-record.mjs';

const SCHEMA = 1;

/** Antigravity reports these for an ordinary finish; errors and step limits are not a model stop and are not gated. */
const ANTIGRAVITY_FINISH = new Set(['model_stop', 'no_tool_call']);

/**
 * Writes a session record, in the first of its forms that fits (session-record.mjs) rather than the gate failing. A form with its
 * snapshots cut down to the commit makes the next stop count changes from that commit, and say so (evaluate.mjs).
 */
async function writeSession(state, name, record) {
  let refused;
  for (const form of recordForms(record)) {
    try {
      return await state.write(name, form, { compact: true });
    } catch (error) {
      if (!/too large/.test(error?.message ?? '')) throw error;
      refused = error;
    }
  }
  throw refused;
}

function newCycle(baseline, turnId = null) {
  return { id: randomUUID(), turnId, baseline, rounds: 0, lastFingerprint: null };
}

async function projectRoot(installedRoot, eventRoot) {
  const root = installedRoot ?? eventRoot;
  if (!root) throw Error('The hook event names no project folder and the hook has no --root');
  return realpath(root);
}

/**
 * UserPromptSubmit: record what the project looks like before this turn. A nested or repeated Codex prompt keeps its cycle.
 * @param {{ harness: string, input: Record<string, any>, root: string | null, deps?: Record<string, any>, env?: NodeJS.ProcessEnv }} request
 */
export async function runPrompt({ harness, input, root, deps = {}, env = process.env }) {
  if (env[GATE_MARKER] === '1') return { recorded: false, reason: 'nested' };
  const event = normalizePromptEvent(harness, input);
  if (!event.sessionId) throw Error('A prompt event needs a session_id');
  const target = await projectRoot(root, event.root);
  const state = await (deps.openState ?? openProjectState)(target, { env });
  const name = sessionRecordName(harness, event.sessionId);
  const record = await state.read(name);
  if (harness === 'codex' && record?.cycle?.turnId && record.cycle.turnId === event.turnId)
    return { recorded: false, reason: 'same-turn' };
  const baseline = await (deps.captureBaseline ?? captureBaseline)(target);
  const hold = activeHold(record?.hold ?? null, await state.read(RELEASED_RECORD));
  await writeSession(state, name, {
    schema: SCHEMA,
    harness,
    sessionId: event.sessionId,
    last: record?.last ?? null,
    carry: null,
    hold,
    cycle: newCycle(withHold({ ...baseline, source: 'prompt' }, hold), event.turnId ?? null),
  });
  return { recorded: true };
}

function cycleFor(record, harness, event) {
  const cycle = record?.cycle;
  if (!cycle) return null;
  if (harness === 'codex' && cycle.turnId && event.turnId && cycle.turnId !== event.turnId) return null;
  // A cycle that refers to a carry the record no longer holds has nothing to compare with: a new one starts.
  if (!cycleBaseline(cycle.baseline, record.carry)) return null;
  return cycle;
}

/**
 * Stop: evaluate the project and decide. Returns the harness output object and what was decided.
 * @param {{ harness: string, input: Record<string, any>, root: string | null, options: import('./options.mjs').GateOptions,
 *   deps?: Record<string, any>, env?: NodeJS.ProcessEnv }} request
 */
export async function runStop({ harness, input, root, options, deps = {}, env = process.env }) {
  const allow = (kind, message) => ({
    kind,
    decision: 'allow',
    output: formatDecision(harness, { decision: 'allow', message }),
  });
  if (env[GATE_MARKER] === '1') return allow('nested');
  const event = normalizeStopEvent(harness, input);
  if (harness === 'antigravity') {
    if (event.idle === false) return allow('skip', 'Chalko skipped the gate: background tasks are still running.');
    if (event.terminationReason && !ANTIGRAVITY_FINISH.has(event.terminationReason.toLowerCase()))
      return allow(
        'skip',
        'Chalko skipped the gate: the run ended with ' + clip(event.terminationReason, 60) + ', not a model stop.',
      );
  }
  const target = await projectRoot(root, event.root);
  const state = await (deps.openState ?? openProjectState)(target, { env });
  const name = sessionRecordName(harness, event.sessionId);
  const record = (await state.read(name)) ?? { schema: SCHEMA, harness, sessionId: event.sessionId };
  // Without a prompt snapshot the cycle starts from where the session's previous cycle ended (Antigravity has no prompt event, so
  // each task in a conversation starts there), or, at a session's first stop, from the last commit: older uncommitted changes then
  // count as this session's.
  const released = await state.read(RELEASED_RECORD);
  const active = cycleFor(record, harness, event);
  let cycle;
  // The baseline as the record keeps it: one that is the record's carry with a hold taken in is kept as a reference to it.
  let kept;
  if (active) {
    cycle = { ...active, baseline: cycleBaseline(active.baseline, record.carry) };
    kept = active.baseline;
  } else {
    const hold = activeHold(record.hold ?? null, released);
    const start = record.carry ?? {
      // Only the commit: reading the project here would read chalko.config.json before evaluate() checks its pin.
      head: await (deps.sessionHead ?? sessionHead)(target),
      files: null,
      validators: [],
      source: 'first-stop',
    };
    cycle = newCycle(withHold(start, hold), event.turnId ?? null);
    kept = record.carry ? carriedBaseline(hold) : cycle.baseline;
  }

  const previous = env[GATE_MARKER];
  env[GATE_MARKER] = '1';
  let result;
  try {
    const accepted = new Set(((await state.read(ACCEPTED_RECORD))?.findings ?? []).map(finding => finding.key));
    result = await (deps.evaluate ?? evaluate)(
      {
        root: target,
        baseline: cycle.baseline,
        options,
        accepted,
        configPin: await readConfigPin(state),
        review: cycle.review ?? null,
      },
      deps.evaluateDeps,
    );
  } finally {
    if (previous === undefined) delete env[GATE_MARKER];
    else env[GATE_MARKER] = previous;
  }

  const verdict = decide(result, cycle, options);
  const round = verdict.decision === 'continue' ? cycle.rounds + 1 : cycle.rounds;
  const folder = await outputFolder(target);
  await atomicWrite(
    join(folder, 'gate-report.md'),
    reportMarkdown({ harness, verdict, result, round, maxRounds: options.maxRounds }),
    { mode: 0o644 },
  );
  const at = new Date().toISOString();
  // A round or cycle short of Verified keeps the files of its findings held, so a new prompt does not clear them. A hold the
  // person released while this cycle ran is dropped.
  // A baseline cut down to its commit tells neither which files the cycle changed nor what they held before, so the hold the
  // cycle's last round or its prompt left carries on, rather than one made again from the files it no longer names.
  const held = activeHold((active && cycle.baseline?.trimmed ? record.hold : cycle.baseline?.hold) ?? null, released);
  const hold = verdict.status === STATUS.verified ? null : holdOf({ ...cycle.baseline, hold: held }, result, at);
  // The latest open findings of the project, for `chalko status` and `chalko accept`.
  await state.write(FINDINGS_RECORD, {
    schema: SCHEMA,
    at,
    harness,
    status: verdict.status,
    findings: result.findings,
  });
  // A final allow ends the cycle. The next stop without a new prompt starts a fresh one with its own rounds, from the project as
  // this cycle left it.
  await writeSession(
    state,
    name,
    verdict.decision === 'continue'
      ? {
          ...record,
          hold,
          cycle: {
            ...cycle,
            baseline: kept,
            rounds: round,
            lastFingerprint: result.fingerprint,
            lastStopAt: at,
            ...(result.review ? { review: result.review } : {}),
            ...(verdict.preexistingRound ? { preexistingRound: true } : {}),
          },
        }
      : {
          ...record,
          hold,
          cycle: null,
          carry: result.snapshot ? { ...result.snapshot, source: 'previous-cycle' } : null,
          last: { status: verdict.status, why: verdict.why, rounds: round, at },
        },
  );
  if (verdict.decision === 'continue')
    return {
      kind: 'continue',
      decision: 'continue',
      status: verdict.status,
      items: verdict.items.length,
      output: formatDecision(harness, {
        decision: 'continue',
        reason: continuationReason(verdict.items, { round, maxRounds: options.maxRounds }),
      }),
    };
  return { ...allow(verdict.why, allowMessage(verdict, result)), status: verdict.status, items: verdict.items.length };
}

/**
 * Records that the gate could not run, where the project's state can be opened, so `chalko status` does not show the result before
 * it as the latest. The findings and holds of earlier stops are left as they are. Never rejects.
 */
async function recordFailure({ root, harness, message, env, deps }) {
  try {
    if (!root) return;
    const state = await (deps.openState ?? openProjectState)(await realpath(root), { env });
    await state.write(ERROR_RECORD, { schema: SCHEMA, at: new Date().toISOString(), harness, error: message });
  } catch {
    // The allow object is still printed: a broken gate must never trap a session.
  }
}

/**
 * `chalko gate` entry point. Reads one hook event from stdin and prints exactly one JSON object. Every failure prints an allow
 * object with the reason, so the agent can always stop.
 */
export async function gateMain(
  argv,
  { stdin = process.stdin, write = text => process.stdout.write(text), env = process.env, deps = {} } = {},
) {
  let harness = null;
  let root = null;
  try {
    const parsed = parseGateOptions(expandEncodedArgs(argv));
    harness = parsed.harness;
    root = parsed.root;
    const input = await readBoundedJson(stdin);
    root ??= typeof input?.cwd === 'string' ? input.cwd : null;
    if (parsed.promptSnapshot) {
      await runPrompt({ harness, input, root: parsed.root, deps, env });
      write('{}\n');
      return 0;
    }
    const outcome = await runStop({ harness, input, root: parsed.root, options: parsed.options, deps, env });
    write(JSON.stringify(outcome.output) + '\n');
    return 0;
  } catch (error) {
    const message =
      'Chalko could not run the gate, so the work was not verified: ' + clip(error?.message ?? error, 300);
    const output = harness ? formatDecision(harness, { decision: 'allow', message }) : { systemMessage: message };
    await recordFailure({ root, harness, message, env, deps });
    write(JSON.stringify(output) + '\n');
    return 0;
  }
}
