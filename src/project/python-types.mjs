// Whether two versions of a Python file differ in types alone. Python keeps annotations without acting on them, so they are no
// behavior by themselves: not those of parameters, results and variables, nor what only type checkers read, such as the block
// under `if TYPE_CHECKING:`, @overload stubs and the names imported from typing for an annotation.
//
// But a program can read its annotations, as pydantic, FastAPI and dataclasses do, and then a type decides what it does. So an
// annotation stays where the class or a decorator beside it may read it, and a project that names a library or a function that
// reads them (readsAnnotations) has no such change at all. Text this cannot take apart is left as it is, so it counts.
import { behaviorText, blankPython, withoutDocstrings } from './behavior.mjs';

const MAX_BYTES = 1024 * 1024;

// Modules that only name types. Loading one does nothing else, so an import of a name that no code uses is no behavior.
const TYPE_MODULES = 'typing|typing_extensions|_typeshed|collections\\.abc|types';
const NAME = '[\\p{L}_][\\p{L}\\p{N}_]*';
const TYPING = '(?:(?:typing|typing_extensions|_?t|_?te)\\.)?';
const FROM = new RegExp(`^([ \\t]*)from[ \\t]+(${TYPE_MODULES}|__future__)[ \\t]+import\\b([^;*]*)$`);
const IMPORT = /^([ \t]*)import[ \t]+([^;]*)$/;
const TYPE_IMPORT = new RegExp(`^(?:${TYPE_MODULES})$`);
const DEF = new RegExp(`^[ \\t]*(?:async[ \\t]+)?def[ \\t]+(${NAME})`, 'u');
const CLASS = new RegExp(`^[ \\t]*class[ \\t]+${NAME}`, 'u');
const ANNOTATED = new RegExp(
  `^[ \\t]*(?!(?:else|try|finally|except|lambda)\\b)(${NAME}(?:\\.${NAME})*)[ \\t]*:(?!=)`,
  'u',
);
const ASSIGNED = new RegExp(`^[ \\t]*${NAME}(?:\\.${NAME})*[ \\t]*=(?!=)`, 'u');
const CHECKING = new RegExp(`^[ \\t]*if[ \\t]+${TYPING}TYPE_CHECKING[ \\t]*:`);
// A file can define the flag itself, to save the import of typing.
const FLAG_SET = /\bTYPE_CHECKING\b[^\n=]*=(?!=)(?!\s*False\b)/;
// An annotation that calls something, as Annotated[int, Gt(1)] does, runs code when the file is loaded.
const RUNS = /[\p{L}\p{N}_)\]][ \t]*\(|:=|\b(?:lambda|yield|await)\b/u;

const OVERLOAD = new RegExp(`^@[ \\t]*${TYPING}overload$`);
// Decorators that do not read the types of what they decorate.
const PLAIN_DECORATOR = new RegExp(
  '^@[ \\t]*(?:(?:staticmethod|classmethod|property|total_ordering)$|[\\w.]+\\.(?:setter|getter|deleter)$' +
    `|${TYPING}(?:final|override|overload|runtime_checkable)$|(?:abc\\.)?abstractmethod$|functools\\.total_ordering$` +
    '|(?:functools\\.)?(?:cached_property|cache|lru_cache|wraps)(?:$|[ \\t]*\\()' +
    '|(?:contextlib\\.)?(?:async)?contextmanager$)',
);
// Of these a class takes the names that have an annotation, not the types, except for those that FIELD_TYPE finds.
const FIELDS_DECORATOR = new RegExp(
  `^@[ \\t]*(?:(?:dataclasses\\.)?dataclass(?:$|[ \\t]*\\()|${TYPING}runtime_checkable$)`,
);
const FIELDS_BASE = new RegExp(
  `^(?:${TYPING}(?:NamedTuple|TypedDict|Protocol(?:[ \\t]*\\[.*)?)|total[ \\t]*=.*)$`,
  's',
);
const FIELD_TYPE = /\b(?:ClassVar|InitVar|KW_ONLY|Required|NotRequired|ReadOnly)\b/;
// Base classes that read no annotations.
const PLAIN_BASE = new RegExp(
  `^(?:object|${TYPING}Generic[ \\t]*\\[.*|(?:abc\\.)?ABC|metaclass[ \\t]*=[ \\t]*(?:abc\\.)?ABCMeta|(?:Base)?Exception|Warning` +
    '|(?:Arithmetic|Assertion|Attribute|Connection|EOF|FileExists|FileNotFound|IO|Import|Index|Key|Lookup|Memory|ModuleNotFound' +
    '|Name|NotImplemented|OS|Overflow|Permission|Recursion|Runtime|Syntax|Timeout|Type|Unicode|Value|ZeroDivision)Error' +
    '|(?:Deprecation|Future|Import|PendingDeprecation|Resource|Runtime|Syntax|User)Warning)$',
  's',
);

// What reads annotations: the functions and attributes that give them, and libraries that do so for undecorated code too, or that
// compile by them.
const READS = new RegExp(
  '\\b(?:__annotations__|__annotate__|annotationlib|get_type_hints|get_annotations|get_overloads)\\b' +
    '|\\.(?:return_)?annotation\\b|\\btorch\\.jit\\b' +
    '|^[ \\t]*(?:from|import)[ \\t]+(?:[^#\\n]*[ \\t,])?(?:' +
    'pydantic\\w*|fastapi\\w*|typer|sqlalchemy|sqlmodel|beartype|typeguard|msgspec|cattrs?|marshmallow_dataclass|dacite|mashumaro' +
    '|serde|dataclasses_json|strawberry|ninja\\w*|litestar|starlite|blacksheep|injector|punq|lagom|wireup|dishka' +
    '|dependency_injector|plum|multimethod|ovld|jsonargparse|simple_parsing|tap|tyro|cyclopts|clize|defopt|discord|nextcord' +
    '|disnake|interactions|mcp|fastmcp|langchain\\w*|pandera|jaxtyping|polyfactory|mypyc|[cC]ython' +
    ')\\b',
  'm',
);
const COMPILES = /\b(?:mypyc|cython)\b/i;

/** Whether a file of a project, Python or pyproject.toml, names something that reads annotations while the program runs. */
export function readsAnnotations(text, path) {
  if (!/\.py$/i.test(path)) return COMPILES.test(text);
  return READS.test(text) || (/\bdataclasses\b/.test(text) && /\bfields\b/.test(text) && /\.type\b/.test(text));
}

/** Whether two versions of a Python file differ in types alone, docstrings that nothing reads aside. */
export function onlyAnnotationsDiffer(before, now, path) {
  const code = withoutAnnotations(now, path);
  return code !== null && code === withoutAnnotations(before, path);
}

/** @typedef {{ start: number, end: number, indent: number, text: string }} Statement a statement, or the header of a block */
/** @typedef {{ from: number, to: number, by: string }} Edit */

/** The text with what is in its comments and strings blanked, the quotes around a string kept, and where each string ends. */
function blanked(source) {
  const { bare, ends } = blankPython(source);
  const chars = bare.split('');
  for (const [from, end] of ends) chars[end - 1] = source[from];
  return { bare: chars.join(''), ends };
}

/** The offsets of a part of the text that are in no bracket and no string opened in it; those of the brackets are among them. */
function* outside(bare, ends, from, to) {
  for (let i = from, depth = 0; i < to; i++) {
    if (')]}'.includes(bare[i])) depth--;
    if (depth === 0) yield i;
    if ('([{'.includes(bare[i])) depth++;
    i = (ends.get(i) ?? i + 1) - 1;
  }
}

/** The statements of a file, each to the end of its last line, or null when its brackets do not close.
 * @returns {Statement[] | null} */
function statementsOf(bare, ends) {
  const out = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i <= bare.length; i++) {
    if (i === bare.length || (bare[i] === '\n' && depth === 0)) {
      const text = bare.slice(start, i);
      if (text.trim()) out.push({ start, end: i, indent: /^[ \t]*/.exec(text)?.[0].length ?? 0, text });
      start = i + 1;
    } else if (ends.has(i)) i = (ends.get(i) ?? i + 1) - 1;
    else if (bare[i] === '\\') i++;
    else if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i]) && --depth < 0) return null;
  }
  return depth ? null : out;
}

/** The behavior text of a Python file without its types, or null for another file and one this cannot take apart. */
function withoutAnnotations(text, path) {
  if (!/\.py$/i.test(path) || text.length > MAX_BYTES) return null;
  const source = withoutDocstrings(text) ?? text.replace(/\r\n?/g, '\n');
  const { bare, ends } = blanked(source);
  const statements = statementsOf(bare, ends);
  // Python counts a tab as up to eight spaces; a file that has both kinds of indentation is not worth telling apart.
  if (!statements || (/^\t/m.test(bare) && /^ /m.test(bare))) return null;
  const { edits, imports, kept } = typesIn({ source, bare, ends, statements });
  const rest = edited(source, [...edits, ...imports.map(({ start, end }) => ({ from: start, to: end, by: '' }))]);
  const used = namesIn(rest);
  const needed = imports.map(statement => ({
    from: statement.start,
    to: statement.end,
    by: usedImport(statement.text, used, kept),
  }));
  return behaviorText(edited(source, [...edits, ...needed]), path);
}

/** @param {string} source @param {Edit[]} edits none inside another */
function edited(source, edits) {
  let out = '';
  let at = 0;
  for (const { from, to, by } of edits.sort((a, b) => a.from - b.from || a.to - b.to)) {
    out += source.slice(at, from) + by;
    at = to;
  }
  return out + source.slice(at);
}

/**
 * The edits that leave a file's types out, the import statements that may be there for them, and whether an annotation was kept
 * since something may read it.
 * @param {{ source: string, bare: string, ends: Map<number, number>, statements: Statement[] }} file
 */
function typesIn({ source, bare, ends, statements }) {
  /** @type {Edit[]} */
  const edits = [];
  const imports = [];
  let kept = false;
  // The classes and functions around a statement. mode is what becomes of an annotation in the body of a class: drop it, keep
  // only that there is one (name), or keep it. read says that a decorator may read the types of its functions.
  /** @type {{ index: number, indent: number, mode: 'drop' | 'name' | 'keep', isClass: boolean, read: boolean }[]} */
  const scopes = [];
  /** @type {Statement[]} */
  let decorators = [];
  const afterBlock = index => {
    let next = index + 1;
    while (next < statements.length && statements[next].indent > statements[index].indent) next++;
    return next;
  };
  const startOf = index => statements[index]?.start ?? source.length;
  const flagSet = FLAG_SET.test(bare);

  for (let index = 0; index < statements.length; index++) {
    const statement = statements[index];
    const { start, end, text } = statement;
    while (scopes.length && statement.indent <= scopes[scopes.length - 1].indent) scopes.pop();
    const scope = scopes.at(-1);
    if (/^[ \t]*@/.test(text)) {
      decorators.push(statement);
      continue;
    }
    const own = decorators.map(decorator => decorator.text.trim());
    const first = decorators[0]?.start ?? start;
    decorators = [];

    const def = DEF.exec(text);
    if (def) {
      if (own.some(decorator => OVERLOAD.test(decorator))) {
        const next = afterBlock(index);
        let described = next;
        while (/^[ \t]*@/.test(statements[described]?.text ?? '')) described++;
        const target = statements[described];
        if (target?.indent === statement.indent && DEF.exec(target.text)?.[1] === def[1]) {
          edits.push({ from: first, to: startOf(next), by: '' });
          index = next - 1;
          continue;
        }
      }
      const read = own.some(decorator => !PLAIN_DECORATOR.test(decorator)) || (scope?.isClass === true && scope.read);
      const header = read ? null : headerTypes(bare, ends, start + def[0].length, end);
      if (header) edits.push(...header.edits);
      if (header?.kept !== false) kept = true;
      scopes.push({ index, indent: statement.indent, mode: 'drop', isClass: false, read: false });
      continue;
    }
    if (CLASS.test(text)) {
      const fields = own.filter(decorator => FIELDS_DECORATOR.test(decorator));
      const unknown = own.some(decorator => !fields.includes(decorator) && !PLAIN_DECORATOR.test(decorator));
      const bases = basesOf(bare, ends, start, end);
      const mode =
        unknown || bases.some(base => !PLAIN_BASE.test(base) && !FIELDS_BASE.test(base))
          ? 'keep'
          : fields.length || bases.some(base => FIELDS_BASE.test(base))
            ? 'name'
            : 'drop';
      scopes.push({
        index,
        indent: statement.indent,
        mode,
        isClass: true,
        read: unknown || (scope?.isClass === true && scope.read),
      });
      continue;
    }
    if (CHECKING.test(text) && !flagSet) {
      const next = afterBlock(index);
      const other = statements[next];
      if (other?.indent !== statement.indent || !/^[ \t]*(?:else|elif)\b/.test(other.text)) {
        edits.push({ from: start, to: startOf(next), by: '' });
        index = next - 1;
      }
      continue;
    }
    if (FROM.test(text) || IMPORT.test(text)) {
      imports.push(statement);
      continue;
    }
    if (text.includes(';')) continue;
    const annotated = ANNOTATED.exec(text);
    if (annotated) {
      const colon = start + annotated[0].length - 1;
      const equals = assignment(bare, ends, colon + 1, end);
      const typeEnd = equals < 0 ? end : equals;
      const simple = !annotated[1].includes('.');
      const mode = scope?.isClass && simple ? scope.mode : 'drop';
      if (
        mode === 'keep' ||
        RUNS.test(bare.slice(colon + 1, typeEnd)) ||
        (mode === 'name' && FIELD_TYPE.test(source.slice(colon, typeEnd)))
      ) {
        kept = true;
        continue;
      }
      if (mode === 'name') edits.push({ from: colon + 1, to: typeEnd, by: '' });
      else if (equals >= 0) edits.push({ from: colon, to: equals, by: '' });
      else if (!scope || scope.isClass || !simple || assigns(bodyOf(scope.index), annotated[1]))
        edits.push({ from: start, to: end, by: '' });
      if (equals >= 0) edits.push(...bracketed(bare, ends, equals + 1, end));
      continue;
    }
    const assigned = ASSIGNED.exec(text);
    if (assigned) edits.push(...bracketed(bare, ends, start + assigned[0].length, end));
  }
  return { edits, imports, kept };

  function bodyOf(index) {
    return bare.slice(statements[index].end, startOf(afterBlock(index)));
  }
}

/** Whether a function's body gives a name a value, so that the name is local to it without an annotation too. */
function assigns(body, name) {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_.])${name}[ \\t]*(?:=(?!=)|:[^\\n=]*=|,[^\\n]*=)|\\b(?:for|as)[ \\t]+\\(?[^\\n:]*(?<![\\p{L}\\p{N}_.])${name}(?![\\p{L}\\p{N}_])`,
    'u',
  ).test(body);
}

/** The offset of the = that gives a value, or -1. */
function assignment(bare, ends, from, to) {
  for (const i of outside(bare, ends, from, to))
    if (bare[i] === '=' && bare[i + 1] !== '=' && !'=!<>:'.includes(bare[i - 1])) return i;
  return -1;
}

/** The edits that put brackets around a value without any: a formatter adds them when a type makes the line too long.
 * @returns {Edit[]} */
function bracketed(bare, ends, from, to) {
  const value = bare.slice(from, to);
  const first = from + value.length - value.trimStart().length;
  const last = from + value.trimEnd().length;
  if (first >= last) return [];
  if (bare[first] === '(')
    for (const i of outside(bare, ends, first, last)) if (bare[i] === ')') return i === last - 1 ? [] : wrap();
  return wrap();
  function wrap() {
    return [
      { from: first, to: first, by: '(' },
      { from: last, to: last, by: ')' },
    ];
  }
}

/** The edits that leave out the types of a function's parameters and result, and a comma after the last parameter, and whether
 * one of the types stays. */
function headerTypes(bare, ends, from, to) {
  let open = -1;
  let close = -1;
  let colon = -1;
  let arrow = -1;
  for (const i of outside(bare, ends, from, to)) {
    if (open < 0 && bare[i] === '(') open = i;
    else if (close < 0 && open >= 0 && bare[i] === ')') close = i;
    else if (close >= 0 && arrow < 0 && bare.startsWith('->', i)) arrow = i;
    else if (close >= 0 && bare[i] === ':') {
      colon = i;
      break;
    }
  }
  if (colon < 0) return { edits: [], kept: true };
  /** @type {Edit[]} */
  const edits = [];
  let kept = false;
  const type = (start, end) => {
    if (RUNS.test(bare.slice(start + 1, end))) kept = true;
    else edits.push({ from: start, to: end, by: '' });
  };
  // Where the current parameter starts, its type, and its default. A lambda has commas and a colon of its own.
  let start = open + 1;
  let typed = -1;
  let equals = -1;
  let lambdas = 0;
  for (const i of [...outside(bare, ends, start, close), close]) {
    if (/^lambda\b/.test(bare.slice(i, i + 7)) && !/[\p{L}\p{N}_.]/u.test(bare[i - 1])) lambdas++;
    else if (bare[i] === ':' && lambdas) lambdas--;
    else if (bare[i] === ':' && typed < 0 && equals < 0) typed = i;
    else if (bare[i] === '=' && equals < 0 && !lambdas) equals = i;
    else if (i === close || (bare[i] === ',' && !lambdas)) {
      if (typed >= 0) type(typed, equals < 0 ? i : equals);
      else if (i === close && start > open + 1 && !bare.slice(start, i).trim())
        edits.push({ from: start - 1, to: start, by: '' });
      start = i + 1;
      typed = equals = -1;
    }
  }
  if (arrow >= 0) type(arrow, colon);
  return { edits, kept };
}

/** What a class statement names in brackets: its bases and keywords. */
function basesOf(bare, ends, from, to) {
  const at = [...outside(bare, ends, from, to)];
  const colon = at.find(i => bare[i] === ':') ?? to;
  const open = at.find(i => bare[i] === '(' && i < colon);
  if (open === undefined) return [];
  const close = at.find(i => bare[i] === ')') ?? to;
  const out = [];
  let start = open + 1;
  for (const i of [...outside(bare, ends, start, close)].filter(i => bare[i] === ',').concat(close)) {
    out.push(bare.slice(start, i).trim());
    start = i + 1;
  }
  return out.filter(Boolean);
}

/** The names that a text uses in its code, in f-strings, and in strings that are a name, as those of __all__ are. */
function namesIn(source) {
  const { bare, ends } = blanked(source);
  const word = new RegExp(NAME, 'gu');
  const names = new Set(bare.match(word));
  for (const [from, end] of ends) {
    const string = source.slice(from, end);
    const formatted = /(?:^|[^\p{L}\p{N}_])[rR]?[fFtT][rR]?$/u.test(source.slice(Math.max(0, from - 3), from));
    if (formatted || /^(["'])[\p{L}\p{N}_.]+\1$/u.test(string))
      for (const name of string.match(word) ?? []) names.add(name);
  }
  return names;
}

/** An import statement with those of its type names that the code uses, or that are there for others: X as X. The switch that
 * keeps annotations as text goes too, unless one was kept, since what reads that one then reads something else. */
function usedImport(statement, used, kept) {
  const items = list =>
    list
      .replace(/[()\\]/g, ' ')
      .split(',')
      .map(item => item.trim().split(/\s+/))
      .filter(([name]) => name);
  const from = FROM.exec(statement);
  if (from) {
    const [, indent, module, list] = from;
    const names = items(list).filter(([name, , alias]) =>
      module === '__future__' ? kept || name !== 'annotations' : alias === name || used.has(alias ?? name),
    );
    const written = names.map(item => item.join(' ')).sort();
    return names.length ? `${indent}from ${module} import ${written.join(', ')}` : '';
  }
  const [, indent = '', list = ''] = IMPORT.exec(statement) ?? [];
  const modules = items(list).filter(
    ([name, , alias]) => !TYPE_IMPORT.test(name) || used.has(alias ?? name.split('.')[0]),
  );
  return modules.length ? `${indent}import ${modules.map(item => item.join(' ')).join(', ')}` : '';
}
