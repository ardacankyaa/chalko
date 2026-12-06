// Which rendered-UI failures predate the agent's request. The first-round evidence hook measures the output before the agent edits and
// stores the measurement in the owner record (outside the project, so the agent cannot rewrite it). At Stop, a failing built-in UI check
// whose problems were all already there (same view, same or lower count), with no failing declared journey, no new problem and no check
// error, is pre-existing: it stays open in the report instead of sending the agent back. Journeys are declared acceptance behavior and
// always go back. When both measurements list every failing element, the comparison is per element (selector and text): an element that
// fails now but did not before is new, and one the agent changed (its measured value differs) but that still fails is "touched" and goes
// back once, because the agent worked on it and stopped short (seen natively: a note raised from 3.71:1 to 4.43:1 against 4.5).
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UI_CHECK_ID } from './ui-check.mjs';

const MAX_VIEWS = 200,
  MAX_KEYS = 60,
  MAX_SMOKE = 100,
  MAX_RESULT_BYTES = 8 * 1024 * 1024,
  KEY = /^[\w.:-]{1,80}$/,
  MAX_ELEMENTS = 24;
const count = v => (Number.isFinite(v) && v >= 0 ? v : 1);
const viewKey = v =>
  typeof v?.id === 'string' && v.id
    ? v.id
    : String(v?.route ?? '?') +
      '@' +
      (Array.isArray(v?.viewport) ? v.viewport.join('x') : '?') +
      (v?.journeyId ? '#' + v.journeyId : '');

/** Selector and quoted text of an element descriptor (`div.note "Text" 3.71:1 (needs 4.5)` → `div.note "Text"`): what stays the same
 * when the agent changes the element's measured value. */
export const elementIdentity = d => /^\S+(?: "[^"]*")?/.exec(String(d))?.[0] ?? String(d);

/** A compact measurement of a runUiCheck result: problem counts per view and key, the failing elements where the check recorded all of
 * them, failing smoke selectors, failing journeys, error. */
export function uiMeasurement(result) {
  const problems = {},
    elements = {};
  for (const v of [...(result?.views ?? []), ...(result?.sectionViews ?? [])].slice(0, MAX_VIEWS)) {
    const entries = (v?.problems ?? []).filter(p => typeof p?.key === 'string').slice(0, MAX_KEYS);
    if (!entries.length) continue;
    const view = viewKey(v).slice(0, 200);
    problems[view] = Object.fromEntries(entries.map(p => [p.key, count(p.value)]));
    // Only a complete list allows a per-element comparison; a partial one falls back to counts.
    const complete = entries.filter(
      p =>
        Array.isArray(p.elements) &&
        p.elements.length &&
        p.elements.length === count(p.value) &&
        p.elements.length <= MAX_ELEMENTS,
    );
    if (complete.length)
      elements[view] = Object.fromEntries(complete.map(p => [p.key, p.elements.map(e => String(e).slice(0, 200))]));
  }
  return {
    schema: 1,
    problems,
    ...(Object.keys(elements).length ? { elements } : {}),
    smoke: (result?.smokeChecks ?? [])
      .filter(c => c?.status === 'failed')
      .map(c => String(c.selector ?? '').slice(0, 200))
      .slice(0, MAX_SMOKE),
    journeys: (result?.interactionChecks ?? [])
      .filter(c => c && c.passed === false)
      .map(c => String(c.id).slice(0, 120)),
    error: Boolean(result?.error),
  };
}

/** A stored measurement, validated; null when absent or malformed (then nothing counts as pre-existing). */
export function parseUiMeasurement(raw) {
  if (!raw || raw.schema !== 1 || typeof raw.problems !== 'object' || Array.isArray(raw.problems)) return null;
  const views = Object.entries(raw.problems);
  if (views.length > MAX_VIEWS) return null;
  for (const [, keys] of views) {
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return null;
    const entries = Object.entries(keys);
    if (entries.length > MAX_KEYS || entries.some(([k, n]) => !KEY.test(k) || !Number.isFinite(n) || n < 0))
      return null;
  }
  if (!Array.isArray(raw.smoke) || raw.smoke.length > MAX_SMOKE || raw.smoke.some(s => typeof s !== 'string'))
    return null;
  if (!Array.isArray(raw.journeys) || raw.journeys.some(s => typeof s !== 'string')) return null;
  if (typeof raw.error !== 'boolean') return null;
  if (raw.elements !== undefined) {
    if (!raw.elements || typeof raw.elements !== 'object' || Array.isArray(raw.elements)) return null;
    for (const [view, keys] of Object.entries(raw.elements)) {
      if (!Object.hasOwn(raw.problems, view) || !keys || typeof keys !== 'object' || Array.isArray(keys)) return null;
      for (const [key, list] of Object.entries(keys))
        if (
          !Object.hasOwn(raw.problems[view], key) ||
          !Array.isArray(list) ||
          list.length > MAX_ELEMENTS ||
          list.some(e => typeof e !== 'string' || e.length > 200)
        )
          return null;
    }
  }
  return raw;
}

/** Compares the current measurement with the one taken before the request. preexisting is true only when the current check fails, every
 * failing part was already present at the same view with the same or a higher count (and, with complete element lists, as the same element
 * with the same measured value), and no journey fails. touched lists elements the agent changed that still fail; with touchedSent (they
 * already went back once in this cycle) they no longer keep the failure from being pre-existing. */
export function classifyUiFailure(before, now, { touchedSent = false } = {}) {
  const journeys = now.journeys,
    added = [],
    touched = [];
  for (const [view, keys] of Object.entries(now.problems))
    for (const [key, n] of Object.entries(keys)) {
      const was = before.problems[view]?.[key];
      if (was === undefined) added.push(key + ' at ' + view + ' (new)');
      else if (n > was) added.push(key + ' at ' + view + ' (' + was + ' → ' + n + ')');
      else {
        const prior = before.elements?.[view]?.[key],
          current = now.elements?.[view]?.[key];
        if (!prior || !current) continue;
        const left = [...prior];
        for (const e of current) {
          const at = left.indexOf(e);
          if (at >= 0) {
            left.splice(at, 1);
            continue;
          }
          const same = left.findIndex(p => elementIdentity(p) === elementIdentity(e));
          if (same < 0) added.push(key + ' at ' + view + ': ' + e + ' (new element)');
          else {
            touched.push(key + ' at ' + view + ': ' + e + ' (was ' + left[same] + ')');
            left.splice(same, 1);
          }
        }
      }
    }
  for (const selector of now.smoke)
    if (!before.smoke.includes(selector)) added.push('click failed on ' + selector + ' (new)');
  if (now.error && !before.error) added.push('UI check error (new)');
  const failing = Object.keys(now.problems).length > 0 || now.smoke.length > 0 || now.error || journeys.length > 0;
  return {
    preexisting: failing && !journeys.length && !added.length && !now.error && (!touched.length || touchedSent),
    journeys,
    added,
    touched,
  };
}

/** At Stop: the ids of required checks whose failure predates the request (at most the built-in UI check), with the comparison.
 * The current result must be the one the gate's own run produced (same capture packet hash); otherwise nothing is pre-existing. */
export async function preexistingUiFailures(
  root,
  report,
  baselineUi,
  { read = readCurrentUiResult, touchedSent = false } = {},
) {
  const before = parseUiMeasurement(baselineUi);
  const check = (report?.checks ?? []).find(
    c => c.id === UI_CHECK_ID && c.required && c.current && c.evidence?.status === 'failed',
  );
  if (!before || !check) return { ids: new Set(), comparison: null };
  const current = await read(root);
  const hash = check.evidence.capturePacketHash;
  if (!current || typeof hash !== 'string' || current.capturePacketHash !== hash)
    return { ids: new Set(), comparison: null };
  const comparison = classifyUiFailure(before, uiMeasurement(current), { touchedSent });
  return { ids: comparison.preexisting ? new Set([UI_CHECK_ID]) : new Set(), comparison };
}

export async function readCurrentUiResult(root) {
  try {
    const file = join(root, '.chalko', 'ui', 'ui-check.json'),
      info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_RESULT_BYTES) return null;
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
