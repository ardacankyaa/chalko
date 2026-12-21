// What a gate cycle that did not end Verified leaves open. A new prompt, or the next stop without one, starts a new cycle from
// the project as it is, so a test weakened or a validator edited in the last cycle would match the new baseline and pass. The
// hold keeps the earlier baseline entries of the files the cycle changed, and the next baseline takes them in place of the
// current ones: the findings stay open until they are fixed, or a person releases the hold with chalko accept --release. It
// covers every file the cycle changed, not only those with a finding, since a finding can depend on another file: putting a
// loosened test back is a fix only together with the product code it was loosened for. A new session starts without a hold.
import { blockingFindings } from './decide.mjs';

/** The project record a person's chalko accept --release writes: holds from before it no longer apply. */
export const RELEASED_RECORD = 'released';

/**
 * The hold a round leaves when it is short of Verified with findings of its own, or when the cycle started with a hold. It covers
 * the files the cycle changed, those of the findings and those already held, with their entries from the cycle's baseline,
 * which are the ones from before the session changed them. A baseline without file hashes, the commit alone, is held whole.
 * @param {Record<string, any>} baseline the cycle's baseline, which takes in the hold it started with
 * @param {{ findings: Record<string, any>[], changed?: string[] | null }} result the evaluation: its open findings and the files
 *   changed since the baseline
 * @param {string} at when the hold is written
 * @returns {Record<string, any> | null}
 */
export function holdOf(baseline, { findings, changed }, at) {
  const earlier = baseline?.hold ?? null;
  const own = blockingFindings(findings.filter(finding => !finding.preexisting));
  if (!own.length && !earlier) return null;
  const paths = [
    ...new Set([...(earlier?.paths ?? []), ...(changed ?? []), ...own.map(finding => finding.file).filter(Boolean)]),
  ].sort();
  const views = [
    ...new Set([...Object.keys(earlier?.views ?? {}), ...own.map(finding => finding.view).filter(Boolean)]),
  ];
  const security = [
    ...new Set([
      ...(earlier?.security ?? []),
      ...own.filter(finding => finding.kind === 'security').map(finding => finding.key),
    ]),
  ];
  const since = earlier?.since ?? at;
  if (earlier?.whole) return { since, at, whole: earlier.whole };
  if (!paths.length && !views.length && !security.length) return null;
  if (!baseline?.files) {
    const whole = { ...baseline };
    delete whole.hold;
    return { since, at, whole };
  }
  const pick = map => Object.fromEntries(paths.map(path => [path, map?.[path] ?? null]));
  return {
    since,
    at,
    head: earlier?.head ?? baseline.head ?? null,
    paths,
    files: pick(baseline.files),
    behavior: pick(baseline.behavior),
    tests: baseline.tests?.files ? pick(baseline.tests.files) : null,
    validators: paths.filter(path => baseline.validators?.includes(path)),
    scripts: paths.filter(path => baseline.scripts?.includes(path)),
    security,
    views: Object.fromEntries(views.map(view => [view, baseline.views?.[view] ?? null])),
  };
}

/** The hold, unless a person released holds after it was first made. */
export const activeHold = (hold, released) =>
  hold && !(released?.at && Date.parse(hold.since) <= Date.parse(released.at)) ? hold : null;

// What a cycle's baseline keeps of the hold it took in: what holdOf reads of it. The held entries are in the baseline already,
// and the session record keeps the hold itself, so a second copy of them would only take up room in the record.
const heldOver = hold => {
  const header = { ...hold };
  for (const key of ['files', 'behavior', 'tests', 'validators', 'scripts']) delete header[key];
  return header;
};

/**
 * The baseline for a new cycle: the project as it is, with the held files as they were before the session changed them. A
 * baseline with no file hashes, the commit alone, has no entries to replace, and keeps the hold so the cycle holds it on.
 * @param {Record<string, any>} baseline
 * @param {Record<string, any> | null} hold
 */
export function withHold(baseline, hold) {
  if (!hold) return baseline;
  if (hold.whole) return { ...hold.whole, source: baseline.source, hold: heldOver(hold) };
  if (!baseline.files) return { ...baseline, hold: heldOver(hold) };
  const held = new Set(hold.paths);
  const overlay = (map, entries) => {
    const out = { ...map };
    for (const path of hold.paths)
      if (entries?.[path] === null || entries?.[path] === undefined) delete out[path];
      else out[path] = entries[path];
    return out;
  };
  const member = (list, members) => [...new Set([...(list ?? []).filter(path => !held.has(path)), ...members])].sort();
  const views = { ...baseline.views };
  for (const [view, hash] of Object.entries(hold.views ?? {}))
    if (hash === null) delete views[view];
    else views[view] = hash;
  return {
    ...baseline,
    head: hold.head ?? baseline.head,
    files: overlay(baseline.files, hold.files),
    behavior: overlay(baseline.behavior ?? {}, hold.behavior),
    validators: member(baseline.validators, hold.validators),
    ...(baseline.scripts ? { scripts: member(baseline.scripts, hold.scripts) } : {}),
    ...(baseline.tests?.files && hold.tests
      ? { tests: { ...baseline.tests, files: overlay(baseline.tests.files, hold.tests) } }
      : {}),
    ...(Array.isArray(baseline.security)
      ? { security: baseline.security.filter(key => !hold.security.includes(key)) }
      : {}),
    views,
    hold: heldOver(hold),
  };
}
