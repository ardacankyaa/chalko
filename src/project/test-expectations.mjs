// What the tests that existed before a session check, so an edit that removes or loosens it is seen. Test files are not
// validators (an agent must add and update tests to meet the regression rule), but turning an existing `20` into `4` makes a
// wrong product pass. The rule is textual and works across languages: an assertion is a statement that starts with a common
// assertion call, read up to its closing bracket, compared with whitespace and trailing commas outside literals removed, so
// reformatting is not a change. Comments are removed first, so a note added beside an assertion or about test.skip changes
// nothing. Skip markers are counted too, since skipping a test hides every assertion in it, and an assertion inside a
// skipped test does not count as kept.
import { createHash } from 'node:crypto';
import { closingQuote, doubleQuoted, rawPrefix } from './behavior.mjs';
import { readProjectFile } from '../platform/files.mjs';
import { blobAt, deletedSince, git } from '../platform/git.mjs';
import { isTestFile, TEST_FILE } from './test-files.mjs';
import { testRuns } from './test-runs.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_STATEMENT_LINES = 30;

// assert(…), assert.equal(…), assertEquals(…), Assert.AreEqual(…), assert_eq!(…), Python's and Ruby's bare assert, expect(…),
// self.assertX(…), $this->assertX(…), ava's t.is(…), testify's require.X(…), chai's .should.
// An import of an assertion library is not an assertion, and one in a comment is not there: commenting it out removes it. A
// line that starts with * is the inside of a block comment whose opening was cut off. A longer name that starts with assert is an
// assertion only when it is called: assertions.push(…) and assertCount += 1 are not.
const IMPORT = /^\s*(?:import|export|from|use|using)\b/;
const CONTINUATION = /^\s*\*/;
const ASSERTION =
  /(?<![\w$.])(?:assert\s*\.|assert\w*(?:!|\s*\(|\s+[^\s=:,;)}\].+*/%<>&|^?])|expect\s*\(|(?:self|this)\.assert\w*\s*\(|\$this->assert\w*\s*\(|t\.(?:is|not|deepEqual|notDeepEqual|true|false|truthy|falsy|throws|throwsAsync|like|regex)\s*\(|require\.[A-Z]\w*\s*\()|\.should\b/i;
// test.skip, it.todo, describe.only (which skips the others), xit(…), { skip: true } and { todo: true }, node:test's t.skip()
// and t.todo(), pytest and unittest skips, JUnit @Disabled/@Ignore, Go's t.Skip, Rust's #[ignore].
const SKIP =
  /\b(?:it|test|describe|context|suite)\.(?:skip|todo|only)\b|(?<![\w$.])x(?:it|describe|test)\s*\(|(?<![\w$.])(?:t|ctx)\.(?:skip|todo)\s*\(|\b(?:skip|todo)\s*:\s*(?:true|['"`])|@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip|\bpytest\.skip\s*\(|@(?:Ignore|Disabled)\b|\bt\.Skip(?:Now|f)?\s*\(|#\[ignore\]/g;

const digest = statement => createHash('sha256').update(statement).digest('hex').slice(0, 16);

// Where a test is declared, by its title or name: test('title', …) and it('title', …) in JavaScript, def test_… in Python, func
// Test… in Go, the fn after #[test] in Rust, and the method after @Test in Java, Kotlin and C#. A test that checks only that its
// code does not throw has no assertion to compare, so its declaration is what shows it is gone.
const DECLARATIONS = [
  /(?<![\w$.])(?:test|it|specify)(?:\.(?:only|concurrent|serial))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g,
  /^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)/gm,
  /^func[ \t]+(Test\w*)[ \t]*\(/gm,
  /#\[(?:tokio::)?test\][^{;]{0,200}?\bfn[ \t]+(\w+)/g,
  /@Test\b[^{;]{0,200}?\b(?:void|fun|Task|async)[ \t]+(\w+)[ \t]*\(/g,
];

/** The test declarations of a file, each as its title or name, in order and with repeats. */
export function declarationsOf(text, path = '') {
  const code = withoutComments(text, path);
  const found = [];
  for (const pattern of DECLARATIONS)
    for (const match of code.matchAll(pattern)) found.push({ at: match.index, name: match.at(-1) });
  return found.sort((a, b) => a.at - b.at).map(({ name }) => name);
}

/** Bracket depth change of one line, ignoring brackets inside quotes. */
function depthOf(line) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
  }
  return depth;
}

// Which comments a file's language has. # starts one in Python, Ruby and shell, and -- in Lua, SQL and Haskell; there // is not
// a comment (it is floor division in Python and Lua). PHP has both // and #. The C family, and any other file, has // and /* */.
// In every language a line that starts with # or -- is a comment, except a #[ or #![ attribute such as Rust's #[ignore].
const HASH_COMMENTS = /\.(?:py|pyi|rb|sh|bash|zsh|ps1|r|pl|pm|ex|exs|jl|nim|cr|coffee|ya?ml|toml|tcl)$/i;
const DASH_COMMENTS = /\.(?:lua|sql|hs|elm|adb|ads)$/i;

function syntaxOf(path) {
  const hashOnly = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  return { slashes: !hashOnly && !dash, hash: hashOnly || /\.php$/i.test(path), hashOnly, dash };
}

const ATTRIBUTE = /^#!?\[/;
// Languages where 'a' and "a" are the same string.
const SAME_QUOTES = /\.(?:[cm]?[jt]sx?|pyi?)$/i;

// The text without its comments, newlines kept so line numbers stay. Quotes are followed so a comment marker in a string does
// not open one; a single or double quote ends at the line's end, since an apostrophe in an unrecognized comment is not a quote.
// Outside a string a backslash escapes the next character, as in the regular expression /https?:\/\//, which has no comment.
// With strings false, what is inside quotes is blanked too: test.skip written in a test name or a message skips nothing, while
// the quote itself stays, so { skip: 'reason' } is still a skip.
function withoutComments(text, path, { strings = true } = {}) {
  const { slashes, hash, hashOnly, dash } = syntaxOf(path);
  const lineStart = i => /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i));
  const lineComment = i => {
    const ch = text[i];
    if (ch === '/') return slashes && text[i + 1] === '/';
    if (ch === '#') {
      if (hashOnly) return true;
      if (ATTRIBUTE.test(text.slice(i, i + 3))) return false;
      return lineStart(i) || (hash && (i === 0 || /\s/.test(text[i - 1])));
    }
    if (ch === '-') return text[i + 1] === '-' && (dash || lineStart(i));
    return false;
  };
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      const kept = c => (strings || c === '\n' ? c : ' ');
      if (ch === '\\' && i + 1 < text.length) out += kept(ch) + kept(text[++i]);
      else if (ch === quote || (ch === '\n' && quote !== '`')) {
        out += ch;
        quote = null;
      } else out += kept(ch);
    } else if (ch === '\\' && i + 1 < text.length) out += ch + text[++i];
    else if (slashes && ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop - 1;
    } else if (lineComment(i)) {
      const end = text.indexOf('\n', i);
      i = (end < 0 ? text.length : end) - 1;
    } else {
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      out += ch;
    }
  }
  return out;
}

// Whitespace and a trailing comma are dropped only outside literals, so reformatting is not a change while 'Order paid' →
// 'Orderpaid' is. A regular expression literal is told from division by what comes before it, as a parser would. Where single
// and double quotes make the same string (JavaScript, TypeScript, Python), 'a' and "a" are one statement, as a formatter that
// swaps them leaves the test checking what it did.
function normalize(statement, { quotes = false } = {}) {
  let out = '';
  let quote = null;
  let inClass = false;
  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i];
    const literal = quotes && !quote && (ch === '"' || ch === "'") ? quotedLiteral(statement, i, out) : null;
    if (literal) {
      out += literal.text;
      i = literal.end - 1;
    } else if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < statement.length) out += statement[++i];
      else if (quote === '/' && ch === '[') inClass = true;
      else if (quote === '/' && ch === ']') inClass = false;
      else if ((ch === quote && !inClass) || (ch === '\n' && quote !== '`')) quote = null;
    } else if (/\s/.test(ch)) continue;
    else if (')]}'.includes(ch) && out.endsWith(',')) out = out.slice(0, -1) + ch;
    else {
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      else if (ch === '/' && /(?:^|[(,=:[!&|?{};+\-*%<>~^])$/.test(out) && !'/*'.includes(statement[i + 1] ?? ''))
        quote = '/';
      out += ch;
    }
  }
  return quote ? out : out.replace(/;+$/, '');
}

/** The single-line string literal that starts at i, written with double quotes, or null when it is raw, triple or not closed. */
function quotedLiteral(text, i, before) {
  const end = closingQuote(text, i);
  return end < 0 || rawPrefix(before) ? null : { text: doubleQuoted(text.slice(i, end)), end };
}

const indentOf = line => /^[ \t]*/.exec(line)[0].length;
const lineStartOf = (text, i) => text.lastIndexOf('\n', i - 1) + 1;

/** The index of the bracket that closes the one at open, or the text's end. */
function closing(text, open) {
  const want = { '(': ')', '{': '}', '[': ']' }[text[open]];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === text[open]) depth++;
    else if (text[i] === want && --depth === 0) return i;
  }
  return text.length;
}

/** The innermost bracket of this kind still open at index, or -1. */
function enclosing(text, index, open) {
  const close = open === '(' ? ')' : '}';
  for (let i = index - 1, depth = 0; i >= 0; i--) {
    if (text[i] === close) depth++;
    else if (text[i] === open && depth-- === 0) return i;
  }
  return -1;
}

/** The end of the lines after start that are blank or indented deeper than base: a Python block. */
function blockEnd(text, start, base) {
  let end = text.indexOf('\n', start);
  if (end < 0) return text.length;
  while (end < text.length) {
    const next = text.indexOf('\n', end + 1);
    const stop = next < 0 ? text.length : next;
    const line = text.slice(end + 1, stop).replace(/\r$/, '');
    if (line.trim() && indentOf(line) <= base) break;
    end = stop;
  }
  return end;
}

/** The innermost bracket of any kind still open at index, or -1. */
function innermost(text, index) {
  for (let i = index - 1, depth = 0; i >= 0; i--) {
    if (')]}'.includes(text[i])) depth++;
    else if ('([{'.includes(text[i]) && depth-- === 0) return i;
  }
  return -1;
}

// test(…), it(…), describe(…), suite(…), a subtest's t.test(…) and the forms with a modifier, such as test.serial(…).
const TEST_CALL = /(?:^|[^\w$.])(?:(?:t|ctx)\.test|(?:test|it|describe|suite|context)(?:\.\w+)?)\s*$/;

/**
 * The call a { skip: … } or { todo: … } option skips: its opening bracket, when the object is an argument of a test call, as in
 * test('a', { skip: true }, fn). An object anywhere else is data, such as a test case or a request body, and skips nothing.
 */
function optionCall(bare, at) {
  const brace = innermost(bare, at);
  if (brace < 0 || bare[brace] !== '{') return -1;
  const open = innermost(bare, brace);
  return open >= 0 && bare[open] === '(' && TEST_CALL.test(bare.slice(Math.max(0, open - 200), open)) ? open : -1;
}

/** The first argument of the call opening at open, such as a test's title, as offsets: commas inside brackets do not end it. */
function firstArgument(bare, open) {
  let depth = 0;
  for (let i = open + 1; i < bare.length; i++) {
    if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i]) && depth-- === 0) return [open + 1, i];
    else if (bare[i] === ',' && depth === 0) return [open + 1, i];
  }
  return [open + 1, bare.length];
}

/** The line around index, as offsets. */
function lineOf(bare, index) {
  const end = bare.indexOf('\n', index);
  return [lineStartOf(bare, index), end < 0 ? bare.length : end];
}

// The test a marker skips is named by its title, the first argument of its test call, or by the line that defines it, such as
// def test_refunds(): or void refunds() {. A skip inside a test, as in t.skip(), is named by the test it runs in.
function nameOf(bare, at, python) {
  const call = open => {
    for (let i = open; i >= 0; i = innermost(bare, i))
      if (bare[i] === '(' && TEST_CALL.test(bare.slice(Math.max(0, i - 200), i))) return firstArgument(bare, i);
    return null;
  };
  if (python) {
    const indent = indentOf(bare.slice(lineStartOf(bare, at), at));
    const definition = /^([ \t]*)(?:async[ \t]+)?def\b.*$/gm;
    let found = null;
    for (const match of bare.matchAll(definition)) {
      if (match.index > at) break;
      if (match[1].length < indent || match.index + match[0].length >= at) found = match;
    }
    return found ? [found.index, found.index + found[0].length] : lineOf(bare, at);
  }
  const brace = enclosing(bare, at, '{');
  return (brace >= 0 && call(brace)) || (brace >= 0 ? lineOf(bare, brace) : lineOf(bare, at));
}

// Each skip marker and what it hides: [start, end] offsets of the test, suite or function it skips. test.skip(…) and xit(…) skip
// their call; { skip: … } the call it is an option of; a decorator or attribute (@pytest.mark.skip, @Disabled, #[ignore]) the
// definition after it; pytest.skip(…), t.skip() and t.Skip() the rest of the block they run in. .only skips the other tests and
// hides none here.
function skipMarkers(bare, path) {
  const python = syntaxOf(path).hashOnly;
  const markers = [];
  for (const match of bare.matchAll(SKIP)) {
    const at = match.index;
    const marker = match[0];
    let region = null;
    let name = null;
    if (/\.only$/.test(marker)) {
      const open = bare.indexOf('(', at);
      markers.push({ at, region: null, name: open >= 0 ? firstArgument(bare, open) : lineOf(bare, at) });
      continue;
    }
    if (/^(?:\w+\.(?:skip|todo)|x\w+\s*\()$/.test(marker)) {
      const open = bare.indexOf('(', at);
      if (open >= 0) {
        region = [at, closing(bare, open)];
        // t.skip() and ctx.todo() skip the test they run in; test.skip('title', …) and xit('title', …) name the test.
        name = /^(?:t|ctx)\./.test(marker) ? nameOf(bare, at, python) : firstArgument(bare, open);
      }
    } else if (/^(?:skip|todo)/.test(marker)) {
      const open = optionCall(bare, at);
      if (open < 0) continue;
      region = [open, closing(bare, open)];
      name = firstArgument(bare, open);
    } else if (/^(?:@|#)/.test(marker)) {
      if (python) {
        const definition = /^[ \t]*(?:async[ \t]+)?(?:def|class)\b.*$/gm;
        definition.lastIndex = at;
        const found = definition.exec(bare);
        if (found) {
          region = [at, blockEnd(bare, found.index, indentOf(found[0]))];
          name = [found.index, found.index + found[0].length];
        }
      } else {
        const open = bare.indexOf('{', at);
        if (open >= 0) {
          region = [at, closing(bare, open)];
          name = lineOf(bare, open);
        }
      }
    } else if (python) {
      const start = lineStartOf(bare, at);
      region = [start, blockEnd(bare, start, indentOf(bare.slice(start, at)) - 1)];
      name = nameOf(bare, at, python);
    } else {
      const open = enclosing(bare, at, '{');
      region = [at, open >= 0 ? closing(bare, open) : bare.length];
      name = nameOf(bare, at, python);
    }
    markers.push({ at, region, name: name ?? lineOf(bare, at) });
  }
  return markers;
}

// A constant an assertion compares with, such as const EXPECTED = 20 beside assert.equal(total, EXPECTED), is part of what the
// assertion checks: turning it into 4 loosens the assertion as surely as editing the line. Only a name defined once in the file
// with a literal value counts, a number, string, boolean, null or a list or object of those, so a test's setup, such as
// const result = checkout(cart), can change without the assertions that read it counting as changed. JavaScript, TypeScript,
// Go and Rust define one with const, let or var; Python and Ruby at the start of a line.
const DEFINITION = /^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)[ \t]*(?::[^=\n]*)?=(?![=>])/gm;
const MODULE_DEFINITION = /^([A-Za-z_]\w*)[ \t]*(?::[^=\n]*)?=(?!=)/gm;
const NAME = /(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$])/g;

/** The end of the statement that starts at start: its line, and the lines after it while a bracket is open. */
function statementEnd(text, start) {
  let end = text.indexOf('\n', start);
  if (end < 0) return text.length;
  // A value a formatter moved to the next line, as in const EXPECTED =\n  'a long title'.
  while (!text.slice(start, end).trim() && end < text.length) {
    const next = text.indexOf('\n', end + 1);
    end = next < 0 ? text.length : next;
  }
  let depth = depthOf(text.slice(start, end));
  for (let lines = 1; depth > 0 && lines < MAX_STATEMENT_LINES && end < text.length; lines++) {
    const next = text.indexOf('\n', end + 1);
    const stop = next < 0 ? text.length : next;
    depth += depthOf(text.slice(end + 1, stop));
    end = stop;
  }
  return end;
}

/** Whether a value, with its strings blanked, is a literal: what is left without strings, keys, numbers and keywords is punctuation. */
function isLiteral(bare) {
  const rest = bare
    .replace(/;\s*$/, '')
    .replace(/\bas\s+const\b/g, '')
    .replace(/(["'`])[^"'`\n]*\1/g, '')
    .replace(/[A-Za-z_$][\w$]*\s*:/g, ':')
    .replace(/(?<![\w$])(?:true|false|null|undefined|None|True|False|nil)(?![\w$])/g, '')
    .replace(/(?<![\w$])\d[\w.]*/g, '');
  return /[^\s;]/.test(bare) && /^[\s.+\-,:[\]{}()]*$/.test(rest);
}

/** The constants of a file that assertions may compare with: name to normalized value. */
function literalConstants(code, bare, path, quotes) {
  const found = new Map();
  for (const match of bare.matchAll(syntaxOf(path).hashOnly ? MODULE_DEFINITION : DEFINITION)) {
    const start = match.index + match[0].length;
    const end = statementEnd(bare, start);
    const literal = isLiteral(bare.slice(start, end)) && !code.slice(start, end).includes('${');
    found.set(match[1], found.has(match[1]) || !literal ? null : normalize(code.slice(start, end), { quotes }));
  }
  return new Map([...found].filter(([, value]) => value !== null));
}

/** What an assertion reads of the file's constants, added to its statement so a change to one is a change to it. */
function constantsUsed(bare, constants) {
  if (!constants.size) return '';
  const names = [...new Set(bare.match(NAME) ?? [])].filter(name => constants.has(name)).sort();
  return names.map(name => '\0' + name + '=' + constants.get(name)).join('');
}

/**
 * The assertion statements of a test file, normalized, in order and with repeats, and its number of skip markers. hidden holds
 * the assertions inside a skipped test, which run no more than a removed one; assertions holds the rest. skipped holds, for each
 * skip marker, the test it skips, normalized: the same skipped test in another file is the same text. names holds, for each
 * marker, that test's title or defining line, normalized, which stays the same when the test's body changes. An assertion that
 * reads a constant of the file holds its value too (literalConstants).
 * @param {string} text
 * @param {string} [path] the file's path, whose extension says which comments its language has
 * @returns {{ assertions: string[], hidden: string[], skips: number, skipped: string[], names: string[] }}
 */
export function expectationsOf(text, path = '') {
  const code = withoutComments(text, path);
  // The same text with strings blanked, at the same offsets: a marker or a bracket in a string is not one.
  const bare = withoutComments(text, path, { strings: false });
  const markers = skipMarkers(bare, path);
  const regions = markers.map(marker => marker.region).filter(Boolean);
  const quotes = SAME_QUOTES.test(path);
  const skipped = markers.map(({ at, region }) => {
    const [start, end] = region ?? [at, code.indexOf('\n', at) < 0 ? code.length : code.indexOf('\n', at)];
    return normalize(code.slice(Math.min(start, at), end + 1), { quotes });
  });
  const names = markers.map(({ name: [start, end] }) => normalize(code.slice(start, end), { quotes }));
  const constants = literalConstants(code, bare, path, quotes);
  const lines = code.split('\n');
  const starts = [];
  for (let i = 0, offset = 0; i < lines.length; offset += lines[i].length + 1, i++) starts.push(offset);
  const assertions = [];
  const hidden = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const match = ASSERTION.exec(line);
    if (!match || IMPORT.test(line) || CONTINUATION.test(line.slice(0, match.index))) continue;
    const at = starts[i] + match.index;
    const parts = [line.slice(match.index)];
    let depth = depthOf(parts[0]);
    while (depth > 0 && parts.length < MAX_STATEMENT_LINES && i + 1 < lines.length) {
      parts.push(lines[++i].replace(/\r$/, ''));
      depth += depthOf(parts.at(-1));
    }
    const end = starts[i] + lines[i].length;
    (regions.some(([start, end]) => at >= start && at <= end) ? hidden : assertions).push(
      normalize(parts.join('\n'), { quotes }) + constantsUsed(bare.slice(at, end), constants),
    );
  }
  return { assertions, hidden, skips: markers.length, skipped, names };
}

// Records written before literals were kept intact, before skipped assertions were told apart, before quotes were made one, or
// before an assertion held the constants it reads, normalize differently: comparing with one would report unchanged assertions.
// A record of another format is not used, and Git gives the earlier version instead.
const RECORD_FORMAT = 6;

/**
 * What is kept of a test file between evaluations: digests, so the record stays small. test says whether the text is a test;
 * runByCheck that a check names the file, which makes a script without test code the check itself.
 */
const recorded = (text, path, runByCheck = new Set()) => {
  const { assertions, hidden, skips, skipped, names } = expectationsOf(text, path);
  return {
    assertions: assertions.map(digest),
    hidden: hidden.map(digest),
    skips,
    skipped: skipped.map(digest),
    names: names.map(digest),
    declared: declarationsOf(text, path).map(digest),
    test: isTestFile(path, text, { runByCheck: runByCheck.has(path) }),
  };
};

/**
 * The expectations of every test file in the inventory, as the baseline a later evaluation compares with. Files past the size
 * limits are left out and listed by count; a later evaluation reads those from Git instead.
 * @param {string} root
 * @param {{ files?: string[] }} manifest
 * @returns {Promise<{ format: number, files: Record<string, { assertions: string[], hidden: string[], skips: number,
 *   skipped: string[], names: string[] }>, unrecorded: number }>}
 */
export async function recordTestExpectations(root, manifest, { runByCheck = new Set() } = {}) {
  const files = {};
  let unrecorded = 0;
  let budget = MAX_TOTAL_BYTES;
  for (const path of (manifest.files ?? []).filter(path => TEST_FILE.test(path))) {
    const read = budget > 0 ? await readProjectFile(root, path, { maxBytes: Math.min(MAX_FILE_BYTES, budget) }) : null;
    if (!read?.bytes) {
      unrecorded++;
      continue;
    }
    budget -= read.bytes.length;
    const entry = recorded(read.bytes.toString('utf8'), path, runByCheck);
    if (entry.test) files[path] = entry;
  }
  return { format: RECORD_FORMAT, files, unrecorded };
}

/**
 * Whether the required checks run a test file, from the test selection testRuns reads in their commands. When a check may run
 * tests in a way Chalko cannot read, such as a wrapper script or make, any file may run, so every file counts as run: only a
 * selection read in full, such as node --test cart.test.mjs, shows that a file is left out. A check that runs no tests, such
 * as node --check or a build script, does not make the selection unknown.
 * @returns {Promise<(path: string) => boolean>}
 */
async function selection(root, entries, paths) {
  if (!entries) return () => true;
  const runs = await testRuns(root, { entries, tests: paths }).catch(() => null);
  if (!runs || runs.unknownTests || !runs.checks.length) return () => true;
  return path => runs.run.has(path);
}

/**
 * Test files that existed before the session and now check less: an assertion removed or changed, a test newly skipped, or the
 * file deleted with its assertions not moved to another test file; and test files new in the session that skip a test.
 * @param {string} root
 * @param {{ baseline: Record<string, any> | null, hashes: Record<string, string>, changed: string[] | null,
 *   runByCheck?: Set<string>, entries?: any[] | null }} state hashes are the current file hashes, changed the paths changed in the
 *   session (null when unknown), runByCheck the files checks name (test-files.mjs), entries the configured checks
 *   (protection.mjs checkEntries), whose test selection decides whether a test file runs
 * @param {(cwd: string, args: string[]) => Promise<string>} [run] runs Git
 * @returns {Promise<{ weakened: { file: string, removed: number, skipped: number, deleted: boolean, tests?: number }[],
 *   unread: string[] }>} unread names files whose earlier version could not be read; tests counts the tests of a deleted file
 *   with no assertion Chalko reads that are in no other test file
 */
export async function weakenedTests(
  root,
  { baseline, hashes, changed, runByCheck = new Set(), entries = null },
  run = git,
) {
  const head = baseline?.head ?? null;
  const record = baseline?.tests?.format === RECORD_FORMAT ? (baseline.tests.files ?? null) : null;
  let candidates = [];
  if (baseline?.files)
    candidates = Object.keys(baseline.files).filter(
      path => TEST_FILE.test(path) && baseline.files[path] !== hashes[path],
    );
  else if (head && changed) {
    const deleted = await deletedSince(root, head, run).catch(() => []);
    candidates = [...new Set([...changed, ...deleted])].filter(path => TEST_FILE.test(path));
  }
  // A test file new in the session is read even when no earlier one changed: a skip in it hides a test all the same.
  const touched = new Set([...candidates, ...(changed ?? []).filter(path => TEST_FILE.test(path))]);
  if (!touched.size) return { weakened: [], unread: [] };

  const unread = [];
  const before = new Map();
  for (const path of candidates) {
    if (record?.[path]) before.set(path, record[path]);
    else if (head) {
      // Not in the record (or no record): the version at the session's commit, if the file was there.
      const text = await run(root, ['show', blobAt(head, path)]).catch(() => null);
      if (text !== null) before.set(path, recorded(text, path, runByCheck));
      else if (record && baseline?.tests?.unrecorded) unread.push(path);
    } else unread.push(path);
  }

  // An assertion moved to another changed or new test file is kept.
  const now = new Map();
  for (const path of touched) {
    if (!Object.hasOwn(hashes, path)) continue;
    const read = await readProjectFile(root, path, { maxBytes: MAX_FILE_BYTES });
    if (read.bytes) now.set(path, recorded(read.bytes.toString('utf8'), path, runByCheck));
    else if (before.has(path)) unread.push(path);
  }
  // A file whose name a test can have but that is not one, before or now, such as a test-helpers.mjs module, checks nothing. A
  // record entry is a test, since only tests are recorded.
  const isTest = path => (before.has(path) && before.get(path).test !== false) || now.get(path)?.test === true;
  for (const path of touched)
    if ((before.has(path) || now.has(path)) && !isTest(path)) {
      before.delete(path);
      now.delete(path);
    }

  // Assertions are counted, not just told apart: when two tests both assert the same thing, loosening or deleting one of them
  // leaves a copy behind, and that copy must not stand in for both. Each file's earlier assertions are matched against its own
  // copies first; what is left over, and every assertion of a test file not compared here, can stand in for one moved there.
  // An assertion that ran before needs a copy that still runs: one moved into a skipped test, here or in another file, is not
  // kept. The exception is a test skipped in its own file, which is reported as newly skipped rather than as removed.
  const compared = [...before].filter(([file]) => !unread.includes(file)).sort(([a], [b]) => a.localeCompare(b));
  const runs = await selection(root, entries, [...new Set([...before.keys(), ...now.keys()])]);
  const fresh = [...now.keys()].filter(path => !before.has(path) && !unread.includes(path)).sort();
  const exists = file => Object.hasOwn(hashes, file);

  // Copies that stand in for an assertion moved out of a test the checks run, kept apart from copies in a test file they do not:
  // an assertion moved there no longer runs. A test file that did not run before can be kept by either.
  const spare = new Map();
  const spareHidden = new Map();
  const unrun = new Map();
  const unrunHidden = new Map();
  const add = (map, statement, n = 1) => map.set(statement, (map.get(statement) ?? 0) + n);
  const take = (map, statement) => {
    const n = map.get(statement) ?? 0;
    if (n) map.set(statement, n - 1);
    return n > 0;
  };
  const counts = list => {
    const map = new Map();
    for (const statement of list ?? []) add(map, statement);
    return map;
  };

  // A skip is the same as before when the test it skips is there, word for word, or, in the same file, has the same title or
  // defining line, so a skipped test reformatted or edited keeps its skip. A skipped test that left one test file and is in
  // another word for word moved with its skip: a file renamed, or a skipped test moved between files. Nothing else stands in
  // for a skip: a test unskipped and another skipped, in the same file or another, are two changes and the new skip is
  // reported, however the total number of skips came out. A skipped test whose text changed as it moved is a new skip.
  const skipsOf = (entry, present = true) =>
    present ? (entry?.skipped ?? []).map((text, i) => ({ text, name: entry.names?.[i] ?? null })) : [];
  /** The skips of before and now that match none of the other, first by text, then by name. */
  const unmatched = (earlier, current) => {
    const gone = [...earlier];
    const pass = (list, key) =>
      list.filter(item => {
        const i = item[key] === null ? -1 : gone.findIndex(old => old[key] === item[key]);
        if (i >= 0) gone.splice(i, 1);
        return i < 0;
      });
    const added = pass(pass(current, 'text'), 'name');
    return { gone, added };
  };
  const left = new Map();
  const added = new Map();
  for (const [file, earlier] of compared) {
    const result = unmatched(skipsOf(earlier), skipsOf(now.get(file), exists(file)));
    for (const { text } of result.gone) add(left, text);
    added.set(file, result.added);
  }
  for (const file of fresh) added.set(file, skipsOf(now.get(file), exists(file)));
  const newly = new Map();
  for (const file of [...added.keys()].sort())
    newly.set(file, added.get(file).filter(({ text }) => !take(left, text)).length);

  const sparesOf = path => (runs(path) ? [spare, spareHidden] : [unrun, unrunHidden]);
  for (const [path, entry] of now)
    if (!before.has(path) || unread.includes(path)) {
      const [shown, hiddenAway] = sparesOf(path);
      for (const statement of entry.assertions) add(shown, statement);
      for (const statement of entry.hidden ?? []) add(hiddenAway, statement);
    }
  const missing = new Map();
  for (const [file, earlier] of compared) {
    const own = counts(now.get(file)?.assertions);
    const ownHidden = counts(now.get(file)?.hidden);
    const newlySkipped = (newly.get(file) ?? 0) > 0;
    const left = [];
    for (const statement of earlier.assertions)
      if (!take(own, statement) && !(newlySkipped && take(ownHidden, statement))) left.push({ statement, ran: true });
    // An assertion that was already skipped before is kept by any copy.
    for (const statement of earlier.hidden ?? [])
      if (!take(ownHidden, statement) && !take(own, statement)) left.push({ statement, ran: false });
    missing.set(file, left);
    const [shown, hiddenAway] = sparesOf(file);
    for (const [statement, n] of own) if (n) add(shown, statement, n);
    for (const [statement, n] of ownHidden) if (n) add(hiddenAway, statement, n);
  }

  // A test file deleted with no assertion Chalko reads, such as smoke tests that pass when the code does not throw, still ran
  // tests. Its tests are kept only when a test of the same title or name is in a test file that is new or changed in the session,
  // where a renamed file or a moved test goes; one declared there before does not count, so a test is not kept twice. As for an
  // assertion, a test that ran before needs a copy in a file the checks run: moved out of their selection, it no longer runs.
  const declaredSpare = new Map();
  const declaredUnrun = new Map();
  for (const [path, entry] of now) {
    const earlier = counts(before.get(path)?.declared);
    for (const name of entry.declared ?? [])
      if (!take(earlier, name)) add(runs(path) ? declaredSpare : declaredUnrun, name);
  }
  const lostTests = (file, earlier) =>
    !exists(file) && !earlier.assertions.length && !earlier.hidden?.length
      ? (earlier.declared ?? []).filter(
          name => !take(declaredSpare, name) && !(!runs(file) && take(declaredUnrun, name)),
        ).length
      : 0;

  const weakened = [];
  for (const [file, earlier] of compared) {
    const deleted = !Object.hasOwn(hashes, file);
    const tests = lostTests(file, earlier);
    if (tests) {
      weakened.push({ file, removed: 0, skipped: 0, deleted, tests });
      continue;
    }
    const away = !runs(file);
    const removed = missing
      .get(file)
      .filter(
        ({ statement, ran }) =>
          !(take(spare, statement) || (away && take(unrun, statement))) &&
          (ran || !(take(spareHidden, statement) || (away && take(unrunHidden, statement)))),
      ).length;
    const skipped = deleted ? 0 : (newly.get(file) ?? 0);
    if (removed || skipped) weakened.push({ file, removed, skipped, deleted });
  }
  // A test file new in this session has no earlier version to compare, but a skip in it hides a test all the same, such as one
  // moved there from a file that existed.
  for (const file of fresh) {
    const skipped = newly.get(file) ?? 0;
    if (skipped) weakened.push({ file, removed: 0, skipped, deleted: false });
  }
  return { weakened: weakened.sort((a, b) => a.file.localeCompare(b.file)), unread: [...new Set(unread)].sort() };
}
