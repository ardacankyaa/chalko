// The cases a table gives its test: the rows of test.each([…]) and pytest's parametrize, and those of a list a loop with a test
// or an assertion in it runs over. Taking a row out leaves every assertion where it was, and the case it stood for is no longer
// checked.
import {
  assertionEnd,
  blockEnd,
  closing,
  enclosing,
  firstArgument,
  indentOf,
  innermost,
  lineStartOf,
  normalize,
  syntaxOf,
} from './test-text.mjs';

// A file with more rows than this is a data file; its first ones are compared.
const MAX_CASES = 5000;

const EACH = /\.each\s*(?:<[^()]{0,200}>\s*)?(?=[(`])/g;
const LOOP_CALL = /\??\.(?:forEach|map|every|some)\s*\(/g;
const FOR_OF = /(?<![\w$.])for\s*(?:await\s*)?\(\s*(?:const|let|var)\s[^()]{0,200}?\sof\s+/g;
const GO_RANGE = /(?<![\w$.])for\s+[\w\s,]{0,100}:?=\s*range\s+(?=[\w[])/g;
const PARAMETRIZE = /\bparametrize\s*(?=\()/g;
const PY_FOR = /^([ \t]*)(?:async[ \t]+)?for[ \t]+[^\n]{1,200}?[ \t]in[ \t]+/gm;
// xUnit's, NUnit's and MSTest's rows, and rstest's: one attribute is one case.
const ROW_ATTRIBUTE = /(?:\[(?:InlineData|TestCase|DataRow)|#\[case)\s*(?=\()/g;
const WRAPPED = /^(?:Object\.(?:entries|keys|values)|enumerate|list|sorted|iter)\s*\(\s*/;
const NAME = /^[A-Za-z_$][\w$]*/;

// What a case is called, in an object or a struct or as an argument of C#'s attributes: it is printed, not checked.
const LABEL =
  /(?<![\w$.'"`])((?:name|title|description|desc|label|scenario)\s*:\s*|(?:TestName|DisplayName|Description)\s*=\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`]*`)/g;
const PARAM = /^\s*(?:pytest\.)?param\s*(?=\()/;
/** A row of parametrize without its id: pytest.param(1, 2, id="x") and (1, 2) are the same case, as are pytest.param(1) and 1. */
function withoutParam(code, bare, start, end) {
  const param = PARAM.exec(bare.slice(start, end));
  if (!param) return code.slice(start, end);
  const given = elements(bare, start + param[0].length)
    .map(([from, to]) => code.slice(from, to).trim())
    .filter(value => !/^id\s*=(?!=)/.test(value));
  if (given.some(value => /^marks\s*=(?!=)/.test(value))) return 'pytest.param(' + given.join(', ') + ')';
  return given.length === 1 ? given[0] : '(' + given.join(', ') + ')';
}

/** The elements between a bracket and the one that closes it, as offsets: commas in brackets inside do not part them. */
function elements(bare, open) {
  const end = closing(bare, open);
  const found = [];
  let start = open + 1;
  for (let i = open + 1, depth = 0; i <= end; i++) {
    if (i === end || (bare[i] === ',' && depth === 0)) {
      if (bare.slice(start, i).trim()) found.push([start, i]);
      start = i + 1;
    } else if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i])) depth--;
  }
  return found;
}

/** Where the block that at is in starts, as a number that is greater the deeper the block is; -1 is the file. Null when use is not
 * in that block, so that a name given there means nothing at use. */
function scopeOf(bare, at, use, python) {
  if (python) {
    const start = lineStartOf(bare, at);
    const depth = indentOf(bare.slice(start, at + 1));
    if (!depth) return -1;
    const between = bare.slice(bare.indexOf('\n', at) + 1, use).split('\n');
    return at < use && between.every(line => !line.trim() || indentOf(line) >= depth) ? depth : null;
  }
  const open = enclosing(bare, at, '{');
  return open < 0 ? -1 : open < use && closing(bare, open) > use ? open : null;
}

/** The bracket that opens the value a name has at use, when one is given to it once in the innermost block around, or -1. */
function valueOf(bare, name, path, use) {
  const python = syntaxOf(path).hashOnly;
  const escaped = name.replaceAll('$', '\\$');
  const definition = python
    ? new RegExp('^[ \\t]*' + escaped + '[ \\t]*(?::[^=\\n]*)?=(?!=)\\s*', 'gm')
    : new RegExp('(?<![\\w$.])' + escaped + '\\s*(?::(?!=)[^=;]{0,300}?)?:?=(?![=>])\\s*', 'g');
  const found = [...bare.matchAll(definition)]
    .map(match => ({ value: match.index + match[0].length, at: match.index + match[0].search(/\S/) }))
    .map(({ value, at }) => ({ value, scope: scopeOf(bare, at, use, python) }))
    .filter(({ scope }) => scope !== null);
  const inner = Math.max(...found.map(({ scope }) => scope));
  const own = found.filter(({ scope }) => scope === inner);
  return own.length === 1 ? opening(bare, own[0].value, path) : -1;
}

/** The bracket a list literal written at at opens with, or -1. A Go literal names its type first: []struct{ … }{ … }. */
function opening(bare, at, path) {
  if (/\.go$/i.test(path)) {
    const type = /^(?:\[\w*\]|map\[\w+\])/.exec(bare.slice(at, at + 100));
    if (!type) return -1;
    let open = bare.indexOf('{', at);
    if (/\bstruct\s*$/.test(bare.slice(at, open))) open = bare.indexOf('{', closing(bare, open));
    return open;
  }
  if (bare[at] === '[' || bare[at] === '{') return at;
  return bare[at] === '(' && syntaxOf(path).hashOnly ? at : -1;
}

/** The list written at at, or named there. */
function listAt(bare, at, path) {
  const wrapped = WRAPPED.exec(bare.slice(at, at + 200));
  const from = wrapped ? at + wrapped[0].length : at;
  const open = opening(bare, from, path);
  if (open >= 0) return open;
  const name = NAME.exec(bare.slice(from, from + 200))?.[0];
  return name && !/^\s*[.([]/.test(bare.slice(from + name.length)) ? valueOf(bare, name, path, at) : -1;
}

/** The list a call such as […].forEach( is made on, whose dot is at at. */
function listBefore(bare, at, path) {
  let end = at;
  while (/\s/.test(bare[end - 1] ?? '')) end--;
  const last = bare[end - 1];
  if (last === ']') {
    const open = innermost(bare, end - 1);
    // rows[0].forEach( is a call on an element, not on a list written here.
    return open >= 0 && !/[\w$)\]]\s*$/.test(bare.slice(Math.max(0, open - 20), open)) ? open : -1;
  }
  if (last === ')') {
    const open = innermost(bare, end - 1);
    const wrapper =
      open < 0 ? null : /Object\.(?:entries|keys|values)\s*$/.exec(bare.slice(Math.max(0, open - 40), open));
    return wrapper ? listAt(bare, open + 1 + /^\s*/.exec(bare.slice(open + 1))[0].length, path) : -1;
  }
  const name = /(?<![\w$.])[A-Za-z_$][\w$]*$/.exec(bare.slice(Math.max(0, end - 200), end))?.[0];
  return name ? valueOf(bare, name, path, at) : -1;
}

/**
 * The cases of a test file, each normalized, in order and with repeats.
 * @param {string} code the text without comments
 * @param {string} bare the same with its strings blanked
 * @param {string} path
 * @param {(start: number, end: number) => boolean} checks whether a test or an assertion is between two offsets
 * @param {{ quotes: boolean }} style how normalize reads the file's quotes
 * @returns {{ rows: string[], tables: number }} tables counts the uses, a table two tests share twice
 */
export function casesOf(code, bare, path, checks, { quotes }) {
  const python = syntaxOf(path).hashOnly;
  // One entry for each use: a table two tests share is run twice.
  const tables = [];
  const rows = [];
  const add = open => open >= 0 && tables.push(open);
  const skipSpace = at => at + /^\s*/.exec(bare.slice(at, at + 400))[0].length;
  if (python) {
    for (const match of bare.matchAll(PARAMETRIZE)) {
      const [, end] = firstArgument(bare, match.index + match[0].length);
      if (bare[end] === ',') add(listAt(bare, skipSpace(end + 1), path));
    }
    for (const match of bare.matchAll(PY_FOR)) {
      const at = match.index + match[0].length;
      if (checks(at, blockEnd(bare, match.index, indentOf(match[1])))) add(listAt(bare, at, path));
    }
  } else {
    for (const match of bare.matchAll(EACH)) {
      const at = match.index + match[0].length;
      if (bare[at] === '(') add(listAt(bare, skipSpace(at + 1), path));
      else {
        // A tagged template is a table of lines, its first the names of the columns.
        const end = code.indexOf('`', at + 1);
        const lines = code.slice(at + 1, end < 0 ? at + 1 : end).split('\n');
        rows.push(
          ...lines
            .filter(line => line.trim())
            .slice(1)
            .map(line => line.trim()),
        );
      }
    }
    for (const match of bare.matchAll(LOOP_CALL)) {
      const open = match.index + match[0].length - 1;
      if (checks(open, closing(bare, open))) add(listBefore(bare, match.index, path));
    }
    for (const match of bare.matchAll(FOR_OF)) {
      const at = match.index + match[0].length;
      const close = closing(bare, bare.indexOf('(', match.index));
      const block = skipSpace(close + 1);
      const end = bare[block] === '{' ? closing(bare, block) : assertionEnd(bare, block);
      if (checks(block, end)) add(listAt(bare, at, path));
    }
    if (/\.go$/i.test(path))
      for (const match of bare.matchAll(GO_RANGE)) {
        const at = match.index + match[0].length;
        const named = /^\w+(?=\s*\{)/.exec(bare.slice(at, at + 200))?.[0];
        const list = named ? valueOf(bare, named, path, at) : opening(bare, at, path);
        if (list < 0) continue;
        const open = bare.indexOf('{', named ? at : closing(bare, list));
        const end = closing(bare, open);
        if (open >= 0 && (checks(open, end) || /\.Run\(|\bt\.(?:Error|Fatal)/.test(bare.slice(open, end)))) add(list);
      }
    for (const match of bare.matchAll(ROW_ATTRIBUTE)) {
      const open = match.index + match[0].length;
      rows.push(code.slice(match.index, closing(bare, open)));
    }
  }
  for (const open of tables.sort((a, b) => a - b))
    for (const [start, end] of elements(bare, open))
      rows.push(python ? withoutParam(code, bare, start, end) : code.slice(start, end));
  return {
    tables: tables.length,
    rows: rows
      .slice(0, MAX_CASES)
      .map(row => normalize(row.replace(python ? /$^/ : LABEL, '$1""'), { quotes }).replace(/,$/, ''))
      .filter(Boolean),
  };
}
