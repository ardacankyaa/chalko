// Whether two versions of a Python file differ in types alone: in annotations, in imports under `if TYPE_CHECKING:`, and in names
// imported from typing for an annotation. Python acts on none of them by itself, so such a change is no behavior.
//
// A wrong yes hides a change without a test, and a wrong no only asks for a test too many. So the text that is compared loses a
// type only where the file shows that the program cannot feel it, and keeps all else, in its order. The file has to show three
// things. The value: where Python evaluates a type as it loads the file, every name in it has one by then, whatever branch ran, and
// the type is of a form that cannot raise. The names: the annotation makes none local to a function, nor takes one from a function
// around it. The readers: the classes and decorators around it are known, by where the file imports them from, to leave it alone.
// What the rest of the project does with the file is for feltElsewhere.
import { behaviorText, blankPython, withoutDocstrings } from './behavior.mjs';

// The time grows with the square of the size: about a second at this one.
const MAX_BYTES = 256 * 1024;
const isPython = path => /\.py$/i.test(path);
const words = text => new Set(text.trim().split(/\s+/));

const NAME = '[\\p{L}_][\\p{L}\\p{N}_]*';
const WORD = new RegExp(NAME, 'gu');
const WORD_AT_START = new RegExp(`^[\\s*]*(${NAME})`, 'u');
const DOTTED = `${NAME}(?:[ \\t]*\\.[ \\t]*${NAME})*`;
const KEYWORDS =
  words(`and as assert async await break class continue def del elif else except finally for from global if import in
  is lambda nonlocal not or pass raise return try while with yield`);
const NO_NAME = new Set([...KEYWORDS, 'None', 'True', 'False']);
const BUILTINS =
  words(`None True False object int str bytes bool float complex list dict set frozenset tuple type range slice
  bytearray memoryview property staticmethod classmethod BaseException Exception ArithmeticError AssertionError AttributeError
  ConnectionError EOFError FileExistsError FileNotFoundError ImportError IndexError KeyError LookupError MemoryError
  ModuleNotFoundError NameError NotImplementedError OSError OverflowError PermissionError RecursionError RuntimeError SyntaxError
  TimeoutError TypeError UnicodeError ValueError ZeroDivisionError Warning DeprecationWarning FutureWarning ImportWarning
  PendingDeprecationWarning ResourceWarning RuntimeWarning SyntaxWarning UserWarning`);

// What these modules have in every Python since 3.9, so that importing it can neither fail nor do anything else.
const ABSTRACT = `Awaitable Coroutine AsyncIterable AsyncIterator AsyncGenerator Hashable Iterable Iterator Generator Reversible
  Sized Container Callable Collection Set MutableSet Mapping MutableMapping MappingView KeysView ItemsView ValuesView Sequence
  MutableSequence`;
const PLAIN_TYPING = `${ABSTRACT} Any AnyStr Union Optional Literal Type Tuple List Dict FrozenSet DefaultDict OrderedDict Counter
  ChainMap Deque ContextManager AsyncContextManager Text IO TextIO BinaryIO Pattern Match AbstractSet NoReturn NewType
  SupportsInt SupportsFloat SupportsComplex SupportsBytes SupportsIndex SupportsAbs SupportsRound`;
const TYPE_MODULES = {
  typing:
    words(`${PLAIN_TYPING} Annotated ClassVar Final ForwardRef Generic NamedTuple Protocol TypedDict TypeVar TYPE_CHECKING
    cast final get_args get_origin no_type_check overload runtime_checkable`),
  'collections.abc': words(ABSTRACT),
  types:
    words(`TracebackType FrameType CodeType FunctionType LambdaType MethodType ModuleType MappingProxyType SimpleNamespace
    GeneratorType CoroutineType AsyncGeneratorType BuiltinFunctionType GenericAlias`),
};
// Names that typing takes for a type, alone or with brackets.
const PLAIN_TYPES = new Set([
  ...[...BUILTINS].map(name => 'builtins.' + name),
  ...[...words(PLAIN_TYPING)].map(name => 'typing.' + name),
  ...[...words(ABSTRACT)].map(name => 'collections.abc.' + name),
]);

// Those that can stand in the brackets of another type and beside |.
const isInnerType = origin =>
  (PLAIN_TYPES.has(origin) && !/^(?:builtins\.(?:True|False)|typing\.(?:Union|Optional|Literal))$/.test(origin)) ||
  (origin.startsWith('types.') && isTypeName(origin));
const isTypeName = origin => {
  const at = origin.lastIndexOf('.');
  return (
    Object.hasOwn(TYPE_MODULES, origin.slice(0, at)) && TYPE_MODULES[origin.slice(0, at)].has(origin.slice(at + 1))
  );
};
// How many types a name of typing takes in its brackets, 0 for any number.
const TAKES = Object.fromEntries(
  /** @type {[number, string][]} */ ([
    [0, 'Union Tuple'],
    [
      1,
      `Optional Type List Set FrozenSet Deque Counter ClassVar Final AbstractSet Awaitable AsyncIterable AsyncIterator Iterable
        Iterator Reversible Container Collection MutableSet KeysView ValuesView Sequence MutableSequence IO Pattern Match
        ContextManager AsyncContextManager`,
    ],
    [2, 'Dict DefaultDict OrderedDict ChainMap Mapping MutableMapping ItemsView AsyncGenerator'],
    [3, 'Coroutine Generator'],
  ]).flatMap(([count, names]) => [...words(names)].map(name => [name, count])),
);

// Decorators that do not read the types of what they decorate, those that are called with a value among them.
const PLAIN_DECORATORS =
  words(`builtins.staticmethod builtins.classmethod builtins.property typing.final typing.override
  typing.overload typing.runtime_checkable abc.abstractmethod functools.total_ordering functools.cached_property functools.cache
  functools.lru_cache functools.lru_cache() functools.wraps() contextlib.contextmanager contextlib.asynccontextmanager`);
// These make fields of the annotations in a class, and read none of its functions'.
const FIELDS_DECORATORS = words('dataclasses.dataclass dataclasses.dataclass() typing.runtime_checkable');
const FIELDS_BASES = words('typing.NamedTuple typing.TypedDict typing.Protocol');
// Those that give back the class they are put on. functools.cache makes another thing of it.
const CLASS_DECORATORS = new Set([...FIELDS_DECORATORS, ...words('typing.final functools.total_ordering')]);
const PLAIN_BASES = new Set([
  ...words('builtins.object typing.Generic abc.ABC'),
  ...[...BUILTINS].filter(name => /(?:Exception|Error|Warning)$/.test(name)).map(name => 'builtins.' + name),
]);

const STATEMENT_IMPORT = /^[ \t]*(?:from|import)\b/;
const IMPORTED = `${DOTTED}(?:\\s+as\\s+${NAME})?`;
const IMPORTS = `${IMPORTED}(?:\\s*,\\s*${IMPORTED})*`;
const FROM = new RegExp(
  `^([ \\t]*)from[ \\t]+(\\.*[ \\t]*(?:${DOTTED})?)[ \\t]+import\\b(?:[ \\t]+(\\*|${IMPORTS})|[ \\t]*\\(\\s*(${IMPORTS})\\s*,?\\s*\\))\\s*$`,
  'u',
);
const IMPORT = new RegExp(`^([ \\t]*)import[ \\t]+(${IMPORTS})\\s*$`, 'u');
const DEF = new RegExp(`^[ \\t]*(?:async[ \\t]+)?def[ \\t]+(${NAME})`, 'u');
const CLASS = new RegExp(`^[ \\t]*class[ \\t]+(${NAME})`, 'u');
const ANNOTATED = new RegExp(`^[ \\t]*(${NAME})((?:[ \\t]*\\.[ \\t]*${NAME})*)[ \\t]*:(?!=)`, 'u');
const CHECKING = new RegExp(`^[ \\t]*if[ \\t]+(${DOTTED})[ \\t]*:\\s*$`, 'u');
const SUITE = /^[ \t]*(?:if|elif|else|for|while|try|except|finally|with|async|case)\b/;
/** Whether a line has more than one statement: a; b, or if a: b. A block of nothing but ... or pass is none. */
const isCrowded = text =>
  text.includes(';') || ((SUITE.test(text) || CLASS.test(text)) && !/:\s*(?:\.\.\.\s*|pass\s*)?$/.test(text));
const ELSE = /^[ \t]*(?:else|elif)\b/;

// What reads annotations: the functions and attributes that give them, and libraries that do so for undecorated code too, or that
// compile by them.
const READS = new RegExp(
  '\\b(?:__annotations__|__annotate__|__signature__|__args__|get_args|annotationlib|get_type_hints|get_annotations|get_overloads|getfullargspec|pydoc)\\b' +
    '|\\.[ \\t]*TYPE_CHECKING[ \\t]*=(?!=)|["\'](?:typing\\.)?TYPE_CHECKING["\']' +
    '|\\.(?:return_)?annotation\\b|\\btorch\\.jit\\b' +
    '|^[ \\t]*(?:from|import)[ \\t]+(?:[^#\\n]*[ \\t,])?(?:' +
    'pydantic\\w*|fastapi\\w*|typer|sqlalchemy|sqlmodel|beartype|typeguard|msgspec|cattrs?|marshmallow_dataclass|dacite|mashumaro' +
    '|serde|dataclasses_json|strawberry|ninja\\w*|litestar|starlite|blacksheep|injector|punq|lagom|wireup|dishka' +
    '|dependency_injector|plum|multimethod|ovld|jsonargparse|simple_parsing|tap|tyro|cyclopts|clize|defopt|discord|nextcord' +
    '|disnake|interactions|mcp|fastmcp|langchain\\w*|langgraph|pandera|jaxtyping|polyfactory|mypyc|[cC]ython' +
    // These make a tool for a language model, a command or a service of a plain function they are given.
    '|ollama|google[ \\t]*\\.[ \\t]*(?:genai|generativeai|adk)|vertexai|smolagents|autogen\\w*|agent_framework|llama_index|crewai|agno' +
    '|dspy|semantic_kernel|haystack|strands|litellm|gradio|argh|plac|fire|rodi|svcs|fast_depends|aioinject' +
    ')\\b' +
    '|^[ \\t]*from[ \\t]+google[ \\t]+import\\b[^#\\n]*\\b(?:genai|generativeai|adk)\\b' +
    // Of the OpenAI Agents SDK and of transformers only this reads them; agents is a common name for a folder of a project.
    '|\\bfunction_tool\\b|\\bget_json_schema\\b|\\bapply_chat_template\\b',
  'mu',
);
const DISPATCHES = /(?<!@[\w. \t]*)\.\s*register\b|@[\w. \t]*\.[ \t]*register[ \t]*(?:#[^\n]*)?\n\s*(?:#[^\n]*\n\s*)*@/;
// A dataclass without a constructor of its own has in its docstring the types of the one it inherits.
const INHERITS = /\bmake_dataclass\b|\bdataclass\s*\([^)]*(?:\binit\s*=|\*\*)/;
const COMPILES = /\b(?:mypyc|cython)\b/i;

// Code that can find an imported name without writing it as code.
const COMPILES_TEXT = /\b(?:eval|exec)\b|(?<![.\w])compile\b/;
const LOOKS_UP = /\b(?:eval|exec|globals)\b|\b(?:vars|dir|locals)[ \t]*\(\s*\)/;

const importsInspect = bare => /\b(?:from|import)\b[^\n]*\binspect\b/.test(bare);
/** Whether code asks which modules are loaded. A file's own entry, sys.modules[__name__], tells nothing of the others. */
const seesModules = bare =>
  /\bsys\b/.test(bare) && /\.\s*modules\b(?!\s*\[\s*__name__\s*\])|\bimport\b[^\n]*\bmodules\b/.test(bare);

/** Whether a file of a project, Python or pyproject.toml, names something that reads annotations while the program runs, or that
 * runs what is only for type checkers. */
function readsTypes(text, path) {
  if (!isPython(path)) return COMPILES.test(text);
  if (READS.test(text)) return true;
  // A docstring can have these words too.
  const { bare } = blankPython(text);
  if (/(?<!\bdef[ \t]+)(?<![.\w])help[ \t]*\(/.test(bare)) return true;
  if (/\binspect\s*\.\s*[sS]ignature\b/.test(text) || (importsInspect(bare) && /\b[sS]ignature\b/.test(text)))
    return true;
  // Used as a value, or by another name, it can make a dataclass of a class this takes for a plain one.
  const imported = /\bimport\b[ \t]*(?:\([^)]*\)|[^\n]*)/g;
  return (
    /\bdataclass\s+as\b/.test(bare) ||
    /\bdataclass\b/.test(bare.replace(imported, '').replace(/@[ \t]*(?:\w+\.)*dataclass\b/g, ''))
  );
}

// Among the names of typeChange: an import that loads collections.abc came or went.
const ABC = 'collections.abc';

/** Whether a Python file may take a name from another module of the project than the one the name comes from: by an import, as an
 * attribute, in a text such as the target of a mock or a name given to getattr, or with a star. */
function takesName(text, name) {
  if (new RegExp(`(["'])${name}\\1`, 'u').test(text)) return true;
  const type = /^(?:typing|typing_extensions|collections(?:\.abc)?|types)$/;
  const code = blankPython(text).bare;
  // Any import of these modules loads collections.abc, which a file that imports collections alone may count on.
  if (name === ABC) {
    const own =
      /^(?:import[ \t]+[^\n]*\bcollections\.abc\b|from[ \t]+collections(?:\.abc[ \t]+import\b|[ \t]+import[^\n]*\babc\b))/m;
    const uses = blanked(text).bare.replace(/^[ \t]*(?:from|import)\b[^\n]*/gm, line => ' '.repeat(line.length));
    const use = Math.min(
      ...[...uses.matchAll(/\.\s*abc\b/g)].map(({ index }) => index),
      ...[...text.matchAll(/["']abc["']/g)].map(({ index }) => index),
    );
    // Its own import counts from where it stands, and only when nothing decides whether it runs.
    return /\bcollections\b/.test(code) && use < (own.exec(code)?.index ?? Infinity);
  }
  // The names that stand for a module of types here: by import typing as t, and unless import cart as types says otherwise.
  const modules = new Set(['typing', 'typing_extensions', 'abc', 'types', 'collections']);
  const others = new Set();
  for (const [, module, list] of text.matchAll(
    /\bfrom[ \t]+([\w. \t]+?)[ \t]+import\b[ \t]*(\([^)]*\)|(?:[^\n\\]|\\[^])*)/g,
  )) {
    if (type.test(module) || module === '__future__') continue;
    const names = list.match(WORD) ?? [];
    if (/^\s*\*/.test(list) || names.includes(name)) return true;
    for (const one of names) others.add(one);
  }
  for (const [, list] of code.matchAll(/(?<!\bfrom\b[^\n;]*)\bimport[ \t]+([^\n;]+)/g))
    for (const item of list.split(',')) {
      const [module, alias] = item.trim().split(/\s+as\s+/);
      (type.test(module) ? modules : others).add(alias ?? module.split('.')[0]);
    }
  // vars(cart), getattr(cart, some) and cart.__dict__ find a name that this file does not write, and what they are given may be a
  // module under any name, but for the object of a method. sys.modules says whether typing was loaded.
  if (/\b(?:vars|dir|getmembers)[ \t]*\((?!\s*(?:(?:self|cls)\s*)?\))/.test(code)) return true;
  if (/\b(?:getattr|hasattr)[ \t]*\((?!\s*(?:self|cls)\s*,)[^,]*,(?!\s*["']\s*["']?\s*[,)])/.test(code)) return true;
  if (/(?<!\b(?:self|cls)\s*)\.\s*__dict__\b/.test(code) || seesModules(code)) return true;
  // In a string only without a space, as patch("cart.Any") has it: a sentence can end before a word that is such a name too.
  // The name is found first and its owner read back from it, since a search that starts with the owner tries a long word, such as a
  // file kept in a string, from each of its letters.
  const end = `${name}(?![\\p{L}\\p{N}_])`;
  const owners = [
    ...[...text.matchAll(new RegExp(`\\.${end}`, 'gu'))].map(({ index }) => wordBefore(text, index)),
    ...[...code.matchAll(new RegExp(`\\.\\s*${end}`, 'gu'))].map(({ index }) => wordBefore(code, index, /\s/)),
  ];
  return owners.some(owner => !modules.has(owner) || others.has(owner));
}

/** The word that ends at at, or before the characters of space there. */
function wordBefore(text, at, space = /$^/) {
  let end = at;
  while (end > 0 && space.test(text[end - 1])) end--;
  let start = end;
  while (start > 0 && /\w/.test(text[start - 1])) start--;
  return text.slice(start, end);
}

/** Whether a file can stand for a module of types in an import: it has the name of one, and is in no package. */
function shadows(path, sources) {
  const at = /^(.*\/)?(?:typing|typing_extensions|types|collections|collections\/__init__)\.py$/i.exec(path);
  return at !== null && !sources.has((at[1] ?? '') + '__init__.py');
}

/**
 * Whether the rest of a project may feel a change to the types of one of its files alone.
 * @param {Map<string, string>} sources the text of each Python file, that one included, and of pyproject.toml
 * @param {string[]} names what typeChange gave
 */
export function feltElsewhere(sources, path, names) {
  const files = [...sources];
  const python = files.filter(([file]) => isPython(file));
  return (
    files.some(([file, text]) => readsTypes(text, file) || shadows(file, sources)) ||
    // inspect may come from another file of the project: compat.inspect.signature, or compat.signature.
    (python.some(([, text]) => importsInspect(blankPython(text).bare)) &&
      python.some(([, text]) => /\.\s*[sS]ignature\s*\(/.test(blankPython(text).bare))) ||
    (python.some(([, text]) => INHERITS.test(text)) &&
      python.some(([, text]) => /\.\s*__doc__\b|\bgetdoc\b/.test(text))) ||
    // show.register(one) takes the class to dispatch on from the annotation in one, under any name that show.register is given, and
    // each can be in a file of its own. As a decorator it is one Chalko does not know, but
    // under it another, such as functools.wraps, may bring the annotations of a function elsewhere.
    (python.some(([, text]) => /\bsingledispatch(?:method)?\b/.test(text)) &&
      python.some(([, text]) => DISPATCHES.test(text))) ||
    python.some(([file, text]) => file !== path && names.some(name => takesName(text, name)))
  );
}

/**
 * What a change to the types of a Python file alone comes with, docstrings that nothing reads aside: names holds the names
 * imported from a module of types that the file no longer has or has now, which another file may take from it. Null when more
 * than types changed, or may have.
 * @returns {{ names: string[] } | null}
 */
export function typeChange(before, now, path) {
  const [old, current] = [withoutTypes(before, path), withoutTypes(now, path)];
  if (!old || !current || old.code !== current.code) return null;
  const names = [...new Set([...old.dropped, ...current.dropped].map(({ name }) => name))];
  return { names: names.filter(name => old.placed(name) !== current.placed(name)) };
}

/** @typedef {{ start: number, end: number, indent: number, text: string, parent: number }} Statement a statement, or the header of
 * a block; parent is the index of the class or function it is in, or -1 */
/** @typedef {{ from: number, to: number, by: string }} Edit */
/** @typedef {{ index: number, parent: number, origin: string | null, checking: boolean }} Binding where a name gets a value: from
 * which module, or null for any other value, and whether only type checkers see it */
/** @typedef {{ source: string, bare: string, ends: Map<number, number>, statements: Statement[] }} Source */

/** The text with what is in its comments and strings blanked, the quotes around a string kept, and where each string ends. */
function blanked(source) {
  const { bare, ends } = blankPython(source);
  // An empty comment keeps its mark there, and would pass for a line of code.
  const chars = bare.replaceAll('#', ' ').split('');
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

/** The parts of a stretch of text between its commas, as offsets, the last one left out when it is blank.
 * @returns {[number, number][]} */
function listed(bare, ends, from, to) {
  /** @type {[number, number][]} */
  const out = [];
  let start = from;
  for (const i of [...outside(bare, ends, from, to)].filter(i => bare[i] === ',').concat(to)) {
    if (i < to || bare.slice(start, i).trim()) out.push([start, i]);
    start = i + 1;
  }
  return out;
}

/** The statements of a file, each to the end of its last line, or null when its brackets do not close.
 * @returns {Statement[] | null} */
function statementsOf(bare, ends) {
  /** @type {Statement[]} */
  const out = [];
  /** @type {number[]} */
  const around = [];
  const add = (start, end) => {
    const text = bare.slice(start, end);
    if (!text.trim()) return;
    const indent = /^[ \t]*/.exec(text)?.[0].length ?? 0;
    while (around.length && indent <= out[around[around.length - 1]].indent) around.pop();
    out.push({ start, end, indent, text, parent: around.at(-1) ?? -1 });
    if (DEF.test(text) || CLASS.test(text)) around.push(out.length - 1);
  };
  let start = 0;
  let depth = 0;
  for (let i = 0; i <= bare.length; i++) {
    if (i === bare.length || (bare[i] === '\n' && depth === 0)) {
      add(start, i);
      start = i + 1;
    } else if (ends.has(i)) i = (ends.get(i) ?? i + 1) - 1;
    else if (bare[i] === '\\') i++;
    else if ('([{'.includes(bare[i])) depth++;
    else if (')]}'.includes(bare[i]) && --depth < 0) return null;
  }
  return depth ? null : out;
}

const CONTINUES = {
  elif: /^(?:if|elif)\b/,
  else: /^(?:if|elif|for|async[ \t]+for|while|except)\b/,
  except: /^(?:try|except)\b/,
  finally: /^(?:try|except|else)\b/,
};
/** Whether each statement is where Python allows one: at the depth of its block, a decorator before what it decorates, and an else
 * or except after what it belongs to. A type left out of a place where none can be would hide that the file does not load. */
function wellFormed(statements) {
  /** @type {{ indent: number, last: string, cases: boolean }[]} */
  const blocks = [{ indent: 0, last: '', cases: false }];
  let opens = false;
  let decorates = -1;
  for (const { text, indent } of statements) {
    if (opens) {
      const { indent: outer, last } = blocks[blocks.length - 1];
      if (indent <= outer) return false;
      blocks.push({ indent, last: '', cases: /^match\b/.test(last) });
    }
    while (blocks.length > 1 && indent < blocks[blocks.length - 1].indent) blocks.pop();
    const block = blocks[blocks.length - 1];
    if (indent !== block.indent) return false;
    const line = text.trim();
    if (block.cases && !/^case\b/.test(line)) return false;
    if (decorates >= 0 && (indent !== decorates || !/^(?:@|(?:async[ \t]+)?def\b|class\b)/.test(line))) return false;
    decorates = line.startsWith('@') ? indent : -1;
    const after = CONTINUES[/^(?:elif|else|except|finally)\b/.exec(line)?.[0] ?? ''];
    if (after && !after.test(block.last)) return false;
    block.last = line;
    opens = line.endsWith(':');
  }
  return !opens && decorates < 0;
}

const FORMATTED = /(?:^|[^\p{L}\p{N}_])[rR]?[fFtT][rR]?$/u;
const isFormatted = (source, from) => FORMATTED.test(source.slice(Math.max(0, from - 3), from));
/** Whether each string ends where blankPython says. One without its last quote does not load. And since 3.12 an expression in an f-string can have the quotes of the string itself,
 * which look like its end, inside an open brace. */
function stringsEnd(source, ends) {
  for (const [from, end] of ends) {
    if (!/^("""|'''|["'])(?:[^\\]|\\[^])*?\1$/.test(source.slice(from, end))) return false;
    if (!isFormatted(source, from)) continue;
    let depth = 0;
    for (let i = from; i < end; i++) {
      if (depth === 0 && /^(?:\{\{|\}\})/.test(source.slice(i, i + 2))) i++;
      else if (source[i] === '{') depth++;
      else if (source[i] === '}') depth--;
    }
    if (depth !== 0) return false;
  }
  return true;
}

/** Whether a string is not the first statement of its scope, and so no docstring, but would be without the types before it. */
function movesDocstring(statements) {
  return statements.some(({ text, parent }, index) => {
    const before = statements.slice(parent + 1, index);
    return (
      before.length > 0 &&
      /^[ \t]*[rRuU]?["']/.test(text) &&
      before.every(({ text }) => [STATEMENT_IMPORT, ANNOTATED, CHECKING].some(form => form.test(text)))
    );
  });
}

/** The code of a Python file without its types, and the names of types it imports without use, each with its origin. Null for
 * another file and one this cannot take apart. */
function withoutTypes(text, path) {
  if (!isPython(path) || text.length > MAX_BYTES) return null;
  const whole = text.replace(/\r\n?/g, '\n');
  const original = blanked(whole);
  const lines = statementsOf(original.bare, original.ends);
  if (!lines || !wellFormed(lines) || !stringsEnd(whole, original.ends) || movesDocstring(lines)) return null;
  const source = withoutDocstrings(text) ?? whole;
  const { bare, ends } = blanked(source);
  const statements = statementsOf(bare, ends);
  // Python counts a tab as up to eight spaces; a file that has both kinds of indentation is not worth telling apart.
  if (!statements || (/^\t/m.test(bare) && /^ /m.test(bare))) return null;
  const types = typesIn({ source, bare, ends, statements });
  if (!types) return null;
  const { edits, imports } = types;
  // Code compiled from a text takes the future imports of the file that compiles it.
  const kept = types.kept || COMPILES_TEXT.test(bare);
  const rest = edited(source, [...edits, ...imports.map(({ start, end }) => ({ from: start, to: end, by: '' }))]);
  const used = namesIn(rest);
  const looksUp = LOOKS_UP.test(bare) || seesModules(bare);
  // import collections alone does not load collections.abc, so code that looks for it there, also as getattr(collections, "abc"),
  // may count on an import of typing.
  const abc =
    /\.\s*abc\b/.test(blanked(rest).bare) ||
    (used.has('abc') && imports.some(({ text }) => /^[ \t]*import\b[^]*\bcollections\b/.test(text)));
  /** @type {{ name: string, origin: string, from: number, indent: string }[]} */
  const dropped = [];
  const needed = imports.map(({ start, end, text }) => {
    /** @type {[string, string][]} */
    const unused = [];
    const by = usedImport(text, used, kept, unused, looksUp, abc);
    const indent = /^[ \t]*/.exec(text)?.[0] ?? '';
    for (const [name, origin] of unused) {
      dropped.push({ name, origin, from: start, indent });
      // Any import of these modules loads collections.abc.
      if (/^(?:typing|collections)\b/.test(origin)) dropped.push({ name: ABC, origin: ABC, from: start, indent });
    }
    return { from: start, to: end, by };
  });
  const codeWith = more => {
    const marks = new Map();
    for (const { from, origin, indent } of more) marks.set(from, `${marks.get(from) ?? ''}${indent}import ${origin}\n`);
    return behaviorText(
      edited(source, [...edits, ...needed.map(edit => ({ ...edit, by: (marks.get(edit.from) ?? '') + edit.by }))]),
      path,
    );
  };
  return {
    code: codeWith([]),
    dropped,
    /** The code with the imports that give one name: another file may find that name only where, and when, they run. */
    placed: name => codeWith(dropped.filter(one => one.name === name)),
  };
}

/** @param {string} source @param {Edit[]} edits none inside another */
function edited(source, edits) {
  let out = '';
  let at = 0;
  for (const { from, to, by } of edits.sort((a, b) => a.from - b.from || a.to - b.to)) {
    // Code would be lost with them. The caller takes a file that cannot be read for one that changed.
    if (from < at) throw Error('two edits of the same text');
    out += source.slice(at, from) + by;
    at = to;
  }
  return out + source.slice(at);
}

/** An import statement taken apart, or null for any other text: the module of a `from`, and the names, each with its alias. */
function importOf(text) {
  const from = FROM.exec(text);
  const plain = from ? null : IMPORT.exec(text);
  if (!from && !plain) return null;
  const list = from ? (from[3] ?? from[4]) : (plain?.[2] ?? '');
  const items = list.split(',').map(item => {
    const [name, alias] = item.trim().split(/\s+as\s+/);
    return { name: name.replace(/\s/g, ''), alias };
  });
  // Python takes no keyword for a name, and no dotted name after a from.
  const names = items.flatMap(({ name, alias }) => [...name.split('.'), ...(alias ? [alias] : [])]);
  names.push(...(from?.[2].match(WORD) ?? []));
  if (from && !from[2].trim()) return null;
  if (names.some(name => NO_NAME.has(name)) || (from && items.some(({ name }) => name.includes('.')))) return null;
  return { indent: (from ?? plain)?.[1] ?? '', module: from ? from[2].replace(/\s/g, '') : null, items };
}

const canonical = origin => origin.replace(/^typing_extensions(?=$|\.)/, 'typing');

/**
 * What the names of a file stand for.
 * @param {Source} file
 */
function namesOf({ bare, ends, statements }) {
  /** @type {Map<string, Binding[]>} */
  const bound = new Map();
  let star = false;
  const bind = (name, index, origin) => {
    const all = bound.get(name) ?? bound.set(name, []).get(name);
    all?.push({ index, parent: statements[index].parent, origin, checking: false });
  };
  // Names that may get a value in a way that is not worth telling exactly: such a name stands for nothing known.
  const unclear = new Set();
  const blur = text => {
    for (const name of text.match(WORD) ?? []) unclear.add(name);
  };
  const targets = (from, to, index) => {
    for (const [a, b] of listed(bare, ends, from, to)) {
      const name = bare.slice(a, b).trim().replace(/^\*/, '');
      if (new RegExp(`^${NAME}$`, 'u').test(name)) bind(name, index, null);
      else if (!new RegExp(`^${DOTTED}$`, 'u').test(name)) blur(name);
    }
  };
  statements.forEach(({ start, end, text }, index) => {
    if (STATEMENT_IMPORT.test(text)) {
      const statement = importOf(text);
      if (!statement) return blur(text);
      for (const { name, alias } of statement.items) {
        if (name === '*') star = true;
        else if (statement.module !== null) bind(alias ?? name, index, canonical(statement.module + '.' + name));
        else if (alias) bind(alias, index, canonical(name));
        else bind(name.split('.')[0], index, canonical(name.split('.')[0]));
      }
      return;
    }
    if (isCrowded(text)) blur(text);
    const block = DEF.exec(text) ?? CLASS.exec(text);
    if (block) {
      bind(block[1], index, null);
      if (!DEF.test(text)) return;
      const header = headerTypes({ bare, ends }, start + block[0].length, end);
      return blur(header ? header.names.join(' ') : text);
    }
    const loop = /^[ \t]*(?:async[ \t]+)?for\b/.exec(text);
    const over = loop && /\bin\b/.exec(text);
    if (loop && over) targets(start + loop[0].length, start + over.index, index);
    const annotated = ANNOTATED.exec(text);
    if (annotated && !annotated[0].match(WORD)?.some(name => NO_NAME.has(name))) {
      if (!annotated[2] && assignment(bare, ends, start + annotated[0].length, end) >= 0)
        bind(annotated[1], index, null);
      else unclear.add(annotated[1]);
      return;
    }
    if (KEYWORDS.has(/^[ \t]*([a-z]+)/.exec(text)?.[1] ?? '')) return;
    let from = start;
    for (let to; (to = assignment(bare, ends, from, end)) >= 0; from = to + 1) {
      const augmented = /(?:[-+*/%@&|^]|<<|>>)+$/.exec(bare.slice(from, to));
      targets(from, to - (augmented?.[0].length ?? 0), index);
    }
  });
  for (const [, name] of bare.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_.])(${NAME})\\s*:=`, 'gu'))) unclear.add(name);
  for (const [, list] of bare.matchAll(/\b(?:for\b([^:=]*?))\bin\b/g)) blur(list);
  for (const [, list] of bare.matchAll(/\blambda\b([^:\n]*)/g)) blur(list);
  for (const { text } of statements) {
    if (STATEMENT_IMPORT.test(text)) continue;
    if (/^[ \t]*(?:case|del|type|global|nonlocal)\b/.test(text)) blur(text);
    // with one() as (a, b)
    if (/^[ \t]*(?:async[ \t]+)?with\b/.test(text))
      blur(
        text
          .split(/\bas\b/)
          .slice(1)
          .join(' '),
      );
    for (const [, name] of text.matchAll(new RegExp(`\\bas\\s+\\(?\\s*(${NAME})`, 'gu'))) unclear.add(name);
    for (const [, list] of text.matchAll(/\bimport\b([^;]*)/g)) blur(list);
  }

  const parents = index => {
    const out = [];
    for (let at = statements[index].parent; at >= 0; at = statements[at].parent) out.push(at);
    return out;
  };
  /** Whether a statement runs whenever its scope does: it is in no if, loop or try. */
  const always = index => statements[index].indent === statements[statements[index].parent + 1].indent;
  /** The statement that ends a block. */
  const blockEnd = index => {
    let next = index + 1;
    while (next < statements.length && statements[next].indent > statements[index].indent) next++;
    return next;
  };
  return {
    parents,
    blockEnd,
    /** Whether a statement is in a function, whose names are local when anything in it gives them a value. */
    inFunction: index => parents(index).some(at => DEF.test(statements[at].text)),
    /** What a dotted name stands for, such as typing.Any, or null when that is not certain. */
    origin(name) {
      const [first, ...more] = name.replace(/\s/g, '').split('.');
      const all = bound.get(first);
      if (star || unclear.has(first) || (!all && !BUILTINS.has(first))) return null;
      const origins = new Set(all?.map(({ origin }) => origin) ?? ['builtins.' + first]);
      const [only] = origins;
      return origins.size === 1 && only ? [only, ...more].join('.') : null;
    },
    /** Whether a name has a value when Python runs a statement of a scope, whatever ran before it, for all the file shows. */
    there(name, index) {
      if (unclear.has(name)) return false;
      const all = bound.get(name);
      if (!all) return !star && BUILTINS.has(name);
      const around = parents(index);
      // Python looks in the scope itself, in the functions around it, and in the module. One of those functions is not worth
      // following: a name taken from it is kept with the function inside.
      const scopes = [around[0] ?? -1, ...around.slice(1).filter(at => DEF.test(statements[at].text)), -1];
      const scope = scopes.find(at => all.some(({ parent }) => parent === at));
      return (
        (scope === scopes[0] || scope === -1) &&
        all.some(
          ({ index: at, parent, checking }) =>
            parent === scope && !checking && at < index && !around.includes(at) && always(at),
        )
      );
    },
    /** Whether a name may be one of a function around the function that a statement is in. */
    fromAround(name, index) {
      const functions = parents(index).filter(at => DEF.test(statements[at].text));
      return (
        functions.length > 1 &&
        (unclear.has(name) || bound.get(name)?.some(({ parent }) => functions.slice(1).includes(parent)) === true)
      );
    },
    /** The statements that give a name a value. */
    given: name => bound.get(name) ?? [],
    /** Marks the names of a block as seen by type checkers alone. */
    hide(from, to) {
      for (const all of bound.values()) for (const at of all) if (at.index > from && at.index < to) at.checking = true;
    },
    flagOff: () => {
      const all = bound.get('TYPE_CHECKING') ?? [];
      return (
        all.length > 0 &&
        !unclear.has('TYPE_CHECKING') &&
        all.every(
          ({ index, origin, parent }) =>
            origin === 'typing.TYPE_CHECKING' ||
            (parent === -1 && /^TYPE_CHECKING(?:[ \t]*:[^=]*)?[ \t]*=[ \t]*False[ \t]*$/.test(statements[index].text)),
        )
      );
    },
  };
}

/** @typedef {{ kind: 'name' | 'text' | 'number' | 'dots' | 'or' | 'list' | 'group' | 'of', value: string, parts: Type[] }} Type a
 * type taken apart: `of` is a name and what it has in square brackets */

/**
 * A type taken apart, or null for text that is not in the plain form of one: names, texts, numbers, brackets and |. So a call,
 * which runs, is none, nor is what Python cannot parse.
 * @param {{ source: string, bare: string, ends: Map<number, number> }} file
 * @returns {Type | null}
 */
function typeAt({ source, bare, ends }, from, to) {
  const tokens = [];
  const token = new RegExp(`\\s+|(${DOTTED})|(\\d+)(?![\\w.])|(\\.\\.\\.)|([[\\](),|*-])`, 'uy');
  for (let i = from; i < to;) {
    if (ends.has(i)) {
      const end = ends.get(i) ?? to;
      const quotes = /^(?:"""|'''|["'])/.exec(source.slice(i, end))?.[0].length ?? 1;
      tokens.push('"' + source.slice(i + quotes, end - quotes));
      i = end;
      continue;
    }
    token.lastIndex = i;
    const match = token.exec(bare);
    if (!match || token.lastIndex > to) return null;
    i = token.lastIndex;
    const [, name, number, dots, mark] = match;
    // The prefix of a string. An f-string runs code, and bytes and raw strings are values, as in Literal[b"a"], but no types.
    if (name && ends.has(i)) return null;
    if (name) {
      const parts = name.replace(/\s/g, '').split('.');
      if (parts.some(part => (parts.length > 1 ? NO_NAME : KEYWORDS).has(part))) return null;
      tokens.push(parts.join('.'));
    } else if (number ?? dots ?? mark) tokens.push(number ?? dots ?? mark);
  }
  let at = 0;
  /** @returns {Type[] | null} */
  const list = close => {
    /** @type {Type[]} */
    const parts = [];
    while (tokens[at] !== close) {
      const part = union();
      if (!part) return null;
      parts.push(part);
      if (tokens[at] === ',') at++;
      else if (tokens[at] !== close) return null;
    }
    at++;
    return parts;
  };
  /** @returns {Type | null} */
  const operand = () => {
    const first = tokens[at++] ?? '';
    if (first === '-') return /^\d/.test(tokens[at++] ?? '') ? { kind: 'number', value: '', parts: [] } : null;
    if (/^\d/.test(first)) return { kind: 'number', value: first, parts: [] };
    if (first === '...') return { kind: 'dots', value: '', parts: [] };
    if (first[0] === '"') return { kind: 'text', value: first.slice(1), parts: [] };
    if (first === '(' || first === '[') {
      const parts = list(first === '(' ? ')' : ']');
      if (!parts) return null;
      return first === '(' && parts.length === 1 && tokens[at - 2] !== ','
        ? parts[0]
        : { kind: first === '(' ? 'group' : 'list', value: '', parts };
    }
    if (!/^[\p{L}_]/u.test(first)) return null;
    if (tokens[at] !== '[') return { kind: 'name', value: first, parts: [] };
    at++;
    const parts = list(']');
    if (!parts?.length) return null;
    // Optional[int,] has a tuple of one in it, which is no type.
    const tuple = parts.length === 1 && tokens[at - 2] === ',';
    return { kind: 'of', value: first, parts: tuple ? [{ kind: 'group', value: '', parts }] : parts };
  };
  /** @returns {Type | null} */
  function union() {
    const parts = [operand()];
    while (tokens[at] === '|') {
      at++;
      parts.push(operand());
    }
    const all = parts.filter(part => part !== null);
    if (all.length < parts.length) return null;
    return all.length === 1 ? all[0] : { kind: 'or', value: '', parts: all };
  }
  const type = union();
  return at === tokens.length ? type : null;
}

/** The names in a type. @param {Type} type @returns {string[]} */
const namesOfType = ({ kind, value, parts }) => [
  ...(kind === 'name' || kind === 'of' ? [value] : []),
  ...parts.flatMap(namesOfType),
];

/**
 * The edits that leave a file's types out, the import statements that may be there for them, and whether an annotation was kept.
 * Null for a file with an import from __future__ where Python does not allow it.
 * @param {Source} file
 */
function typesIn(file) {
  const { source, bare, ends, statements } = file;
  /** @type {Edit[]} */
  const edits = [];
  /** @type {Statement[]} */
  const imports = [];
  let kept = false;
  const names = namesOf(file);
  const startOf = index => statements[index]?.start ?? source.length;

  // Blocks that only type checkers read. In a function an import there would still make its name local.
  const checked = new Set();
  statements.forEach(({ text, indent }, index) => {
    const flag = CHECKING.exec(text)?.[1];
    if (!flag || names.inFunction(index)) return;
    const known = flag === 'TYPE_CHECKING' ? names.flagOff() : names.origin(flag) === 'typing.TYPE_CHECKING';
    if (!known || !names.there(flag.split('.')[0].trim(), index)) return;
    const next = names.blockEnd(index);
    names.hide(index, next);
    const other = statements[next];
    if (other?.indent === indent && ELSE.test(other.text)) return;
    const body = statements.slice(index + 1, next);
    // The rest of the project, or a reader, sees none of it, but it has to parse. Only imports are easy to tell.
    if (
      body.length &&
      body.every(line => line.indent === body[0].indent && (/^\s*pass\s*$/.test(line.text) || importOf(line.text)))
    )
      checked.add(index);
  });

  // from __future__ import annotations keeps types from being evaluated, and only at the start of a file is it allowed.
  let deferred = false;
  let leading = true;
  let late = false;
  statements.forEach((statement, index) => {
    const isFuture = importOf(statement.text)?.module === '__future__';
    if (leading && isFuture) {
      if (/\bannotations\b/.test(statement.text)) deferred = true;
    } else if (isFuture) late = true;
    else if (index > 0 || !/^["']|^[rRuU]["']/.test(statement.text)) leading = false;
  });

  if (late) return null;

  // What a function says is not its own. Python lets such a name have no annotation, nor be in one before it says so.
  /** @type {Map<number, Set<string>>} */
  const elsewhere = new Map();
  for (const { text, parent } of statements)
    if (/^[ \t]*(?:global|nonlocal)\b/.test(text))
      elsewhere.set(parent, new Set([...(elsewhere.get(parent) ?? []), ...(text.match(WORD) ?? [])]));
  const declared = (name, index) => elsewhere.get(statements[index].parent)?.has(name) === true;

  // In a class __name is another name, that of the class with it.
  const fixed = (name, index) => !declared(name.split('.')[0], index) && !/(?:^|\.)__(?!.*__$)/.test(name);
  const captured = index => name => names.fromAround(name.split('.')[0], index);

  /** Whether the type in a part of the text can be left out. evaluated says that Python runs it when it loads the file. */
  const plain = (from, to, index, evaluated, parameters = []) => {
    const type = typeAt(file, from, to);
    const good =
      type !== null &&
      namesOfType(type).every(name => fixed(name, index)) &&
      (evaluated ? deferred || loads(type, index, parameters, 'top') : !namesOfType(type).some(captured(index)));
    if (!good) kept = true;
    return good;
  };

  /** What a name, or a call of one with nothing after it, stands for, as in PLAIN_DECORATORS, or null. */
  const called = (from, end) => {
    const text = bare.slice(from, end);
    const at = new RegExp(`^[ \\t]*(${DOTTED})[ \\t]*(\\()?`, 'u').exec(text);
    if (!at) return null;
    if (at[2]) {
      const close = [...outside(bare, ends, from + at[0].length - 1, end)].find(i => bare[i] === ')') ?? end;
      if (bare.slice(close + 1, end).trim()) return null;
    } else if (text.slice(at[0].length).trim()) return null;
    const origin = names.origin(at[1]);
    return origin && origin + (at[2] ? '()' : '');
  };
  const decorator = ({ start, end }) => called(bare.indexOf('@', start) + 1, end);
  // The properties of each class: @size.setter is one's own decorator only after @property def size.
  const properties = new Set();

  /** Whether to keep the annotations in a class, whether its bases and decorators are all known, and whether a decorator may read
   * the annotations of its functions. */
  const classes = new Map();
  /** @type {Statement[]} */
  let decorators = [];
  for (let index = 0; index < statements.length; index++) {
    const statement = statements[index];
    const { start, end, text, parent } = statement;
    if (/^[ \t]*@/.test(text)) {
      decorators.push(statement);
      continue;
    }
    const own = decorators;
    decorators = [];
    // An annotation in there is not looked at.
    if (isCrowded(text)) kept = true;
    const around = classes.get(parent);

    const def = DEF.exec(text);
    if (def) {
      const property = parent + ' ' + def[1];
      const accessor = new RegExp(`^[ \\t]*@[ \\t]*${def[1]}\\.(?:setter|getter|deleter)[ \\t]*$`, 'u');
      const known = own.map(line =>
        accessor.test(line.text) && properties.has(property) ? 'property' : decorator(line),
      );
      if (known.includes('builtins.property')) properties.add(property);
      const header = headerTypes(file, start + def[0].length, end);
      // The docstring that a dataclass gets has the types of its constructor.
      const shown = around?.keep && /^__(?:init|new)__$/.test(def[1]);
      const read =
        shown || around?.read || known.some(name => name !== 'property' && !PLAIN_DECORATORS.has(name ?? ''));
      if (!header || read) {
        kept = true;
        continue;
      }
      if (header.comma) edits.push(header.comma);
      for (const [from, to, mark] of header.types)
        if (plain(from, to, index, true, header.parameters)) edits.push({ from: from - mark, to, by: '' });
      continue;
    }
    if (CLASS.test(text)) {
      const known = own.map(decorator);
      const unknown = known.some(name => !CLASS_DECORATORS.has(name ?? ''));
      const bases = basesOf(file, statement).map(base => names.origin(base) ?? '');
      const fields = [...known, ...bases].some(
        name => FIELDS_DECORATORS.has(name ?? '') || FIELDS_BASES.has(name ?? ''),
      );
      const sure = !unknown && bases.every(base => PLAIN_BASES.has(base) || FIELDS_BASES.has(base));
      classes.set(index, { keep: !sure || fields, sure, read: unknown || around?.read === true });
      continue;
    }
    if (checked.has(index)) {
      const next = names.blockEnd(index);
      edits.push({ from: start, to: startOf(next), by: '' });
      index = next - 1;
      continue;
    }
    if (STATEMENT_IMPORT.test(text)) {
      const statement = importOf(text);
      // In a class it makes a member, which a Protocol or an enum counts. In a function it can be what loads typing, at a moment
      // that other code sees, so it stays.
      if (statement && parent < 0) imports.push(statements[index]);
      continue;
    }
    if (text.includes(';')) continue;
    const annotated = ANNOTATED.exec(text);
    if (annotated && !annotated[0].match(WORD)?.some(name => NO_NAME.has(name))) {
      const [, name, more] = annotated;
      const colon = start + annotated[0].length - 1;
      const equals = assignment(bare, ends, colon + 1, end);
      const typeEnd = equals < 0 ? end : equals;
      // Python takes no annotation in a = b = 1.
      const chained = equals >= 0 && assignment(bare, ends, equals + 1, end) >= 0;
      const inFunction = parent >= 0 && !around;
      const type = plain(colon + 1, typeEnd, index, !inFunction);
      if (!type || chained || (around && !more && around.keep) || declared(name, index)) {
        kept = true;
        continue;
      }
      if (equals >= 0) edits.push({ from: colon, to: equals, by: '' });
      else if (more ? inFunction && !/\..*\./.test(more) && takesSelf(name, parent) : harmless(name, index))
        edits.push({ from: start, to: end, by: '' });
    } else if (
      !SUITE.test(text) &&
      !text.trimEnd().endsWith(':') &&
      [...outside(bare, ends, start, end)].some(i => bare[i] === ':')
    )
      // items["price"]: Decimal = 1, or a lambda.
      kept = true;
  }
  return { edits, imports, kept };

  /** Whether an annotation without a value leaves the scope of its name as it is. In a function it makes the name local. */
  function harmless(name, index) {
    return (
      !names.inFunction(index) ||
      names.given(name).some(at => at.index !== index && at.parent === statements[index].parent)
    );
  }
  /** Whether a statement imports collections.abc by that name. */
  function loadsAbc({ index }) {
    return importOf(statements[index].text)?.items.some(({ name }) => name === 'collections.abc') === true;
  }
  /** Whether a name is the object a method is of, and stays that. An annotation of its attribute reads that name, so nothing in the
   * method may take it away; each use there is of an attribute. */
  function takesSelf(name, method) {
    if (!/^(?:self|cls)$/.test(name) || !new RegExp(`^[^(]*\\(\\s*${name}\\s*[,)]`).test(statements[method].text))
      return false;
    const body = bare.slice(statements[method].end, startOf(names.blockEnd(method)));
    return !new RegExp(`(?<![\\p{L}\\p{N}_.])${name}(?![\\p{L}\\p{N}_])(?!\\s*\\.)`, 'u').test(body);
  }
  /** Whether a name stands for a class of the file without anything unknown in it, or for a type variable. | and typing take these,
   * while another value, or a metaclass, can do anything. */
  function isType(name) {
    return names.given(name).every(({ index }) => {
      if (classes.has(index)) return classes.get(index).sure;
      const { start, end } = statements[index];
      const made = /^typing\.(?:TypeVar|NewType)\(\)$/;
      const equals = assignment(bare, ends, start, end);
      return equals >= 0 && made.test(called(equals + 1, end) ?? '');
    });
  }
  /**
   * Whether Python can evaluate a type without an error, for all the file shows. place is where the type is: alone (top), an
   * operand of |, or in the brackets of a name from typing (item), which refuses what is no type.
   * @param {Type} type @param {'top' | 'operand' | 'item'} place @returns {boolean}
   */
  function loads(type, index, parameters, place) {
    const { kind, value, parts } = type;
    const all = (types, where) => types.every(part => loads(part, index, parameters, where));
    if (kind === 'text') {
      if (place === 'operand') return false;
      const { bare, ends } = blanked(value);
      // typing parses a text it is given.
      return (
        place === 'top' || (!/^\s|\n/.test(value) && typeAt({ source: value, bare, ends }, 0, value.length) !== null)
      );
    }
    // None | None is an operation of two values.
    if (kind === 'or') return parts.some(({ value }) => value !== 'None') && all(parts, 'operand');
    if (kind !== 'name' && kind !== 'of') return place === 'top' && all(parts, 'top');
    if (parameters.includes(value)) return kind === 'name';
    const first = value.split('.')[0];
    if (!names.there(first, index)) return false;
    const origin = names.origin(value);
    const known = origin !== null && (PLAIN_TYPES.has(origin) || isTypeName(origin));
    if (value !== first && !known) return false;
    // import collections alone does not load collections.abc.
    if (value !== first && names.origin(first) === 'collections' && !names.given(first).every(loadsAbc)) return false;
    // Optional, Protocol and the like are no types on their own, and typing refuses them inside another.
    if (kind === 'name') return place === 'top' || (origin === null ? isType(first) : isInnerType(origin));
    // Nor does it take ClassVar[int] there.
    if (!known || !origin || (place !== 'top' && !PLAIN_TYPES.has(origin))) return false;
    const name = origin.slice(origin.lastIndexOf('.') + 1);
    if (origin.startsWith('builtins.'))
      return (
        /^(?:list|dict|set|frozenset|tuple|type)$/.test(name) &&
        // typing and | compare what they are given, and so what is in it.
        parts.every(
          part =>
            (place !== 'top' && part.kind === 'dots') ||
            loads(part, index, parameters, place === 'top' ? 'top' : 'item'),
        )
      );
    if (origin === 'typing.Literal')
      return parts.every(({ kind, value }) => /^(?:text|number)$/.test(kind) || /^(?:None|True|False)$/.test(value));
    if (name === 'Callable') {
      const [takes, gives] = parts;
      return (
        parts.length === 2 &&
        (takes.kind === 'dots' || (takes.kind === 'list' && all(takes.parts, 'item'))) &&
        loads(gives, index, parameters, 'item')
      );
    }
    if (origin === 'typing.Tuple' && parts.length === 2 && parts[1].kind === 'dots')
      return loads(parts[0], index, parameters, 'item');
    const takes = Object.hasOwn(TAKES, name) ? TAKES[name] : -1;
    return !origin.startsWith('types.') && (takes === 0 || takes === parts.length) && all(parts, 'item');
  }
}

/** The offset of the = that gives a value, or -1. */
function assignment(bare, ends, from, to) {
  for (const i of outside(bare, ends, from, to))
    if (bare[i] === '=' && bare[i + 1] !== '=' && !'=!<>:'.includes(bare[i - 1])) return i;
  return -1;
}

/**
 * The parts of a function's header: its types, each with the length of the mark before it, a comma after the last parameter, and the
 * names it gives values. Null when they cannot be told.
 * @param {{ bare: string, ends: Map<number, number> }} file
 */
function headerTypes({ bare, ends }, from, to) {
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
  if (colon < 0) return null;
  // Type parameters, as in def first[T](items: list[T]), are names that only the function has. *Ts stands for many types.
  const parameters = [...outside(bare, ends, from, open)].filter(i => /[[\]]/.test(bare[i]));
  const listedNames = parameters.length
    ? listed(bare, ends, parameters[0] + 1, parameters[1]).map(([a, b]) => bare.slice(a, b).trim())
    : [];
  const named = listedNames.map(text => WORD_AT_START.exec(text)?.[1] ?? '');
  /** @type {[number, number, number][]} */
  const types = [];
  let comma = /** @type {Edit | null} */ (null);
  // Where the current parameter starts, its type, and its default. A lambda has commas and a colon of its own.
  let start = open + 1;
  let typed = -1;
  let equals = -1;
  let lambdas = 0;
  const seen = new Set();
  for (const i of [...outside(bare, ends, start, close), close]) {
    if (/^lambda\b/.test(bare.slice(i, i + 7)) && !/[\p{L}\p{N}_.]/u.test(bare[i - 1])) lambdas++;
    else if (bare[i] === ':' && lambdas) lambdas--;
    else if (bare[i] === ':' && typed < 0 && equals < 0) typed = i;
    else if (bare[i] === '=' && equals < 0 && !lambdas) equals = i;
    else if (i === close || (bare[i] === ',' && !lambdas)) {
      const name = bare.slice(start, typed >= 0 ? typed : equals >= 0 ? equals : i).trim();
      seen.add(name.replace(/^\*+/, ''));
      if (typed >= 0) types.push([typed + 1, equals < 0 ? i : equals, 1]);
      if (typed < 0 && equals < 0 && i === close && start > open + 1 && !bare.slice(start, i).trim())
        comma = { from: start - 1, to: start, by: '' };
      start = i + 1;
      typed = equals = -1;
    }
  }
  if (arrow >= 0) types.push([arrow + 2, colon, 2]);
  return {
    types,
    comma,
    names: [...seen, ...named],
    parameters: named.filter((_, i) => !listedNames[i].startsWith('*')),
  };
}

/** What a class statement names in brackets, without what a base has in square ones; a keyword but metaclass=ABCMeta is no name.
 * @param {Source} file @param {Statement} statement */
function basesOf({ bare, ends }, { start, end }) {
  const at = [...outside(bare, ends, start, end)];
  const colon = at.find(i => bare[i] === ':') ?? end;
  const open = at.find(i => bare[i] === '(' && i < colon);
  if (open === undefined) return [];
  const close = at.find(i => bare[i] === ')') ?? end;
  return listed(bare, ends, open + 1, close).map(([from, to]) =>
    bare
      .slice(from, to)
      .trim()
      .replace(/[ \t]*\[[^]*\]$/, ''),
  );
}

/** The names that a text uses in its code, and every word of its strings: one can be a type, a name in __all__ or an expression, and
 * a word that is none of these only keeps an import. */
function namesIn(source) {
  const { bare, ends } = blanked(source);
  const names = new Set(bare.match(WORD));
  for (const [from, end] of ends) for (const name of source.slice(from, end).match(WORD) ?? []) names.add(name);
  return names;
}

/** An import statement with those of its type names that the code uses, or that are there for others: X as X. The ones left out go
 * to unused. The switch that keeps annotations as text goes too, unless one was kept, since what reads that one then reads
 * something else. */
function usedImport(text, used, kept, unused, looksUp, abc) {
  const statement = importOf(text);
  if (!statement) return text;
  const { indent, module, items } = statement;
  const written = ({ name, alias }) => name + (alias ? ' as ' + alias : '');
  const needed = items.filter(({ name, alias }) => {
    const local = alias ?? name.split('.')[0];
    if (module === '__future__') {
      if (kept || looksUp || used.has(local) || name !== 'annotations') return true;
      unused.push([local, '__future__.' + name]);
      return false;
    }
    const plain = module === null ? Object.hasOwn(TYPE_MODULES, name) : TYPE_MODULES[module]?.has(name);
    // The import also loads collections.abc, which import collections alone does not.
    const loads = abc || (module === 'collections.abc' && used.has('collections'));
    if (!plain || loads || alias === name || looksUp || used.has(local)) return true;
    unused.push([local, module === null ? name : canonical(module + '.' + name)]);
    return false;
  });
  if (!needed.length) return '';
  return `${indent}${module === null ? '' : `from ${module} `}import ${needed.map(written).join(', ')}`;
}
