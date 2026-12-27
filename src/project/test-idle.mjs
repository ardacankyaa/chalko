// The parts of a test that are there but check nothing: code after an unconditional return, code under a condition that is
// always false, code whose failure a catch drops, a file that ends the runner before its tests can fail, and a test that was made
// a function no runner takes for one. An assertion there reads as it did before and can no longer fail, so it
// counts as one that does not run. Only forms that hold whatever the test's data is are read: a return or a skip under a real
// condition may be right on another machine, and stays unseen.
import { assertionEnd, blockEnd, closing, indentOf, innermost, lineStartOf, syntaxOf } from './test-text.mjs';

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
const SCRIPT = /\.[cm]?[jt]sx?$/i;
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

// Node.js ends there and says that all went well, whatever a test before it did.
const EXIT = /(?<![\w$.])process\s*\.\s*exit\s*\(\s*(?:0\s*)?\)/g;
const PY_EXIT = /^os\._exit\([ \t]*0[ \t]*\)/m;

/** Whether a statement starts at index: after another, or on a line of its own where the one before does not go on. */
function startsStatement(bare, index) {
  let end = index;
  while (end > 0 && /\s/.test(bare[end - 1])) end--;
  if (!end || ';}'.includes(bare[end - 1])) return true;
  return /[\w$)\]'"`]/.test(bare[end - 1]) && bare.slice(end, index).includes('\n');
}

/**
 * What does not count when a script ends itself outside any block and condition: what comes after, and its tests before.
 * @param {string} bare
 * @param {[number, number][]} bodies
 * @returns {[number, number][]}
 */
function afterExit(bare, bodies) {
  for (const { index } of bare.matchAll(EXIT))
    if (startsStatement(bare, index) && innermost(bare, index) < 0 && !conditional(bare, index))
      return [[index, bare.length], ...bodies.filter(([start]) => start < index)];
  return [];
}

function braceRegions(bare, path, bodies) {
  const regions = SCRIPT.test(path) ? afterExit(bare, bodies) : [];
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
  /** @type {[number, number][]} */
  // pytest loads the whole file before it runs a test of it.
  const regions = PY_EXIT.test(bare) ? [[0, bare.length]] : [];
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

// Functions pytest and unittest call by their name, or look for in a class.
const PY_CALLED = /^(?:test|pytest_|set_?up|tear_?down|async(?:SetUp|TearDown)|runTest$|__)/i;
const PY_FUNCTION_OR_CLASS =
  /^([ \t]*)(?:(?:async[ \t]+)?def[ \t]+(\w+)|class[ \t]+(\w+)[ \t]*(?:\(([^()]*)\))?[ \t]*:)/gm;
// Decorators that leave a function one to be called by its name. Another, such as a fixture's, may hand it to something.
const PY_PLAIN_DECORATOR = /^[ \t]*@[ \t]*(?:pytest\.mark\.|(?:unittest\.)?(?:mock\.)?patch\b)/;
const PY_PLAIN_BASES = /^\s*(?:object\s*)?$/;
const JS_FUNCTION =
  /^(?:(?:async[ \t]+)?function\b[ \t]*\*?[ \t]*([\w$]+)|(?:const|let|var)[ \t]+([\w$]+)[ \t]*(?::[^=\n]*)?=[ \t]*(?:async\b[ \t]*)?(?:function\b|[\w$]+[ \t]*=>|(?=\()))/gm;

/** Tells of an offset whether a bracket is open there, from one reading of the text. */
function bracketsOf(bare) {
  /** @type {Int32Array | null} */
  let depths = null;
  return index => {
    if (!depths) {
      depths = new Int32Array(bare.length + 1);
      for (let i = 0, depth = 0; i < bare.length; i++) {
        if ('([{'.includes(bare[i])) depth++;
        else if (')]}'.includes(bare[i])) depth = Math.max(0, depth - 1);
        depths[i + 1] = depth;
      }
    }
    return depths[index] > 0;
  };
}

/** Whether the lines above a Python definition have a decorator that may call it or register it. */
function handedOn(bare, index, inBracket) {
  for (let end = index; end > 0;) {
    const start = lineStartOf(bare, end - 1);
    const line = bare.slice(start, end);
    if (/^[ \t]*@/.test(line)) {
      if (!PY_PLAIN_DECORATOR.test(line)) return true;
    } else if (!/^[ \t]*[)\]}]/.test(line) && !inBracket(start)) return false;
    end = start;
  }
  return false;
}

/**
 * The functions of a Python or JavaScript test file that no runner takes for a test and that nothing in the file names, as
 * offsets: a test that is now one of them no longer runs, though its assertions are there. One in another function is left out,
 * and so is a method of a class with a base, which may call it.
 * @param {string} code the text without comments
 * @param {string} bare the same with its strings blanked
 * @param {string} path
 * @returns {[number, number, string][]} each with the function's name
 */
export function uncalledRegions(code, bare, path) {
  const python = syntaxOf(path).hashOnly;
  if (python ? !/\.py$/i.test(path) : !SCRIPT.test(path)) return [];
  /** @type {Map<string, number> | null} */
  let uses = null;
  // A name in a string counts: a function can be looked up by it.
  const named = name => {
    if (!uses) {
      uses = new Map();
      for (const word of code.match(/[\p{L}\p{N}_$]+/gu) ?? []) uses.set(word, (uses.get(word) ?? 0) + 1);
    }
    return (uses.get(name) ?? 0) > 1;
  };
  const inBracket = bracketsOf(bare);
  /** @type {[number, number, string][]} */
  const regions = [];
  if (!python) {
    for (const match of bare.matchAll(JS_FUNCTION)) {
      const [, declared, given] = match;
      const at = match.index + match[0].length;
      if (named(declared ?? given) || inBracket(match.index)) continue;
      const parameters = given && bare[at] === '(' ? closing(bare, at) + 1 : at;
      if (parameters > at && !/^\s*(?::[^={]*)?=>/.test(bare.slice(parameters, parameters + 200))) continue;
      const open = declared ? bare.indexOf('{', closing(bare, bare.indexOf('(', at))) : -1;
      regions.push([match.index, open >= 0 ? closing(bare, open) : assertionEnd(bare, at), declared ?? given]);
    }
    return regions;
  }
  /** @type {{ indent: number, open: boolean }[]} the definitions around, and whether what is in each is looked at */
  const around = [];
  for (const { index, 1: space, 2: name, 3: type, 4: bases } of bare.matchAll(PY_FUNCTION_OR_CLASS)) {
    const indent = indentOf(space + 'x');
    while (around.length && around[around.length - 1].indent >= indent) around.pop();
    const inside = around.at(-1);
    const plain = type !== undefined && PY_PLAIN_BASES.test(bases ?? '');
    const looked = !inside || inside.open;
    const own = name ? !PY_CALLED.test(name) : plain && !/^Test/.test(type);
    const uncalled = looked && own && !named(name ?? type) && !handedOn(bare, index, inBracket);
    if (uncalled) regions.push([index, blockEnd(bare, index, indent), name ?? type]);
    around.push({ indent, open: looked && !uncalled && type !== undefined && (plain || /TestCase\s*$/.test(bases)) });
  }
  return regions;
}

/** Regions in order, those that overlap made one. */
function joined(regions) {
  /** @type {[number, number][]} */
  const out = [];
  for (const [start, end] of [...regions].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** Finds the region an offset is in, both ends included, or null. */
export function regionsAt(regions) {
  const all = joined(regions);
  return at => {
    let [low, high] = [0, all.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (all[middle][0] <= at) low = middle + 1;
      else high = middle;
    }
    return low && all[low - 1][1] >= at ? all[low - 1] : null;
  };
}

/** The text with these regions blanked, line breaks kept. */
export function without(text, regions) {
  let out = '';
  let from = 0;
  for (const [start, end] of joined(regions)) {
    out += text.slice(from, start) + text.slice(start, end).replace(/[^\n]/g, ' ');
    from = end;
  }
  return out + text.slice(from);
}
