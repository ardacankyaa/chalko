// What a source file does, apart from its comments and layout. Two versions with the same behavior text differ only in comments,
// blank lines or spacing the language ignores, so the regression rule does not ask for a test for them. That covers what a
// formatter such as Prettier, Black or gofmt changes in layout: spaces between tokens, line breaks where the language does not
// end a statement, and, where single and double quotes make the same string (JavaScript, TypeScript, Python), the quotes. In
// JavaScript and TypeScript a trailing comma and the brackets around a lone arrow parameter, (x) => x, are layout too. A
// semicolon is not: it can change where a statement ends.
//
// Only languages whose comments and literals this lexer reads exactly are covered: JavaScript and TypeScript without JSX, Python,
// Go and Java. For any other file, and for JSX, Vue or Svelte where markup text can look like a comment, every change counts.
// Comments that change what a program does count as code: Go directives such as //go:embed, a Python coding line or shebang.
// Files where a comment can carry code are not covered at all: Go with cgo, Java with Unicode escapes.
import { createHash } from 'node:crypto';
import module from 'node:module';
import { withoutComments } from './test-text.mjs';

const MAX_BYTES = 1024 * 1024;

const JS_KEYWORDS_BEFORE_REGEX = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

// Words after which a JavaScript or TypeScript line break ends the statement or changes what it means: return and throw end
// there, and `type\nName = 1` is an expression, not a type alias. Listing more than needed only keeps a line break that did not
// matter.
const JS_LINE_WORDS = new Set([
  'return',
  'throw',
  'break',
  'continue',
  'yield',
  'async',
  'let',
  'get',
  'set',
  'static',
  'type',
  'namespace',
  'module',
  'declare',
  'abstract',
  'interface',
  'enum',
  'readonly',
  'accessor',
  'public',
  'private',
  'protected',
  'override',
]);

const LANGUAGES = [
  // A regex literal and a template literal can both hold `//`, so JavaScript tracks them; Python keeps its indentation.
  // JavaScript also ends a line at U+2028 and U+2029, so a line comment stops there. A JavaScript line break matters after the
  // words above and before ++ or --; anywhere else a statement goes on across it, or the version with a space would not parse.
  {
    test: /\.[cm]?[jt]s$/i,
    slashComments: true,
    quotes: '\'"',
    sameQuotes: true,
    template: true,
    regex: true,
    trailingCommas: true,
    arrowParens: true,
    lineBreaks: /[\n\u2028\u2029]/g,
    lineMatters: (before, next) =>
      JS_LINE_WORDS.has(/(?:^|[^\w$.])([A-Za-z]+)$/.exec(before)?.[1] ?? '') || /^(?:\+\+|--)/.test(next),
  },
  // Go ends a statement at a line break after a name, a literal, ++, --, or a closing bracket.
  {
    test: /\.go$/i,
    slashComments: true,
    quotes: '\'"',
    raw: '`',
    keepComment: comment => /^\/\/(?:go:|export |extern |line |\s*\+build)/.test(comment),
    covers: text => !/^\s*import\s+(?:\(\s*)?"C"/m.test(text),
    lineMatters: before => /[\p{L}\p{N}_)\]}"'`]$|\+\+$|--$/u.test(before),
  },
  // Java decodes \u escapes before it finds comments, so \u000a inside a comment starts a new line of code.
  {
    test: /\.java$/i,
    slashComments: true,
    quotes: '\'"',
    triple: '"',
    covers: text => !/\\u+[0-9a-fA-F]{4}/.test(text),
    lineMatters: () => false,
  },
  // Python ends a statement at a line break outside brackets; inside them a line goes on, as Black writes long calls.
  {
    test: /\.py$/i,
    hashComments: true,
    quotes: '\'"',
    sameQuotes: true,
    rawStrings: true,
    triple: '\'"',
    indent: true,
    brackets: true,
    lineMatters: () => true,
    keepComment: (comment, line) => line < 2 && (comment.startsWith('#!') || /coding[:=]/.test(comment)),
  },
];

/** The language rules for a path, or null when every change to it counts. */
export function behaviorLanguage(path) {
  if (/\.d\.[cm]?ts$/i.test(path)) return null;
  return LANGUAGES.find(language => language.test.test(path)) ?? null;
}

/**
 * The file's text without comments and without layout the language ignores, or null when the file is not covered. Literals are
 * kept as written, except for their quotes where those make no difference. A line break is kept where it can end a statement.
 */
export function behaviorText(text, path) {
  const language = behaviorLanguage(path);
  if (!language || typeof text !== 'string' || text.length > MAX_BYTES) return null;
  const source = text.replace(/\r\n?/g, '\n');
  return language.covers && !language.covers(source) ? null : normalize(source, language);
}

/** A hash of behaviorText, or null when the file is not covered. */
export function behaviorHash(text, path) {
  const normalized = behaviorText(text, path);
  return normalized === null
    ? null
    : createHash('sha256').update('chalko-behavior-v2\0').update(normalized).digest('hex');
}

// A decorator can read the types beside it at run time, as dependency injection does, so there a type is not only a type.
// The value of a constant enum is written into the code that uses it, though stripping leaves nothing of its declaration.
const TYPES_RUN = /@|\bconst\s+enum\b/;
/** The text of what a TypeScript file runs, its types left out, or null: for another file, a Node.js that cannot strip types, and
 * TypeScript that is more than JavaScript with types, such as an enum. */
function withoutTypes(text, path) {
  // Older versions of Node.js 22 have no such function, and the ones that do warn that it is experimental.
  const strip = /** @type {any} */ (module).stripTypeScriptTypes;
  if (!/(?<!\.d)\.[cm]?ts$/i.test(path) || typeof strip !== 'function' || text.length > MAX_BYTES) return null;
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  try {
    if (TYPES_RUN.test(withoutComments(text, path, { strings: false }))) return null;
    return behaviorText(strip(text), path.replace(/ts$/i, 'js'));
  } catch {
    return null;
  } finally {
    process.emitWarning = warn;
  }
}

/** Whether two versions of a TypeScript file differ in types alone, so that both run the same code. */
export function onlyTypesDiffer(before, now, path) {
  const code = withoutTypes(now, path);
  return code !== null && code === withoutTypes(before, path);
}

// A program can print its docstrings, as click, typer and fire do for help, or read its options from them, as docopt does.
const READS_DOCSTRINGS = /\b(?:__doc__|getdoc|docopt|click|typer|fire)\b/;
// From a line's >>> to the next blank line, or the docstring's end. The text starts with the docstring's quotes.
const EXAMPLE = /(?<=^[ \t]*|\\n[ \t]*|^(?:"""|'''|["'])[ \t]*)>>>[^]*?(?=\n[ \t]*\n|(?![^]))/gm;
// Past this length a header with a bracket left open is given up; its docstring then counts as behavior.
const MAX_HEADER = 2000;
const PYTHON_HEADER = /^[ \t]*(?:async[ \t]+def|def|class)\b/gm;
/** A Python text with its comments and what is in its strings blanked, at the same offsets, and where each string ends. */
export function blankPython(text) {
  const ends = new Map();
  let bare = '';
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    let end = i + 1;
    if (ch === '#') end = lineEnd(text, i);
    else if (ch === '"' || ch === "'") {
      const triple = ch.repeat(3);
      end = closingQuote(text, i);
      if (text.startsWith(triple, i)) {
        end = i + 3;
        while (end < text.length && !text.startsWith(triple, end)) end += text[end] === '\\' ? 2 : 1;
        end = Math.min(end + 3, text.length);
      }
      if (end < 0) end = lineEnd(text, i);
      ends.set(i, end);
    }
    bare += end === i + 1 ? ch : (ch === '#' ? ' ' : ch) + text.slice(i + 1, end).replace(/[^\n]/g, ' ');
    i = end;
  }
  return { bare, ends };
}

/** A Python text without its docstrings, or null for one whose docstrings are read. A docstring's examples stay, since doctest runs
 * them. */
export function withoutDocstrings(text) {
  if (READS_DOCSTRINGS.test(text)) return null;
  const source = text.replace(/\r\n?/g, '\n');
  const { bare, ends } = blankPython(source);
  // A docstring is the first statement of the file, or after the colon that ends the line of a def or class.
  const starts = [0];
  for (const { index, 0: head } of bare.matchAll(PYTHON_HEADER))
    for (let i = index + head.length, depth = 0; i < Math.min(bare.length, index + MAX_HEADER); i++) {
      if ('([{'.includes(bare[i])) depth++;
      else if (')]}'.includes(bare[i])) depth--;
      else if (depth === 0 && (bare[i] === ':' || bare[i] === '\n')) {
        if (bare[i] === ':') starts.push(i + 1);
        break;
      }
    }
  const lead = /(\s*)[rRuU]?(?=["'])/y;
  const rest = /[ \t]*(?:\n|$)/y;
  let kept = '';
  let from = 0;
  for (const start of starts) {
    lead.lastIndex = start;
    const match = lead.exec(bare);
    if (!match) continue;
    const quote = lead.lastIndex;
    const end = ends.get(quote) ?? quote;
    rest.lastIndex = end;
    if (!rest.test(bare)) continue;
    const examples = source.slice(quote, end).match(EXAMPLE) ?? [];
    kept += source.slice(from, start + match[1].length) + (examples.length ? JSON.stringify(examples) : '');
    from = end;
  }
  return kept + source.slice(from);
}

/** Whether two versions of a Python file differ in docstrings alone, which nothing in it reads. */
export function onlyDocstringsDiffer(before, now, path) {
  if (!/\.py$/i.test(path) || Math.max(before.length, now.length) > MAX_BYTES) return false;
  const code = withoutDocstrings(now);
  const earlier = withoutDocstrings(before);
  return code !== null && earlier !== null && behaviorText(code, path) === behaviorText(earlier, path);
}

// Characters that join into one token with a neighbor of the same kind: a space between two of them is kept, so `a + +b` stays apart
// from `a ++b` and `return x` from `returnx`. Between any other pair a space changes nothing.
const WORD = /[\p{L}\p{N}_$]/u;
const OPERATOR = /[+\-*/%<>=!&|^~?:.@#]/;
const spaceMatters = (before, next) =>
  (WORD.test(before.at(-1) ?? '') && WORD.test(next[0] ?? '')) ||
  (OPERATOR.test(before.at(-1) ?? '') && OPERATOR.test(next[0] ?? ''));

function normalize(text, language) {
  let out = '';
  // Pending layout before the next code: 0 none, 1 a space, 2 a line break. indent is the current line's leading space (Python).
  let pending = 0,
    indent = '',
    lastChar = '',
    lastWord = '',
    line = 0,
    depth = 0;
  const emit = (piece, code = false) => {
    // The code just before this piece, without the layout about to go between them: a comma that opens the piece, as in
    // 'b',] or },], follows it.
    const before = out.at(-1) ?? '';
    if (out) {
      if (language.trailingCommas && /^[)\]}]/.test(piece) && /[^,[({],$/.test(out)) out = out.slice(0, -1);
      if (language.arrowParens && piece.startsWith('=>')) out = out.replace(LONE_PARAMETER_END, '$1$2');
      if (pending === 2 && language.lineMatters(out, piece)) out += '\n' + (language.indent ? indent : '');
      else if (pending && spaceMatters(out, piece)) out += ' ';
    } else if (language.indent && indent) out += indent;
    pending = 0;
    out += code ? layoutFree(piece, language, before) : piece;
  };
  const space = () => {
    if (pending === 0) pending = 1;
  };
  const lineBreak = () => {
    line++;
    if (language.brackets && depth > 0) return space();
    pending = 2;
    indent = '';
  };
  const literal = piece =>
    language.sameQuotes && !(language.rawStrings && pending === 0 && rawPrefix(out)) ? doubleQuoted(piece) : piece;
  // Open template literals: each holds the brace depth of its current ${ } expression.
  const templates = [];
  const plain = new RegExp('[^\\s\'"`/#{}]+', 'y');
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\n' || ((c === '\u2028' || c === '\u2029') && language.lineBreaks)) {
      lineBreak();
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      if (pending === 2 && language.indent) indent += c;
      else space();
      i++;
      continue;
    }
    const next = text[i + 1];
    if ((language.slashComments && c === '/' && next === '/') || (language.hashComments && c === '#')) {
      const end = lineEnd(text, i, language.lineBreaks);
      if (!language.keepComment?.(text.slice(i, end), line)) {
        i = end;
        continue;
      }
      emit(text.slice(i, end));
      i = end;
      lastChar = '"';
      lastWord = '';
      continue;
    }
    if (language.slashComments && c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      // An unclosed block comment is left as code: the compiler rejects it anyway.
      if (end < 0) {
        emit(text.slice(i));
        break;
      }
      const body = text.slice(i, end);
      const breaks = body.match(language.lineBreaks ?? /\n/g)?.length ?? 0;
      if (breaks) {
        lineBreak();
        line += breaks - 1;
      } else space();
      i = end + 2;
      continue;
    }
    if (language.triple?.includes(c) && text.startsWith(c + c + c, i)) {
      const end = closing(text, i + 3, c + c + c, { escapes: true, multiline: true });
      emit(text.slice(i, end));
      i = end;
      lastChar = '"';
      lastWord = '';
      continue;
    }
    if (language.quotes.includes(c)) {
      const end = closing(text, i + 1, c, { escapes: true, multiline: false });
      emit(end > i + 1 && text[end - 1] === c ? literal(text.slice(i, end)) : text.slice(i, end));
      i = end;
      lastChar = '"';
      lastWord = '';
      continue;
    }
    if (language.raw === c) {
      const end = closing(text, i + 1, c, { escapes: false, multiline: true });
      emit(text.slice(i, end));
      i = end;
      lastChar = '"';
      lastWord = '';
      continue;
    }
    if (language.template && c === '`') {
      i = templatePart(text, i + 1, emit, templates, '`');
      lastChar = '"';
      lastWord = '';
      continue;
    }
    if (language.template && templates.length && (c === '{' || c === '}')) {
      if (c === '{') templates[templates.length - 1]++;
      else if (templates[templates.length - 1] === 0) {
        templates.pop();
        i = templatePart(text, i + 1, emit, templates, '}');
        lastChar = '"';
        lastWord = '';
        continue;
      } else templates[templates.length - 1]--;
    }
    if (language.regex && c === '/' && regexAllowed(lastChar, lastWord)) {
      const end = regexEnd(text, i);
      emit(text.slice(i, end));
      i = end;
      lastChar = '"';
      lastWord = '';
      continue;
    }
    plain.lastIndex = i;
    const run = plain.exec(text)?.[0] ?? c;
    if (language.brackets) for (const ch of run) depth += '([{'.includes(ch) ? 1 : ')]}'.includes(ch) ? -1 : 0;
    emit(run, true);
    i += run.length;
    lastChar = run.at(-1);
    lastWord = /[A-Za-z_$][\w$]*$/.exec(run)?.[0] ?? '';
  }
  return out;
}

/** A run of code without the trailing commas and lone-parameter brackets the language ignores. before is the code before it. */
function layoutFree(run, language, before = '') {
  let out = run;
  if (language.trailingCommas) out = (before + out).replace(TRAILING_COMMA, '$1').slice(before.length);
  if (language.arrowParens) out = out.replace(LONE_PARAMETER, '$1$2');
  return out;
}

// f(a, b,) is f(a, b) and [a,] is [a], but [,] has one element and [] none: a comma after another or after an opening bracket
// stays.
const TRAILING_COMMA = /([^,[({]),(?=[)\]}])/g;
// (x) => x is x => x: the brackets around one plain parameter are layout. Not after a name, where (x) are a call's arguments.
const LONE_PARAMETER = /(^|[^\p{L}\p{N}_$)\]])\(([A-Za-z_$][\w$]*)\)(?==>)/gu;
const LONE_PARAMETER_END = /(^|[^\p{L}\p{N}_$)\]])\(([A-Za-z_$][\w$]*)\)$/u;

/** Whether the code before a quote ends in a Python prefix that makes the string raw, such as r or rb. */
export const rawPrefix = before => /(?:^|[^\p{L}\p{N}_$])(?:[rR][bBfF]?|[bBfF][rR])$/u.test(before);

/**
 * The index after the single-line string literal that starts at i, or -1 when it is a triple-quoted one or is not closed on its
 * line.
 */
export function closingQuote(text, i) {
  const quote = text[i];
  if (text.startsWith(quote.repeat(3), i)) return -1;
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') j++;
    else if (text[j] === quote) return j + 1;
    else if (text[j] === '\n') return -1;
  }
  return -1;
}

/**
 * A single- or double-quoted literal written with double quotes, for a language where both make the same string: \' needs no
 * escape there, and " needs one. 'It\'s' and "It's" are one literal.
 */
export function doubleQuoted(literal) {
  const inner = literal
    .slice(1, -1)
    .replace(/\\([^])|"/g, (match, escaped) => (escaped === undefined ? '\\"' : escaped === "'" ? "'" : match));
  return '"' + inner + '"';
}

function lineEnd(text, from, breaks = /\n/g) {
  breaks.lastIndex = from;
  return breaks.exec(text)?.index ?? text.length;
}

/** The index after the literal's closing delimiter. A single-line literal left open ends at the line break, so a misread is local. */
function closing(text, from, delimiter, { escapes, multiline }) {
  let i = from;
  while (i < text.length) {
    if (escapes && text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text.startsWith(delimiter, i)) return i + delimiter.length;
    if (!multiline && text[i] === '\n') return i;
    i++;
  }
  return text.length;
}

/** Emits one piece of a template literal, opened by a backtick or by the } of an expression, and returns the index after it. */
function templatePart(text, from, emit, templates, opener) {
  let i = from;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      emit(opener + text.slice(from, i + 1));
      return i + 1;
    }
    if (text[i] === '$' && text[i + 1] === '{') {
      emit(opener + text.slice(from, i + 2));
      templates.push(0);
      return i + 2;
    }
    i++;
  }
  emit(opener + text.slice(from));
  return text.length;
}

// A slash starts a regular expression where an operand is expected: after an operator, an opening bracket, a keyword such as
// return, or at the start. After a name, a number or a closing bracket it divides.
function regexAllowed(lastChar, lastWord) {
  if (!lastChar) return true;
  if (lastWord) return JS_KEYWORDS_BEFORE_REGEX.has(lastWord);
  if (/[\w$)\]"]/.test(lastChar)) return false;
  return true;
}

function regexEnd(text, from) {
  let i = from + 1,
    inClass = false;
  while (i < text.length && text[i] !== '\n') {
    const c = text[i];
    if (c === '\\') i += 2;
    else if (c === '[') ((inClass = true), i++);
    else if (c === ']') ((inClass = false), i++);
    else if (c === '/' && !inClass) return i + 1;
    else i++;
  }
  return i;
}
