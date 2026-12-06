// What a failing check says, bounded, for the agent that has to fix it. Check output is project data, never instructions.
const clip = (value, max) => {
  const s = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
};
// An object value (for example {before, after}) keeps every field, each clipped, so the change between them stays visible.
const brief = value =>
  typeof value === 'string'
    ? clip(value, 300)
    : value === undefined
      ? undefined
      : value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value)
              .slice(0, 6)
              .map(([k, v]) => [k, clip(typeof v === 'string' ? v : JSON.stringify(v), 220)]),
          )
        : clip(JSON.stringify(value), 300);
function parsed(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}
/** Objects reporting passed:false anywhere in a JSON check report, including JSON nested in an `output` string (a check that runs other
 * checks). Each becomes {id, criterion, expected, actual} with long values clipped. */
function failedItems(value, out, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6 || out.length >= 12) return;
  if (Array.isArray(value)) {
    for (const v of value) failedItems(v, out, depth + 1);
    return;
  }
  if (value.passed === false && (typeof value.id === 'string' || typeof value.criterion === 'string')) {
    const nested = typeof value.output === 'string' ? parsed(value.output.trim()) : null,
      before = out.length;
    if (nested) failedItems(nested, out, depth + 1);
    // A wrapper whose nested report names the failing parts is replaced by them.
    if (out.length === before)
      out.push(
        Object.fromEntries(
          Object.entries({
            id: value.id,
            criterion: value.criterion && clip(value.criterion, 240),
            expected: brief(value.expected),
            actual: brief(value.actual ?? value.output),
          }).filter(([, v]) => v !== undefined && v !== ''),
        ),
      );
    return;
  }
  for (const v of Object.values(value)) {
    if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
      const nested = parsed(v.trim());
      if (nested) failedItems(nested, out, depth + 1);
    } else failedItems(v, out, depth + 1);
  }
}
const ERROR_LINE =
  /\b(?:error|errors|fail|failed|failure|failing|assert|assertion|assertionerror|exception|expected|not ok|panic|traceback|cannot|unable)\b|✖|✗/i;
/** Plain-text output, bounded: whole when short; otherwise the first lines, the region around the first line that looks like an error,
 * and the last lines, with the number of lines left out; the last lines alone would lose an error printed earlier. */
function excerpt(text, max) {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+$/, '')),
    n = lines.length,
    line = l => clip(l, 240);
  if (n <= 12) {
    const whole = 'Output (' + n + ' lines): ' + lines.map(line).join(' | ');
    if (whole.length <= max) return whole;
  }
  const keep = new Set(),
    add = (from, to) => {
      for (let i = Math.max(0, from); i < Math.min(n, to); i++) keep.add(i);
    };
  add(0, 3);
  const first = lines.findIndex(l => ERROR_LINE.test(l));
  if (first >= 0) add(first - 1, first + 4);
  add(n - 5, n);
  const parts = [];
  let last = -1,
    omitted = 0;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > last + 1) {
      parts.push('[' + (i - last - 1) + ' lines omitted]');
      omitted += i - last - 1;
    }
    parts.push(line(lines[i]));
    last = i;
  }
  const body = parts.join(' | '),
    label = 'Output excerpt (' + n + ' lines; ' + omitted + ' omitted): ';
  if (label.length + body.length <= max) return label + body;
  // Over the bound: shrink every kept line evenly so the head, the error and the tail all stay.
  const each = Math.max(
    20,
    Math.floor(
      (max - label.length - parts.filter(p => p.startsWith('[')).reduce((s, p) => s + p.length + 3, 0)) /
        Math.max(1, parts.filter(p => !p.startsWith('[')).length),
    ) - 3,
  );
  return clip(label + parts.map(p => (p.startsWith('[') ? p : clip(p, each))).join(' | '), max);
}
/** Parses route/viewport locations from ui-check output and maps the primary route to a static file in manifestFiles when present. */
export function uiCheckFailureLocation(output, manifestFiles = []) {
  const text = String(output ?? '').trim();
  if (!text) return null;
  const files = new Set((manifestFiles ?? []).map(f => String(f).replaceAll('\\', '/')));
  const mapRoute = route => {
    const clean = String(route || '/').split(/[?#]/)[0] || '/';
    const trimmed = clean.replace(/^\/+/, '');
    const candidates =
      clean === '/' ? ['index.html'] : [trimmed, trimmed.replace(/\/+$/, '') + '/index.html', trimmed + '.html'];
    return candidates.find(c => files.has(c)) ?? clean;
  };
  const routes = [],
    viewports = [];
  const start = text.indexOf('{'),
    report = start === 0 ? parsed(text) : null;
  if (report && Array.isArray(report.views)) {
    for (const v of report.views) {
      if (!v || !Array.isArray(v.problems) || !v.problems.length) continue;
      if (typeof v.route === 'string' && !routes.includes(v.route)) routes.push(v.route);
      const vp = Array.isArray(v.viewport) ? v.viewport.join('x') : null;
      if (vp && !viewports.includes(vp)) viewports.push(vp);
    }
  } else {
    for (const m of text.matchAll(/(?:^|[\s,(])([^\s,@()]+?)@(\d+x\d+)(?=[=,\s):]|$)/g)) {
      const route = m[1],
        vp = m[2];
      if (!routes.includes(route)) routes.push(route);
      if (!viewports.includes(vp)) viewports.push(vp);
    }
  }
  if (!routes.length && !viewports.length) return null;
  const primaryRoute = routes[0] ?? '/';
  const path = mapRoute(primaryRoute);
  const targetLabel =
    routes.length > 1 ? routes.slice(0, 3).map(mapRoute).join(', ') + (routes.length > 3 ? ', …' : '') : path;
  const location = targetLabel + (viewports.length ? ' (' + viewports.join(', ') + ')' : '');
  return { path, routes, viewports, location };
}
function compactUiProblemLine(line, exampleMax) {
  // Problem keys are dotted (contrast.belowAA, overflow.horizontal), so the key allows dots.
  const m = line.match(/^([\w.]+)\s*>\s*[^()]+\(([^)]+)\)\s+at\s+([^:]+?)(?::\s*(.+))?$/);
  if (!m) return clip(line, 120);
  const [, key, hint, viewsPart, ex] = m;
  const valMatch = viewsPart.match(/=([^\s,]+)/);
  const val = valMatch ? ', ' + valMatch[1] : '';
  const head = key + ' (' + hint + val + ')';
  return ex ? head + ': ' + clip(ex, exampleMax) : head;
}
const JOURNEY_FAILED = /^journey .+ failed/;
// "journey ID failed (CRITERION): step N ACTION — REASON" → "journey ID failed: step N ACTION — REASON (CRITERION)", so clipping a short
// summary cuts the long criterion text rather than the step that failed.
function compactJourneyLine(line, max) {
  const m = line.match(/^journey (\S+) failed \((.*)\): (step \d+ .*)$/);
  return clip(m ? 'journey ' + m[1] + ' failed: ' + m[3] + ' (' + m[2] + ')' : line, max);
}
/** Failed-journey lines of UI check text output, in order; each names the journey, its criterion and the step that failed. */
export function uiJourneyFailures(output) {
  return String(output ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => JOURNEY_FAILED.test(l));
}
/** A single-line bounded summary of why a check failed, suitable for CLI text summaries and open-item lists. */
export function failedCheckSummary(checkId, output, max = 260) {
  const text = String(output ?? '').trim();
  if (!text) return null;
  const isUi = checkId === 'chalko:ui' || checkId === 'runtime-ui' || /^CHALKO UI check FAILED:/m.test(text);
  if (isUi) {
    const start = text.indexOf('{'),
      report = start === 0 ? parsed(text) : null;
    if (report && Array.isArray(report.views)) {
      const seen = new Map();
      for (const v of report.views) {
        for (const p of v?.problems ?? []) {
          if (!seen.has(p.key)) seen.set(p.key, p);
        }
      }
      if (seen.size) {
        const parts = [...seen.values()].slice(0, 4).map(p => {
          const val = p.value !== null && p.value !== undefined ? ', ' + p.value : '';
          const ex = Array.isArray(p.examples) && p.examples.length ? ': ' + clip(p.examples[0], 45) : '';
          return p.key + (val ? ' (' + p.value + ')' : '') + ex;
        });
        return clip(parts.join('; '), max);
      }
      if (report.error) return clip(report.error, max);
    }
    const lines = text
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(
        l =>
          l &&
          !l.startsWith('CHALKO_CAPTURE_SHA256 ') &&
          !l.startsWith('Loosened by ') &&
          !l.startsWith('Coverage limit:') &&
          !l.startsWith('Warning:'),
      );
    // A failing journey is declared acceptance behavior, so it leads; threshold problems follow (stable order otherwise).
    const problemLines = lines
      .filter(
        l =>
          /^[\w.]+\s*>\s*\S+\s*\([^)]+\)\s+at\s+/.test(l) ||
          /^load failed at /.test(l) ||
          JOURNEY_FAILED.test(l) ||
          /^ERROR /.test(l),
      )
      .sort((a, b) => JOURNEY_FAILED.test(b) - JOURNEY_FAILED.test(a));
    if (problemLines.length) {
      const shown = problemLines.slice(0, 4);
      const exBudget = Math.max(24, Math.floor((max - shown.length * 42) / shown.length));
      const summary = shown
        .map(l =>
          JOURNEY_FAILED.test(l) ? compactJourneyLine(l, Math.max(120, exBudget)) : compactUiProblemLine(l, exBudget),
        )
        .join('; ');
      return clip(summary + (problemLines.length > 4 ? ' (+' + (problemLines.length - 4) + ' more)' : ''), max);
    }
    const headline = lines.find(l => l.startsWith('CHALKO UI check FAILED:')) ?? lines[0];
    return headline ? clip(headline.replace(/^CHALKO UI check FAILED:\s*/, ''), max) : null;
  }
  const start = text.indexOf('{'),
    report = start >= 0 ? parsed(text.slice(start)) : null,
    items = [];
  if (report) failedItems(report, items);
  if (items.length) {
    const parts = items.slice(0, 3).map(i => {
      const label = i.id ?? i.criterion ?? 'failed';
      const actual = typeof i.actual === 'string' ? i.actual : i.actual ? JSON.stringify(i.actual) : '';
      return actual ? clip(label, 50) + ': ' + clip(actual, 80) : clip(label, 80);
    });
    return clip(parts.join('; '), max);
  }
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^TAP version \d+$/i.test(l));
  const errLine = lines.find(l => ERROR_LINE.test(l)) ?? lines[0];
  return errLine ? clip(errLine, max) : null;
}
/** A bounded description of why a check failed: its failing sub-checks when the output is a JSON report, otherwise an excerpt that keeps
 * the head, the first error and the tail. */
export function failedCheckDetail(output, max = 1500) {
  const text = String(output ?? '').trim();
  if (!text) return null;
  const start = text.indexOf('{'),
    report = start >= 0 ? parsed(text.slice(start)) : null,
    items = [];
  if (report) failedItems(report, items);
  if (items.length) return clip('Failing parts: ' + JSON.stringify(items), max);
  return excerpt(text, max);
}

export function uiContinuationDetail(output, max = 1600) {
  const lines = String(output ?? '').split(/\r?\n/);
  if (!lines.some(line => line.startsWith('CHALKO UI check FAILED:'))) return null;
  const findings = lines.filter(line => line.startsWith('UI finding: '));
  if (!findings.length) return null;
  const other = lines.filter(line => /^[\w.]+ > \d+ \(|^journey .+ failed |^ERROR /.test(line));
  const rows = [...findings, ...other];
  const detail = [];
  for (const row of rows) {
    const line = clip(row.replace(/^UI finding: /, ''), 270);
    if (detail.join(' | ').length + line.length + 50 > max) break;
    detail.push(line);
  }
  const omitted = rows.length - detail.length;
  return detail.join(' | ') + (omitted ? ' | +' + omitted + ' more in .chalko/ui/ui-check.json' : '');
}
/** Check output text with the tokens that change on every run of the same failure replaced: durations in parentheses ("(1.57ms)",
 * "(2s)"), duration_ms values, ISO timestamps and elapsed-time phrases ("in 1.2s"). Counts and assertion values stay, so "# fail 3" and
 * "# fail 2", or "expected 30, got 20" and "got 25", stay different. Used only for a failing check's identity. */
const UNIT = '(?:ns|µs|us|ms|s|sec|secs|seconds?|m|min|mins|minutes?)';
export function stableCheckText(text) {
  return typeof text !== 'string'
    ? (text ?? null)
    : text
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<timestamp>')
        .replace(new RegExp('\\(\\s*\\d+(?:\\.\\d+)?\\s*' + UNIT + '\\s*\\)', 'g'), '(<time>)')
        .replace(/\bduration_ms(\s*:?\s*)\d+(?:\.\d+)?/g, 'duration_ms$1<time>')
        .replace(new RegExp('\\b(in|after|took)\\s+\\d+(?:\\.\\d+)?\\s*' + UNIT + '\\b', 'gi'), '$1 <time>');
}
/** The ids (or criteria) of the failing parts a JSON check report names, sorted; null for plain-text output. Part of a failing check's
 * stable identity: the parts that fail, not the output text, which can change on every run. */
export function failedCheckParts(output) {
  const text = String(output ?? '').trim(),
    start = text.indexOf('{'),
    report = start >= 0 ? parsed(text.slice(start)) : null,
    items = [];
  if (report) failedItems(report, items);
  return items.length ? [...new Set(items.map(i => i.id ?? i.criterion))].sort() : null;
}
