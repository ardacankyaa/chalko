import { hash } from './evidence.mjs';
import { stableCheckText } from './check-output.mjs';
import { MAX_REPAIR_EDITS } from './repair-plan.mjs';
import { event } from './task-events.mjs';
export const severity = { critical: 0, high: 1, medium: 2, low: 3 };
export const isSourceFinding = f => !f.origin && !String(f.id).startsWith('check:') && typeof f.path === 'string';
/** Each applied repair's progress is measured on the findings it was given, and a finding that two repairs leave
 * exactly as it was (same id and the same detail, actual result and location) is stalled: it is no longer retried, and with nothing else
 * to repair the loop stops as no progress. The counts live in the checkpoint, so a restart does not forget them. */
export const STALL_LIMIT = 2;
const findingSignature = f => JSON.stringify([f.detail ?? null, f.actual ?? null, f.path ?? null, f.line ?? null]);
export function noteRepairAttempt(state, batch) {
  const stall = (state.findingStall ??= {});
  for (const f of batch) {
    const entry = stall[f.id],
      signature = findingSignature(f);
    if (!entry || entry.signature !== signature)
      stall[f.id] = { signature, unchanged: entry?.signature === signature ? entry.unchanged : 0 };
  }
}
export function assessLastRepair(state) {
  const repair = state.repairs?.at(-1);
  if (!repair || repair.status !== 'applied' || repair.progress) return;
  const stall = (state.findingStall ??= {}),
    same = new Set();
  let closed = 0,
    unchanged = 0,
    changed = 0;
  for (const id of repair.findings) {
    const f = state.findings.find(x => x.id === id);
    if (!f || f.status === 'resolved') {
      closed++;
      delete stall[id];
      continue;
    }
    const signature = findingSignature(f);
    if (stall[id]?.signature === signature) {
      stall[id].unchanged++;
      unchanged++;
      same.add(id);
    } else {
      stall[id] = { signature, unchanged: 0 };
      changed++;
    }
  }
  repair.progress = {
    attempted: repair.findings.length,
    closed,
    unchanged,
    changed,
    sourceChanged: repair.endRevision !== repair.revision,
    ...(Array.isArray(repair.failureKeys) ? { repeated: assessRepeatedFailures(state, repair, same) } : {}),
  };
  (state.loopRounds ??= []).push({ repair: state.repairs.length, ...repair.progress });
  event(state, 'repair-progress', repair.progress);
}
/** A local failure that an applied repair leaves as it was gets one focused retry with a different strategy, instead
 * of the same batch the same way again. Its identity does not depend on reviewer wording: a failing check is its id plus the parts that
 * fail, or, when its output is not a JSON report, its error class and bounded output excerpt with timings and timestamps normalized
 * (stableCheckText), so fewer failing cases is a different failure, i.e. progress, while a rerun that differs only in timings is not;
 * a source finding is its file and line. Visual, UI/UX and dedicated architecture-review findings have none:
 * they are design or cross-module problems, not something to narrow to one file. Limit: the combined small-repository review (job
 * 'source-architecture') returns source and architecture findings in one list with no objective tag (the review schema has none), so its
 * cross-module findings cannot be told apart and do get an identity; the retry note asks the repairer to report a cross-module or design
 * change as a blocker instead of forcing a single-file fix. */
export const isCheckFinding = f => String(f.id).startsWith('check:');
export function failureKey(f) {
  if (!f || f.improvementId) return null;
  if (isCheckFinding(f))
    return JSON.stringify([
      'check',
      f.id.slice(6),
      Array.isArray(f.failureParts) ? f.failureParts : [f.actual ?? null, stableCheckText(f.detail)],
    ]);
  return isSourceFinding(f) && Number.isInteger(f.line) && f.jobId !== 'architecture-security'
    ? JSON.stringify(['source', f.path, f.line])
    : null;
}
const plainText = v => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : (v ?? null));
/** What a source finding shows, without its title: an exact restatement under a new title has the same evidence. */
export const failureEvidence = f =>
  hash([
    plainText(f.expected),
    plainText(f.actual),
    Array.isArray(f.reproduction) ? f.reproduction.map(plainText) : null,
  ]);
/** The failure identities a repair batch carries, and the evidence of its source findings per identity. */
export function batchFailures(batch) {
  const failureKeys = [],
    evidence = {};
  for (const f of batch) {
    const key = failureKey(f);
    if (!key) continue;
    if (!failureKeys.includes(key)) failureKeys.push(key);
    if (!isCheckFinding(f)) (evidence[key] ??= []).push(failureEvidence(f));
  }
  return { failureKeys, failureEvidence: evidence };
}
/** A failure repeats when, after the repair that was given it, an open finding with its identity is a finding of that batch whose evidence
 * did not change (for a check: the same failing parts or the same output), or an exact restatement of one: another finding at the same
 * place with the same expected and actual behavior and reproduction. A different defect at the same place, or a finding that was not in
 * the batch, is not a repeat. The first repeat schedules the focused retry; its outcome is recorded, and it is never scheduled twice
 * (an entry superseded before it was tried can be scheduled again). */
function assessRepeatedFailures(state, repair, same) {
  const switches = (state.strategySwitches ??= {}),
    attempted = new Set(repair.findings),
    n = state.repairs.length;
  let repeated = 0;
  for (const key of repair.failureKeys) {
    const before = new Set(repair.failureEvidence?.[key] ?? []);
    const open = state.findings.filter(
      f =>
        f.status !== 'resolved' &&
        failureKey(f) === key &&
        (attempted.has(f.id)
          ? isCheckFinding(f) || same.has(f.id)
          : !isCheckFinding(f) && before.has(failureEvidence(f))),
    );
    const entry = switches[key],
      ids = open.map(f => f.id);
    if (entry?.status === 'tried' && entry.repair === n) {
      const targets = new Set(entry.findings ?? []),
        targetEvidence = new Set(
          state.findings.filter(f => targets.has(f.id) && !isCheckFinding(f)).map(failureEvidence),
        );
      const retriedOpen = open.filter(
          f => targets.has(f.id) || (!isCheckFinding(f) && targetEvidence.has(failureEvidence(f))),
        ),
        afterIds = retriedOpen.map(f => f.id);
      Object.assign(entry, {
        status: afterIds.length ? 'unchanged' : 'cleared',
        findingsAfter: afterIds,
        evidenceAfter: retriedOpen.filter(f => !isCheckFinding(f)).map(failureEvidence),
      });
      event(state, 'strategy-switch-result', { key, status: entry.status, repair: n, findings: afterIds });
    }
    if (!ids.length) continue;
    repeated++;
    if (!entry || entry.status === 'superseded') {
      switches[key] = {
        status: 'pending',
        title: String(open[0].title).slice(0, 240),
        afterRepair: n,
        findings: ids,
        previousChangedFiles: repair.changedFiles ?? null,
        ...(entry ? { superseded: (entry.superseded ?? 0) + 1 } : {}),
      };
      event(state, 'failure-repeated', { key, afterRepair: n, findings: ids });
    }
  }
  return repeated;
}
/** The note that goes with a focused retry: what stayed unchanged, what the failed attempt changed, and a different approach. */
export function focusedRetryNote(state, batch, keys, narrowed = true) {
  const entries = keys.map(k => state.strategySwitches?.[k]).filter(Boolean),
    ids = new Set(entries.flatMap(e => e.findings ?? []));
  const items = batch.filter(f => ids.has(f.id)).map(f => f.id),
    files = [...new Set(entries.flatMap(e => e.previousChangedFiles ?? []))],
    one = items.length === 1;
  const colocated = batch.some(f => !isCheckFinding(f) && !ids.has(f.id)),
    hasChecks = batch.some(isCheckFinding);
  const extras =
    colocated && hasChecks
      ? ' plus co-located findings at that location and the failing required checks'
      : colocated
        ? ' and co-located findings at that location'
        : hasChecks
          ? ' and the failing required checks'
          : '';
  return (
    '\nStrategy change (focused retry): the previous repair left ' +
    (one ? 'this failure' : 'these failures') +
    ' unchanged: ' +
    JSON.stringify(items) +
    '. ' +
    (files.length ? 'That repair changed ' + JSON.stringify(files.slice(0, 20)) + '; ' : '') +
    'do not repeat that approach. ' +
    (narrowed
      ? 'This batch is narrowed to ' + (one ? 'that failure' : 'those failures') + extras + '. '
      : 'The other items are the source findings the normal batch carries; the cause may be in their code. ') +
    'Re-read its evidence, find the root cause in the code it points at and the code that code depends on, and fix it there with a different approach. If a correct fix needs a cross-module or design change, files outside this scope, or context you do not have, report exactly what is missing as the blocker instead of guessing or forcing a single-file workaround.'
  );
}
/** Stalled: two repairs left the finding exactly as it was, or it is a finding the focused retry left unchanged, or an exact
 * restatement of one. A new finding at the same place with its own evidence is not stalled; it gets a normal repair. */
export const stalledFindings = state => {
  const spent = Object.entries(state.strategySwitches ?? {}).filter(([, s]) => s.status === 'unchanged');
  const retried = f =>
    spent.some(
      ([key, s]) =>
        failureKey(f) === key &&
        ((s.findingsAfter ?? s.findings ?? []).includes(f.id) ||
          (!isCheckFinding(f) && (s.evidenceAfter ?? []).includes(failureEvidence(f)))),
    );
  return state.findings.filter(
    f =>
      f.status !== 'resolved' &&
      ((state.findingStall?.[f.id]?.unchanged ?? 0) >= STALL_LIMIT || (spent.length > 0 && retried(f))),
  );
};
export function selectRepairBatch(findings, { revision } = {}) {
  const open = findings.filter(f => f.status !== 'resolved' && (f.origin !== 'visual' || f.revision === revision));
  // Failed-check paths are reporting placeholders, not causal repair targets.
  // Keep them in the ledger and use them only when no grounded source exists.
  const sources = open.filter(f => !f.id.startsWith('check:'));
  const pending = (sources.length ? sources : open).sort((a, b) => severity[a.severity] - severity[b.severity]),
    groups = new Map();
  for (const f of pending) {
    const key = f.path;
    if (!groups.has(key)) {
      if (groups.size === MAX_REPAIR_EDITS) continue;
      groups.set(key, []);
    }
    groups.get(key).push(f);
  }
  const values = [...groups.values()],
    picked = [...values.map(g => g[0]), ...values.flatMap(g => g.slice(1))].slice(0, 12);
  // Append up to four open required-check findings to each source batch so the repair can address their failing parts (detail).
  // Their placeholder paths are evidence locations, not edit targets.
  return sources.length ? [...picked, ...open.filter(f => f.id.startsWith('check:')).slice(0, 4)] : picked;
}
