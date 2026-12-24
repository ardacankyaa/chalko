// Reading a test file's text without a parser: its comments and layout taken out, and the end of a bracket, a block or a statement
// found. Offsets are kept, so what is found in the text with its strings blanked can be read from the text itself.
import { closingQuote, doubleQuoted, rawPrefix } from './behavior.mjs';

// A statement held open by a bracket is read for this many lines at most.
const MAX_STATEMENT_LINES = 30;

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
// In every language a line that starts with # or -- is a comment, except a #[ or #![ attribute such as Rust's #[ignore], and in
// JavaScript and TypeScript, where #total = 1 is a private field: only #! on the first line is one there.
const HASH_COMMENTS = /\.(?:py|pyi|rb|sh|bash|zsh|ps1|r|pl|pm|ex|exs|jl|nim|cr|coffee|ya?ml|toml|tcl)$/i;
const DASH_COMMENTS = /\.(?:lua|sql|hs|elm|adb|ads)$/i;

const SCRIPT = /\.[cm]?[jt]sx?$/i;
const PYTHON = /\.pyi?$/i;

export function syntaxOf(path) {
  const hashOnly = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  return { slashes: !hashOnly && !dash, hash: hashOnly || /\.php$/i.test(path), hashOnly, dash };
}

const ATTRIBUTE = /^#!?\[/;
// Languages where 'a' and "a" are the same string.
export const SAME_QUOTES = /\.(?:[cm]?[jt]sx?|pyi?)$/i;

// The words after which a / starts a regular expression, not a division.
export const BEFORE_REGEX = new Set([
  'return',
  'typeof',
  'case',
  'in',
  'of',
  'void',
  'yield',
  'await',
  'throw',
  'new',
  'delete',
  'do',
  'else',
]);

/** The index after the regular expression literal that starts at i, or -1 when the / is division or the literal is not closed. */
export function regexEnd(code, i) {
  for (let j = i + 1, inClass = false; j < code.length && code[j] !== '\n'; j++) {
    if (code[j] === '\\') j++;
    else if (code[j] === '[') inClass = true;
    else if (code[j] === ']') inClass = false;
    else if (code[j] === '/' && !inClass) return j + 1 + (/^[a-z]*/.exec(code.slice(j + 1))?.[0].length ?? 0);
  }
  return -1;
}

/** Whether a / after the code that ends at last starts a regular expression, in JavaScript: < before it is a closing tag of JSX. */
function regexMayFollow(text, last) {
  if (last < 0) return true;
  if (text[last] === '>') return text[last - 1] === '=';
  if (!/[\p{L}\p{N}_$]/u.test(text[last])) return !')]}<"\'`'.includes(text[last]);
  let start = last;
  while (start > 0 && /[\p{L}\p{N}_$]/u.test(text[start - 1])) start--;
  return text[start - 1] !== '.' && BEFORE_REGEX.has(text.slice(start, last + 1));
}

// The text without its comments, newlines kept so line numbers stay. Quotes are followed so a comment marker in a string does
// not open one; a single or double quote ends at the line's end, since an apostrophe in an unrecognized comment is not a quote.
// Outside a string a backslash escapes the next character, as in the regular expression /https?:\/\//, which has no comment.
// A regular expression of JavaScript is read as one, so that a quote or a bracket in it opens nothing.
// With strings false, what is inside quotes and in a regular expression is blanked too: test.skip written in a test name or a message skips nothing, while
// the quote itself stays, so { skip: 'reason' } is still a skip. A line break in a blanked triple-quoted Python string is not one
// of the code, where it would end a statement or a block, so it is written as a vertical tab.
export function withoutComments(text, path, { strings = true } = {}) {
  const { slashes, hash, hashOnly, dash } = syntaxOf(path);
  const script = SCRIPT.test(path);
  const python = PYTHON.test(path);
  const regexAt = i =>
    script && !'/*'.includes(text[i + 1] ?? '') && regexMayFollow(text, last) ? regexEnd(text, i) : -1;
  const lineStart = i => /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i));
  const lineComment = i => {
    const ch = text[i];
    if (ch === '/') return slashes && text[i + 1] === '/';
    if (ch === '#') {
      if (hashOnly) return true;
      if (script) return i === 0 && text[1] === '!';
      if (ATTRIBUTE.test(text.slice(i, i + 3))) return false;
      return lineStart(i) || (hash && (i === 0 || /\s/.test(text[i - 1])));
    }
    if (ch === '-') return text[i + 1] === '-' && (dash || lineStart(i));
    return false;
  };
  let out = '';
  let quote = null;
  let end;
  // Where the last character of the code is, comments and space aside.
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      const kept = c => (strings || c === '\n' ? c : ' ');
      if (ch === '\\' && i + 1 < text.length) out += kept(ch) + kept(text[++i]);
      else if (ch === quote || (ch === '\n' && quote !== '`')) {
        out += ch;
        quote = null;
        last = i;
      } else out += kept(ch);
    } else if (ch === '\\' && i + 1 < text.length) {
      out += ch + text[++i];
      last = i;
    } else if (ch === '/' && (end = regexAt(i)) > 0) {
      out += strings ? text.slice(i, end) : '/' + ' '.repeat(end - i - 2) + '/';
      last = i = end - 1;
    } else if (slashes && ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop - 1;
    } else if (lineComment(i)) {
      const end = text.indexOf('\n', i);
      i = (end < 0 ? text.length : end) - 1;
    } else {
      const end = python ? tripleEnd(text, i) : -1;
      if (end > 0) {
        const inside = text.slice(i + 3, end - 3);
        const blanked = () => inside.replace(/[^\n]/g, ' ').replaceAll('\n', '\v');
        out += ch.repeat(3) + (strings ? inside : blanked()) + ch.repeat(3);
        i = end - 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      out += ch;
      if (!/\s/.test(ch)) last = i;
    }
  }
  return out;
}

/** The index after the triple-quoted string that starts at i, or -1 when none does or it is not closed. */
function tripleEnd(text, i) {
  const quotes = text.slice(i, i + 3);
  if (quotes !== '"""' && quotes !== "'''") return -1;
  for (let j = i + 3; j < text.length; j++) {
    if (text[j] === '\\') j++;
    else if (text.startsWith(quotes, j)) return j + 3;
  }
  return -1;
}

// Whitespace and a trailing comma are dropped only outside literals, so reformatting is not a change while 'Order paid' →
// 'Orderpaid' is. A regular expression literal is told from division by what comes before it, as a parser would. Where single
// and double quotes make the same string (JavaScript, TypeScript, Python), 'a' and "a" are one statement, as a formatter that
// swaps them leaves the test checking what it did. There three quotes hold a text of several lines, which only Python has.
export function normalize(statement, { quotes = false } = {}) {
  let out = '';
  let quote = null;
  let inClass = false;
  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i];
    const literal = quotes && !quote && (ch === '"' || ch === "'") ? quotedLiteral(statement, i, out) : null;
    const triple = quotes && !quote ? tripleEnd(statement, i) : -1;
    if (triple > 0) {
      out += '"""' + statement.slice(i + 3, triple - 3).replaceAll('\r\n', '\n') + '"""';
      i = triple - 1;
    } else if (literal) {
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

export const indentOf = line => /^[ \t]*/.exec(line)[0].length;
export const lineStartOf = (text, i) => (i > 0 ? text.lastIndexOf('\n', i - 1) + 1 : 0);

/** The index of the bracket that closes the one at open, or the text's end. */
export function closing(text, open) {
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
export function enclosing(text, index, open) {
  const close = open === '(' ? ')' : '}';
  for (let i = index - 1, depth = 0; i >= 0; i--) {
    if (text[i] === close) depth++;
    else if (text[i] === open && depth-- === 0) return i;
  }
  return -1;
}

/**
 * The end of the lines after start that are blank or indented deeper than base: a Python block. Its header can go over several
 * lines and end with ): on one that is not indented.
 */
export function blockEnd(text, start, base) {
  let end = statementEnd(text, start);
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
export function innermost(text, index) {
  for (let i = index - 1, depth = 0; i >= 0; i--) {
    if (')]}'.includes(text[i])) depth++;
    else if ('([{'.includes(text[i]) && depth-- === 0) return i;
  }
  return -1;
}

/** The first argument of the call opening at open, such as a test's title, as offsets: commas inside brackets do not end it. */
export function firstArgument(bare, open) {
  let depth = 0;
  for (let i = open + 1; i < bare.length; i++) {
    if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i]) && depth-- === 0) return [open + 1, i];
    else if (bare[i] === ',' && depth === 0) return [open + 1, i];
  }
  return [open + 1, bare.length];
}

/** The line around index, as offsets. */
export function lineOf(bare, index) {
  const end = bare.indexOf('\n', index);
  return [lineStartOf(bare, index), end < 0 ? bare.length : end];
}

/** The first index of char in [from, to) outside brackets opened there, or -1. */
export function topLevel(bare, from, to, char) {
  for (let i = from, depth = 0; i < to; i++) {
    if (depth === 0 && bare[i] === char) return i;
    if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i])) depth--;
  }
  return -1;
}

/** The end of the statement that starts at start: its line, and the lines after it while a bracket is open. */
export function statementEnd(text, start) {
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

/**
 * Where the assertion that starts at at ends: at a semicolon or a line break outside its brackets, or at the bracket that closes
 * the code around it, so the }); of a test written on one line is not part of it. A line that goes on with a method, as in
 * expect(total)\n  .toBe(20), goes on with the statement; one held open by a bracket stops after MAX_STATEMENT_LINES lines.
 */
export function assertionEnd(bare, at) {
  let depth = 0;
  let lines = 1;
  for (let i = at; i < bare.length; i++) {
    const ch = bare[i];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      if (depth === 0) return i;
      depth--;
    } else if (ch === ';' && depth === 0) return i;
    else if (ch === '\n') {
      if (depth === 0 && !/^[ \t\r]*\??\.(?!\.)/.test(bare.slice(i + 1, i + 40))) return i;
      if (++lines > MAX_STATEMENT_LINES) return i;
    }
  }
  return bare.length;
}
