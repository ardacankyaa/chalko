// What a source file does, apart from its comments and layout. Two versions with the same behavior text differ only in comments,
// blank lines or spacing the language ignores, so the regression rule does not ask for a test for them.
//
// Only languages whose comments and literals this lexer reads exactly are covered: JavaScript and TypeScript without JSX, Python,
// Go and Java. For any other file, and for JSX, Vue or Svelte where markup text can look like a comment, every change counts.
// Comments that change what a program does count as code: Go directives such as //go:embed, a Python coding line or shebang.
// Files where a comment can carry code are not covered at all: Go with cgo, Java with Unicode escapes.
import { createHash } from 'node:crypto';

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

const LANGUAGES = [
  // A regex literal and a template literal can both hold `//`, so JavaScript tracks them; Python keeps its indentation.
  // JavaScript also ends a line at U+2028 and U+2029, so a line comment stops there.
  {
    test: /\.[cm]?[jt]s$/i,
    slashComments: true,
    quotes: '\'"',
    template: true,
    regex: true,
    lineBreaks: /[\n\u2028\u2029]/g,
  },
  {
    test: /\.go$/i,
    slashComments: true,
    quotes: '\'"',
    raw: '`',
    keepComment: comment => /^\/\/(?:go:|export |extern |line |\s*\+build)/.test(comment),
    covers: text => !/^\s*import\s+(?:\(\s*)?"C"/m.test(text),
  },
  // Java decodes \u escapes before it finds comments, so \u000a inside a comment starts a new line of code.
  {
    test: /\.java$/i,
    slashComments: true,
    quotes: '\'"',
    triple: '"',
    covers: text => !/\\u+[0-9a-fA-F]{4}/.test(text),
  },
  {
    test: /\.py$/i,
    hashComments: true,
    quotes: '\'"',
    triple: '\'"',
    indent: true,
    keepComment: (comment, line) => line < 2 && (comment.startsWith('#!') || /coding[:=]/.test(comment)),
  },
];

/** The language rules for a path, or null when every change to it counts. */
export function behaviorLanguage(path) {
  if (/\.d\.[cm]?ts$/i.test(path)) return null;
  return LANGUAGES.find(language => language.test.test(path)) ?? null;
}

/**
 * The file's text without comments and without layout the language ignores, or null when the file is not covered.
 * Literals are kept byte for byte. Line breaks are kept, since JavaScript's semicolon insertion and Go's depend on them.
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
    : createHash('sha256').update('chalko-behavior-v1\0').update(normalized).digest('hex');
}

function normalize(text, language) {
  const out = [];
  // Pending layout before the next code: 0 none, 1 a space, 2 a line break. indent is the current line's leading space (Python).
  let pending = 0,
    indent = '',
    lastChar = '',
    lastWord = '',
    line = 0;
  const emit = piece => {
    if (out.length) {
      if (pending === 2) out.push('\n' + (language.indent ? indent : ''));
      else if (pending === 1) out.push(' ');
    } else if (language.indent && indent) out.push(indent);
    pending = 0;
    out.push(piece);
  };
  const space = () => {
    if (pending === 0) pending = 1;
  };
  const lineBreak = () => {
    line++;
    pending = 2;
    indent = '';
  };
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
      emit(text.slice(i, end));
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
    emit(run);
    i += run.length;
    lastChar = run.at(-1);
    lastWord = /[A-Za-z_$][\w$]*$/.exec(run)?.[0] ?? '';
  }
  return out.join('');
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
