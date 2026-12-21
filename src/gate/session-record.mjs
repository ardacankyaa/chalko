// How a session record is written. It holds one snapshot of the project: a cycle that starts where the last one ended compares
// with the record's carry, so its baseline is written as a reference to it rather than as a second copy. A record over the state
// record limit (store.mjs) is written with less of what the gate compares, what enforces open findings last. First the statements
// of test files go: only the regression rule reads them, and without them it asks Git for a file's earlier version, as for a
// record of an earlier format, or leaves the rule undecided. Then the snapshots are cut down to the commit they started from,
// which evaluate.mjs reports. Every form keeps the session's holds, with what each held test file checked.
import { withHold } from './hold.mjs';

/** The baseline a cycle that starts from the record's carry writes: the hold it took in, so withHold gives the baseline again. */
export const carriedBaseline = hold => ({ carried: true, hold });

/**
 * The baseline a cycle compares with, from the one its record holds, or null for a reference to a carry the record lacks.
 * @param {Record<string, any> | null | undefined} baseline the cycle's baseline as written
 * @param {Record<string, any> | null | undefined} carry the record's carry
 */
export function cycleBaseline(baseline, carry) {
  if (!baseline?.carried) return baseline ?? null;
  return carry ? withHold(carry, baseline.hold ?? null) : null;
}

/**
 * The forms a session record is written in, from the record as it is to the least that still fits: one without the statements of
 * test files, then one whose snapshots are cut down to their commit.
 * @param {Record<string, any>} record
 */
export function* recordForms(record) {
  yield record;
  const lean = {
    ...record,
    carry: withoutStatements(record.carry),
    hold: holdWithoutStatements(record.hold),
    ...(record.cycle ? { cycle: { ...record.cycle, baseline: withoutStatements(record.cycle.baseline) } } : {}),
  };
  yield lean;
  yield {
    ...lean,
    carry: trimmed(lean.carry),
    ...(lean.cycle ? { cycle: { ...lean.cycle, baseline: trimmed(lean.cycle.baseline), review: null } } : {}),
  };
}

const statementless = entries =>
  Object.fromEntries(
    Object.entries(entries).map(([path, entry]) => {
      if (!entry) return [path, entry];
      const rest = { ...entry };
      delete rest.tokens;
      delete rest.pieces;
      return [path, rest];
    }),
  );

/** @param {Record<string, any> | null | undefined} hold */
const holdWithoutStatements = hold => (hold?.tests ? { ...hold, tests: statementless(hold.tests) } : hold);

/** A snapshot, or a carried baseline, with its test record and its hold's left without statements. */
function withoutStatements(snapshot) {
  if (!snapshot) return snapshot;
  const out = { ...snapshot, ...(snapshot.hold ? { hold: holdWithoutStatements(snapshot.hold) } : {}) };
  if (snapshot.tests?.files) out.tests = { ...snapshot.tests, files: statementless(snapshot.tests.files) };
  return out;
}

/** A snapshot cut down to the commit it started from. A carried baseline is the carry, which is cut down in its place. */
function trimmed(snapshot) {
  if (!snapshot || snapshot.carried) return snapshot;
  return {
    head: snapshot.head ?? null,
    files: null,
    validators: [],
    source: snapshot.source,
    trimmed: true,
    ...(snapshot.hold ? { hold: snapshot.hold } : {}),
  };
}
