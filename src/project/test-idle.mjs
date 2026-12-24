// The parts of a test that are there but check nothing: code after an unconditional return, code under a condition that is
// always false, and code whose failure a catch drops. An assertion there reads as it did before and can no longer fail, so it
// counts as one that does not run. Only forms that hold whatever the test's data is are read: a return or a skip under a real
// condition may be right on another machine, and stays unseen.
import { assertionEnd, blockEnd, closing, indentOf, innermost, syntaxOf } from './test-text.mjs';

const FALSE = String.raw`(?:false|0|!1|!true)`;
const FALSE_BLOCK = new RegExp(
  String.raw`(?<![\w$.])(?:if|while)\s*\(\s*${FALSE}\s*\)|(?<![\w$.])if\s+false(?=\s*\{)`,
  'g',
);
const FALSE_AND = /(?<![\w$.)\]]\s*)false\s*&&/g;
const TRY = /(?<![\w$.])try\s*\{/g;
const CATCH = /^\s*catch\s*(?:\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*)?\{/;
// What a catch has to name to get a failed assertion. In JavaScript, Dart and wherever it names nothing, it gets every one.
const CATCHES = [
  [/\.(?:[cm]?[jt]sx?|vue|svelte|dart)$/i, /(?:)/],
  [/\.(?:java|kts?|scala|groovy)$/i, /\b(?:Throwable|Error|AssertionError|AssertionFailedError)\b/],
  [/\.cs$/i, /^\s*$|(?<!\w)(?:Exception|\w*Assert\w*Exception|XunitException)\b/],
  [/\.php$/i, /\b(?:Throwable|Exception|AssertionFailedError|ExpectationFailedException)\b/],
  [/(?:)/, /^\s*(?:\.\.\.)?\s*$/],
];
const RETURN = /(?<![\w$.])return(?![\w$])/g;
const FUNCTION = /(?<![\w$.])(?:async\s+)?function\b/y;

const PY_FALSE = /^([ \t]*)(?:if|while)[ \t]+(?:False|0|not[ \t]+True)[ \t]*:/gm;
const PY_TRY = /^([ \t]*)try[ \t]*:/gm;
const PY_EXCEPT = /^[ \t]*except\b([^\n]*):([^\n]*)/;
const PY_SUPPRESS = /^([ \t]*)with[ \t]+(?:contextlib\.)?suppress\(([^\n]*|[^()]{0,500})\)[ \t]*:/gm;
// What an except clause has to name to drop a failed assertion.
const DROPS_ASSERTION = /^\s*(?:as\b|$)|\b(?:AssertionError|Exception|BaseException)\b/;

// A catch that does none of these with the failure, but at most prints it, drops it.
const PRINTS = /(?<![\w$.])(?:console\.\w+|print|logger?\.\w+|logging\.\w+)\s*\(/g;
const WORD = /(?<![\w$])[A-Za-z_$][\w$]*/g;
const NOTHING = new Set(['pass', 'return', 'void', 'undefined', 'null', 'None', 'true', 'false', 'True', 'False']);

function dropsFailure(bare, start, end) {
  let code = bare.slice(start, end);
  for (let match; (match = new RegExp(PRINTS.source).exec(code));) {
    const open = match.index + match[0].length - 1;
    code = code.slice(0, match.index) + code.slice(closing(code, open) + 1);
  }
  return !(code.match(WORD) ?? []).some(word => !NOTHING.has(word));
}

/** Whether the statement at index runs only under what comes before it, as in if (slow) return and else return. */
function conditional(bare, index) {
  const before = bare.slice(0, index).trimEnd();
  if (/(?<![\w$.])(?:else|do)$/.test(before)) return true;
  if (!before.endsWith(')')) return false;
  const open = innermost(bare, before.length - 1);
  return /(?<![\w$.])(?:if|while|for|for\s+await|with)\s*$/.test(bare.slice(Math.max(0, open - 40), open));
}

/** After a return in the test's own block, everything but the functions declared there, which run where they are called. */
function afterReturn(bare, start, end) {
  const regions = [];
  let from = -1;
  for (let i = start, depth = 0; i < end; i++) {
    const ch = bare[i];
    if (depth === 0) {
      FUNCTION.lastIndex = i;
      const open = FUNCTION.test(bare) ? bare.indexOf('{', i) : -1;
      if (open >= 0 && open < end) {
        if (from >= 0) regions.push([from, i - 1]);
        i = closing(bare, open);
        if (from >= 0) from = i + 1;
        continue;
      }
      if (from < 0 && ch === 'r') {
        RETURN.lastIndex = i;
        const match = RETURN.exec(bare);
        if (match?.index === i && !conditional(bare, i)) {
          i = from = assertionEnd(bare, i);
          // The end is at the bracket that closes the test when nothing follows the return.
          i--;
          continue;
        }
      }
    }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
  }
  if (from >= 0 && from < end) regions.push([from, end]);
  return regions;
}

/** The test's block inside [start, end]: past the brace that opens it, as an arrow function's body starts with one. */
function blockIn(bare, [start, end]) {
  const lead = /^\s*\{/.exec(bare.slice(start, end));
  if (!lead) return [start, end];
  const open = start + lead[0].length - 1;
  return [open + 1, closing(bare, open)];
}

/** The end of the statement at or after at, which may start on the next line. */
const statementFrom = (bare, at) => assertionEnd(bare, at + /^\s*/.exec(bare.slice(at))[0].length);

function braceRegions(bare, path, bodies) {
  const regions = [];
  const [, catches] = CATCHES.find(([files]) => files.test(path));
  for (const match of bare.matchAll(FALSE_BLOCK)) {
    const at = match.index + match[0].length;
    const lead = /^\s*\{/.exec(bare.slice(at));
    regions.push([match.index, lead ? closing(bare, at + lead[0].length - 1) : statementFrom(bare, at)]);
  }
  for (const match of bare.matchAll(FALSE_AND))
    regions.push([match.index, statementFrom(bare, match.index + match[0].length)]);
  for (const match of bare.matchAll(TRY)) {
    const open = match.index + match[0].length - 1;
    const close = closing(bare, open);
    // The first clause that catches the failure handles it.
    for (let from = close + 1; ;) {
      const handler = CATCH.exec(bare.slice(from));
      if (!handler) break;
      const block = from + handler[0].length - 1;
      const end = closing(bare, block);
      if (catches.test(handler[1] ?? '')) {
        if (dropsFailure(bare, block + 1, end)) regions.push([match.index, end]);
        break;
      }
      from = end + 1;
    }
  }
  for (const body of bodies) regions.push(...afterReturn(bare, ...blockIn(bare, body)));
  return regions;
}

function indentedRegions(bare, bodies) {
  const regions = [];
  const lineAfter = at => {
    const end = bare.indexOf('\n', at);
    return end < 0 ? bare.length : end + 1;
  };
  for (const match of bare.matchAll(PY_FALSE))
    regions.push([match.index, blockEnd(bare, match.index, match[1].length)]);
  for (const match of bare.matchAll(PY_SUPPRESS))
    if (DROPS_ASSERTION.test(match[2] || '?'))
      regions.push([match.index, blockEnd(bare, match.index, match[1].length)]);
  for (const match of bare.matchAll(PY_TRY)) {
    const end = blockEnd(bare, match.index, match[1].length);
    for (let at = end + 1; at < bare.length;) {
      const line = bare.slice(at, lineAfter(at)).replace(/\r?\n$/, '');
      const clause = indentOf(line) === match[1].length ? PY_EXCEPT.exec(line) : null;
      if (!clause) break;
      const stop = blockEnd(bare, at, match[1].length);
      // The first clause that names the failure handles it; a later one does not see it.
      if (DROPS_ASSERTION.test(clause[1])) {
        if (dropsFailure(bare, at + line.length - clause[2].length, stop)) regions.push([match.index, stop]);
        break;
      }
      at = stop + 1;
    }
  }
  for (const [start, end] of bodies) {
    let base = -1;
    for (let at = lineAfter(start); at < end; at = lineAfter(at)) {
      const line = bare.slice(at, lineAfter(at)).trimEnd();
      if (!line) continue;
      if (base < 0) base = indentOf(line);
      if (indentOf(line) !== base || !/^\s*return\b/.test(line)) continue;
      const after = assertionEnd(bare, at + base);
      if (after < end) regions.push([after, end]);
      break;
    }
  }
  return regions;
}

/**
 * The regions of a test file whose code cannot fail a test, as offsets in the text.
 * @param {string} bare the text without comments and with its strings blanked
 * @param {string} path
 * @param {[number, number][]} bodies where the code of each declared test is
 * @returns {[number, number][]}
 */
export function idleRegions(bare, path, bodies) {
  return syntaxOf(path).hashOnly ? indentedRegions(bare, bodies) : braceRegions(bare, path, bodies);
}

/** The text with these regions blanked, line breaks kept. */
export function without(text, regions) {
  let out = text;
  for (const [start, end] of regions)
    out = out.slice(0, start) + out.slice(start, end).replace(/[^\n]/g, ' ') + out.slice(end);
  return out;
}
