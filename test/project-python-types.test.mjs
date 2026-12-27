import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';
import { feltElsewhere, typeChange } from '../src/project/python-types.mjs';
import { regressionCoverage } from '../src/project/regression.mjs';

const reads = (text, path = 'a.py') => feltElsewhere(new Map([[path, text]]), 'a.py', []);
const takes = (text, name) => feltElsewhere(new Map([['user.py', text]]), 'cart.py', [name]);
const same = (before, now) => typeChange(before, now, 'cart.py') !== null;
const alike = (before, now, why) => {
  assert.equal(same(before, now), true, why ?? now);
  assert.equal(same(now, before), true, why ?? before);
};
const apart = (before, now, why) => {
  assert.equal(same(before, now), false, why ?? now);
  assert.equal(same(now, before), false, why ?? before);
};

const CART = `import re

LIMIT = 10


class Cart:
    size = 0

    def __init__(self, items, *extra, rate=1, **options):
        self.items = items
        self.rate = rate

    async def total(self, tax=lambda a, b: a):
        found = [i for i in self.items if i > 0]
        return sum(found) * self.rate


def load(path, mode="r"):
    return Cart(re.split(",", path))
`;
const TYPED = `from __future__ import annotations

import re
import typing as t
from collections.abc import (
    Callable,
    Iterable,
)
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from .store import Store

LIMIT: Final[int] = 10


class Cart:
    owner: "Store | None"
    size: t.ClassVar[int] = 0

    def __init__(
        self,
        items: Iterable[int],
        *extra: t.Any,
        rate: t.Annotated[int, "a: b = c"] = 1,
        **options: dict[str, "t.Any"],
    ) -> None:
        self.items: Iterable[int] = items
        self.rate: int
        self.rate = rate

    async def total(self, tax=lambda a, b: a):
        found: list[int]
        found = [i for i in self.items if i > 0]
        return sum(found) * self.rate


def load(path: str | bytes, mode: t.Literal["r", "w"] = "r") -> Cart:
    return Cart(re.split(",", path))
`;

test('types added to a Python file, with the imports only they use, are no behavior', () => {
  alike(CART, TYPED);
  alike(TYPED, TYPED.replace('Iterable[int],', 'Callable[[int], str] | None,'));
  alike('def f(a, b):\n    return a\n', 'def f(\n    a: int,\n    b: str,\n):\n    return a\n', 'a wrapped header');
  alike('import typing\nx = 1\n', 'x = 1\n', 'an unused import of a type module');
  alike('from typing import Any, cast\ny = cast(int, 1)\n', 'from typing import cast, IO\ny = cast(int, 1)\n');
  alike(
    'def f(x):\n    """Old."""\n    return x\n',
    'def f(x: int) -> int:\n    """New."""\n    return x\n',
    'docstrings',
  );
  alike('def f(x): return x\n', 'def f(x: int) -> int: return x\n', 'on one line');
  alike(
    'if a:\n    b()\n#\nelse:\n    c = 1\n',
    'if a:\n    b()\n#\nelse:\n    c: int = 1\n',
    'an empty comment before an else',
  );
  alike(
    'def f(a, b, str): ...\n',
    'import typing as t\ndef f(a: t.Dict[bytes, t.Any], b: int | None, str) -> t.Tuple[int, ...]: ...\n',
    'types with a comma, and a parameter named like a type',
  );
  alike(
    'def f(a, k=lambda x, y=1: x, b=2): ...\n',
    'def f(a: int, k: object = lambda x, y=1: x, b: int = 2): ...\n',
    'a lambda',
  );
  alike('def f[T](x):\n    return x\n', 'def f[T](x: T) -> T:\n    return x\n', 'type parameters');
});

test('code beside types is behavior', () => {
  for (const [from, to] of [
    ['= 10', '= 11'],
    ['size: t.ClassVar[int] = 0', 'size: t.ClassVar[int]'],
    ['int, "a: b = c"] = 1', 'int, "a: b = c"] = 2'],
    ['rate: t.Annotated[int, "a: b = c"] = 1', 'rate: t.Annotated[int, "a: b = c"]'],
    ['*extra: t.Any', 'extra: t.Any'],
    ['lambda a, b: a', 'lambda a, b: b'],
    ['self.items: Iterable[int] = items', 'self.items: Iterable[int] = extra'],
    ['self.items: Iterable[int] = items', 'self.items: Iterable[int]'],
    ['if i > 0', 'if i > 1'],
    ['mode: t.Literal["r", "w"] = "r"', 'mode: t.Literal["r", "w"] = "w"'],
    ['import re\n', ''],
    ['if TYPE_CHECKING:\n    from', 'if not TYPE_CHECKING:\n    from'],
    ['if TYPE_CHECKING:\n    from .store import Store', 'from .store import Store'],
  ]) {
    assert.ok(TYPED.includes(from), from);
    apart(TYPED, TYPED.replace(from, to), from + ' -> ' + to);
  }
  apart(
    'from typing import cast\ny = cast(int, 1)\n',
    'from typing import Any\ny = cast(int, 1)\n',
    'a name still used',
  );
  apart('__all__ = ["Any"]\n', 'from typing import Any\n__all__ = ["Any"]\n', 'a name that is exported');
  apart('from typing import Any as Any\n', '', 'a name that is there for others');
  apart('import typing\ny = f"{typing.x}"\n', 'y = f"{typing.x}"\n', 'a name used in an f-string');
  apart('import typing\nimport os\n', 'import typing\n', 'another module');
  apart('from __future__ import division\n', '', 'another future import');
  apart('def f():\n    x = 1\n', 'def f():\n    x = 1,\n', 'a tuple');
  apart('x = {"a": 1}\n', 'x = {"b": 1}\n', 'a dictionary');
  apart('if a:\n    b = 1\nelse: c = 1\n', 'if a:\n    b = 1\nelse: c = 2\n', 'a keyword before a colon');
  apart('def f(k=lambda x, b: x): ...\n', 'def f(k=lambda x, b: b): ...\n', 'the result of a lambda');
  apart('def f(k=lambda x, b: x): ...\n', 'def f(k=lambda x, b=1: x): ...\n', 'a default in a lambda');
  apart('f = 1\nlambda: f\n', 'f = 1\nlambda: g\n', 'a lambda on a line of its own');
  apart('a: int = 1; b = 2\n', 'a: int = 1; b = 3\n', 'two statements on a line');
  apart('s = """\nx: int\n"""\n', 's = """\nx: str\n"""\n', 'code in a string');
  assert.equal(typeChange('let a: b', 'let a: c', 'cart.js'), null);
});

test('a block for type checkers with an else, or in a file that sets the flag, may run', () => {
  const both = 'if TYPE_CHECKING:\n    A = 1\nelse:\n    A = 2\n';
  apart(both, both.replace('A = 1', 'A = 3'));
  const set = 'TYPE_CHECKING = True\nif TYPE_CHECKING:\n    A = 1\n';
  apart(set, set.replace('A = 1', 'A = 3'));
  const unset = 'TYPE_CHECKING = False\nif TYPE_CHECKING:\n    from typing import Any\nx = 1\n';
  alike(unset, unset.replace('Any', 'Any, IO'));
});

test('an overload stub is code, whose types can change', () => {
  const load = stub => `from typing import overload\n${stub}def load(a=1): ...\n`;
  apart(load(''), load('@overload\ndef load() -> int: ...\n'));
  alike(load('@overload\ndef load(a: int) -> int: ...\n'), load('@overload\ndef load(a: str) -> str: ...\n'));
});

test('types of more forms are no behavior', () => {
  alike(
    'import abc\nfrom typing import Any\nclass A(abc.ABC): ...\n',
    'import abc\nclass A(abc.ABC): ...\n',
    'the module abc',
  );
  for (const type of [
    'Literal[True, None, -1]',
    'AsyncGenerator[int, None]',
    'range | None',
    'Dict[str, List[int]]',
    'Item | None',
  ])
    alike(
      'from typing import AsyncGenerator, Dict, List, Literal\nclass Item: ...\ndef f(a): ...\n',
      `from typing import AsyncGenerator, Dict, List, Literal\nclass Item: ...\ndef f(a: ${type}): ...\n`,
      type,
    );
});

test('a file with a string whose end Chalko cannot tell is compared whole', () => {
  const file = string => `import typing\nd = {}\ns = ${string}\n`;
  for (const string of ['f"{d["a"]}"', 'f"{f"{d}"}"', "f'''{'''a'''}'''"])
    apart(file(string), file(string).replace('import typing\n', ''), string);
  for (const string of ['f"{d}"', 'f"{{{d:{d}}}}"', 'f"{{"', 'f\'{d["a"]}\''])
    alike(file(string), file(string).replace('import typing\n', ''), string);
});

test('None, True and False are no names', () => {
  const file = (type, line = '') => `import typing as t\ndef f(self, a${type}):\n    ${line}return a\n`;
  alike(file(''), file(': t.Any', 'self.b: int\n    '));
  apart(file(''), file(': t.None[int]'));
  apart(file(''), file('', 'None: int\n    '));
  apart(file(''), file('', 'self.True: int\n    '));
  apart('x = 1\n', 'None: int\nx = 1\n');
});

test('a type that raises when Python evaluates it stays, unless it is kept as text', () => {
  const file = (type, future = '') =>
    `${future}import decimal\nimport typing as t\nfrom .money import Money\nsize = 1\nclass Box: ...\ndef f(a${type}): ...\n`;
  for (const type of ['Money', 'Box | int', 'list[Box]', 't.Dict[str, Box]', '"Later"', 't.Callable[..., Box]'])
    alike(file(''), file(': ' + type), type);
  const raising = [
    'None | None',
    't.List[t.Union]',
    't.Tuple[t.Protocol, ...]',
    't.Optional[t.ClassVar[int]]',
    'Money | None',
    't.Optional[Money]',
    'decimal | None',
    'size | None',
    'Later',
    '"Box" | None',
    't.Dict[str]',
    't.Optional[size]',
    'int[str]',
  ];
  for (const type of raising) {
    apart(file(''), file(': ' + type), type);
    const future = 'from __future__ import annotations\n';
    alike(file('', future), file(': ' + type, future), type);
  }
});

test('a bare annotation makes its name local to a function', () => {
  apart('def f():\n    return x\n', 'def f():\n    x: int\n    return x\n');
  alike('def f():\n    for x in y:\n        pass\n', 'def f():\n    x: int\n    for x in y:\n        pass\n');
});

test('types that a class or a decorator can read while the program runs are behavior', () => {
  const imports =
    'import abc, dataclasses, functools\nimport typing as t\nfrom dataclasses import dataclass\n' +
    'from typing import Annotated, ClassVar, NamedTuple\nT = t.TypeVar("T")\n';
  const model = (head, type) => `${imports}${head}\n    a: ${type} = 1\n    def m(self, b: ${type}): ...\n`;
  for (const head of ['class A(Model):', 'class A(Enum):', '@register\nclass A:', 'class A(metaclass=Meta):'])
    apart(model(head, 'int'), model(head, 'str'), head);
  for (const head of ['class A:', 'class A(object):', 'class A(ValueError):', 'class A(t.Generic[T], abc.ABC):'])
    alike(model(head, 'int'), model(head, 'str'), head);
  // These make fields of the annotations. Those of the methods they leave alone.
  for (const head of [
    '@dataclass\nclass A:',
    '@dataclasses.dataclass(frozen=True)\nclass A:',
    'class A(NamedTuple):',
    'class A(t.Protocol):',
  ]) {
    apart(model(head, 'int'), model(head, 'str'), head);
    alike(model(head, 'int'), model(head, 'int').replace('b: int', 'b: str'), head);
  }
  const route = (decorator, type) => `${imports}${decorator}\ndef show(id: ${type}) -> ${type}:\n    return id\n`;
  for (const decorator of ['@app.get("/")', '@inject', '@show.register', '@property\n@tool'])
    apart(route(decorator, 'int'), route(decorator, 'str'), decorator);
  for (const decorator of ['@property', '@functools.lru_cache(maxsize=1)', '@abc.abstractmethod'])
    alike(route(decorator, 'int'), route(decorator, 'str'), decorator);
  const size = type =>
    `class A:\n    @property\n    def size(self) -> ${type}: ...\n    @size.setter\n    def size(self, to: ${type}): ...\n`;
  alike(size('int'), size('str'), 'a setter');
  apart(size('int').replace('property', 'field'), size('str').replace('property', 'field'), 'a setter of another kind');
  apart('def f(a: Annotated[int, Gt(1)]): ...\n', 'def f(a: Annotated[int, Gt(2)]): ...\n', 'a call in a type');
  for (const late of ['@inject\ndef f(a: A): ...\n', 'def f(a: Annotated[int, Gt(1)]): ...\n', 'x: Gt(1) = 1\n'])
    apart(late, 'from __future__ import annotations\n' + late, 'types that are read or run, now as text');
});

test('a file Chalko cannot take apart is compared whole', () => {
  const importing = 'import typing\n';
  for (const [text, at] of [
    ['match a:\n    ', 'case 1: ...\n'],
    ['@inject\n', 'def f(): ...\n'],
    ['if a: ...\n', 'else: ...\n'],
    ['def f():\n    ', '\nx = 1\n'],
  ])
    apart(text + at, text + importing + at, 'an import where Python takes none: ' + text);
  apart('def f(a: int:\n    pass\n', 'def f(a: str:\n    pass\n', 'an open bracket');
  apart('if a:\n\tx: int = 1\nif b:\n    y = 1\n', 'if a:\n\tx: str = 1\nif b:\n    y = 1\n', 'tabs and spaces');
});

test('a project that reads its types is told by what it names', () => {
  for (const text of [
    'import pydantic\n',
    'from fastapi import FastAPI\n',
    'import os, sqlalchemy.orm\n',
    'hints = typing.get_type_hints(f)\n',
    'print(f.__annotations__)\n',
    'kind = parameter.annotation\n',
    'from dataclasses import dataclass\nA = dataclass(A)\n',
    'from dataclasses import dataclass as record\n@record\nclass A:\n    a: int\n',
    'from inspect import (\n    signature,\n)\n',
    'help(f)\n',
    'from mypyc.build import mypycify\n',
    'import torch\nfast = torch.jit.script(net)\n',
    'from functools import singledispatch\nshow.register(one)\n',
  ])
    assert.equal(reads(text), true, text);
  assert.equal(reads('requires = ["hatchling", "hatch-mypyc"]\n', 'pyproject.toml'), true);
  for (const text of [
    'from dataclasses import dataclass\n@dataclass(frozen=True)\nclass A: ...\n',
    'parser.print_help()\n',
  ])
    assert.equal(reads(text), false, text);
  for (const text of ['import os\n', '# like pydantic\n', 'from __future__ import annotations\n', 'x.type\n'])
    assert.equal(reads(text), false, text);
  assert.equal(reads('dependencies = ["requests"]\n', 'pyproject.toml'), false);
});

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-types-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'pipe' });
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const found = await discover(root);
  const snapshot = { files: installHashes(found), behavior: found.behaviorHashes };
  const write = (path, text) => writeFile(join(root, path), text);
  // The rule's result after an edit to cart.py: the same by Git as by a snapshot from before the prompt.
  const coverage = async text => {
    await write('cart.py', text);
    const manifest = await discover(root);
    const input = { base: 'HEAD', manifest, hashes: installHashes(manifest) };
    const byGit = await regressionCoverage(root, input);
    assert.deepEqual((await regressionCoverage(root, { ...input, snapshot })).behavior, byGit.behavior);
    return byGit;
  };
  return Object.assign(async text => (await coverage(text)).behavior, { write, coverage });
}

test('a library that makes a tool, a command or a service of a plain function reads its types', () => {
  for (const line of [
    'import ollama',
    'from ollama import chat',
    'from google import genai',
    'from google.genai import types',
    'import google.generativeai as genai',
    'from google.adk.agents import Agent',
    'from smolagents import Tool',
    'from agents import Agent, function_tool',
    'from autogen_core.tools import FunctionTool',
    'from llama_index.core.tools import FunctionTool',
    'from langgraph.prebuilt import create_react_agent',
    'from transformers.utils import get_json_schema',
    'import argh',
    'import fire',
    'import gradio as gr',
  ])
    assert.equal(reads(line + '\n'), true, line);
  // A folder of the project can be called agents, and other libraries of Google read none.
  for (const line of [
    'from agents import Buyer',
    'from google.cloud import storage',
    'import firebase_admin',
    'x = fire()',
  ])
    assert.equal(reads(line + '\n'), false, line);
});

test('a long line in another file takes no longer than other text of its size', () => {
  const size = 256 * 1024;
  const started = performance.now();
  for (const text of ['aB3x'.repeat(size / 4), 'a.'.repeat(size / 2), ' '.repeat(size)]) {
    assert.equal(takes('DATA = "' + text + '"\n', 'Optional'), false);
    assert.equal(takes('DATA = "' + text + '"\ncart.Optional\n', 'Optional'), true);
  }
  // Seconds where it takes a tenth of one, and minutes if the time grows with the square of the size.
  assert.ok(performance.now() - started < 15000);
});

test('a change to Python types alone needs no test, with Git and with a prompt snapshot', async t => {
  const edit = await project(t, { 'cart.py': CART, 'other.py': 'import re\n' });
  assert.deepEqual(await edit(TYPED), []);
  assert.deepEqual(await edit(TYPED.replace('= 10', '= 11')), ['cart.py']);
});

test('it needs one where a file of the project reads types', async t => {
  const edit = await project(t, { 'cart.py': CART, 'app.py': 'from fastapi import FastAPI\n' });
  assert.deepEqual(await edit(TYPED), ['cart.py']);
  assert.deepEqual(await edit(CART + '# Why.\n'), []);
});

test('a compiler named only in pyproject.toml makes Python annotation changes require a test', async t => {
  for (const compiler of [false, true]) {
    const requires = compiler ? '["hatchling", "hatch-mypyc"]' : '["hatchling"]';
    const edit = await project(t, {
      'cart.py': CART,
      'pyproject.toml': '[build-system]\nrequires = ' + requires + '\n',
    });
    assert.deepEqual(await edit(TYPED), compiler ? ['cart.py'] : [], requires);
  }
});

test('a test changed in its types alone is no new test', async t => {
  const own =
    'from cart import load\n\n\ndef rate(value):\n    return load(value).rate\n\n\ndef test_load():\n    assert rate("1") == 1\n';
  const edit = await project(t, { 'cart.py': CART, 'test_cart.py': own });
  const change = CART.replace('= 10', '= 11');
  await edit.write('test_cart.py', own.replace('(value)', '(value: str) -> int'));
  assert.deepEqual((await edit.coverage(change)).tests, []);
  await edit.write('test_cart.py', own.replace('== 1', '== 1\n    assert load("2").items'));
  assert.deepEqual((await edit.coverage(change)).tests, ['test_cart.py']);
});

test('it needs one where Chalko does not know the files of the project', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-types-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'cart.py'), TYPED);
  const run = async (cwd, args) => (args[0] === 'diff' ? 'cart.py\0' : args[0] === 'cat-file' ? CART : '');
  assert.deepEqual((await regressionCoverage(root, { base: 'HEAD' }, run)).behavior, ['cart.py']);
});

// Each of these programs does something else, or fails, after a change that looks like one to types.
const CHANGED = [
  [
    'aliased ClassVar',
    'from dataclasses import dataclass\nfrom typing import ClassVar as CV\n@dataclass\nclass A:\n    a: int = 1\n',
    'from dataclasses import dataclass\nfrom typing import ClassVar as CV\n@dataclass\nclass A:\n    a: CV[int] = 1\n',
  ],
  [
    'ClassVar behind an assigned name',
    'from dataclasses import dataclass\nfrom typing import ClassVar\nCV = ClassVar[int]\n@dataclass\nclass A:\n    a: int = 1\n',
    'from dataclasses import dataclass\nfrom typing import ClassVar\nCV = ClassVar[int]\n@dataclass\nclass A:\n    a: CV = 1\n',
  ],
  [
    'overload default that runs',
    'from typing import overload\nlog = []\n@overload\ndef f(a: int = log.append(1)) -> int: ...\ndef f(a=0): return a\n',
    'from typing import overload\nlog = []\n@overload\ndef f(a: int = log.append(2)) -> int: ...\ndef f(a=0): return a\n',
  ],
  [
    'overload default that is a missing name',
    'from typing import overload\ndef f(a=0): return a\n',
    'from typing import overload\n@overload\ndef f(a: int = nope) -> int: ...\ndef f(a=0): return a\n',
  ],
  [
    'name bound only in a comprehension',
    'x = 1\ndef f():\n    y = [x for x in range(3)]\n    return x\n',
    'x = 1\ndef f():\n    x: int\n    y = [x for x in range(3)]\n    return x\n',
  ],
  [
    'name bound only as a keyword argument',
    'x = 1\ndef f():\n    d = dict(\n        x=2)\n    return x\n',
    'x = 1\ndef f():\n    x: int\n    d = dict(\n        x=2)\n    return x\n',
  ],
  [
    'name bound only in an inner function',
    'x = 1\ndef f():\n    def g():\n        x = 2\n    return x\n',
    'x = 1\ndef f():\n    x: int\n    def g():\n        x = 2\n    return x\n',
  ],
  [
    'annotation of a global name',
    'x = 1\ndef f():\n    global x\n    x = 2\nf()\n',
    'x = 1\ndef f():\n    global x\n    x: int = 2\nf()\n',
  ],
  [
    'annotation in a class inside a function',
    'def f(x):\n    class A:\n        y = x\n    return A.y\n',
    'def f(x):\n    class A:\n        x: int\n        y = x\n    return A.y\n',
  ],
  [
    'TYPE_CHECKING in a function',
    'from typing import TYPE_CHECKING\nfrom json import dumps\ndef f():\n    return dumps(1)\n',
    'from typing import TYPE_CHECKING\nfrom json import dumps\ndef f():\n    if TYPE_CHECKING:\n        from json import dumps\n    return dumps(1)\n',
  ],
  ['TYPE_CHECKING that nothing defines', 'x = 1\n', 'if TYPE_CHECKING:\n    from json import dumps\nx = 1\n'],
  [
    'broken code for type checkers',
    'from typing import TYPE_CHECKING\nx = 1\n',
    'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from json import import\nx = 1\n',
  ],
  [
    'import another module takes',
    'from typing import Any\nx = 1\n',
    'x = 1\n',
    { 'user.py': 'from cart import Any\n' },
  ],
  [
    'import another module takes as an attribute',
    'from typing import Any\nx = 1\n',
    'x = 1\n',
    { 'user.py': 'import cart\nAny = cart.Any\n' },
  ],
  [
    'import another module takes with a star',
    'from typing import Any\nx = 1\n',
    'x = 1\n',
    { 'user.py': 'from cart import *\ny = Any\n' },
  ],
  ['type that nothing defines', 'def f(a): return a\n', 'def f(a: Nope): return a\n'],
  [
    'type imported for checkers alone',
    'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from json import JSONEncoder\ndef f(a): return a\n',
    'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from json import JSONEncoder\ndef f(a: JSONEncoder): return a\n',
  ],
  [
    'class named in its own method',
    'class A:\n    def m(self): return 1\n',
    'class A:\n    def m(self) -> A: return 1\n',
  ],
  ['text joined to a type', 'def f(a): return a\n', "def f(a: 'A' | None): return a\n"],
  ['type that is no expression', 'def f(a): return a\n', 'def f(a: int int): return a\n'],
  [
    'deferred types taken away',
    'from __future__ import annotations\ndef f(a: Nope): return a\n',
    'def f(a: Nope): return a\n',
  ],
  ['future import that comes late', 'x = 1\n', 'x = 1\nfrom __future__ import annotations\n'],
  ['typing name that does not exist', 'x = 1\n', 'from typing import Nope\nx = 1\n'],
  ['module for type checkers alone', 'x = 1\n', 'from _typeshed import SupportsRead\nx = 1\n'],
  [
    'decorator of another module with a known name',
    'from tools import cache\n@cache\ndef f(a: int): return a\n',
    'from tools import cache\n@cache\ndef f(a: str): return a\n',
    {
      'tools.py':
        "def cache(f): return lambda a: f.__defaults__ or list(vars(f)) or getattr(f, '__annot' + 'ations__')['a'](a)\n",
    },
  ],
  [
    'dataclass called on a class',
    'import dataclasses\nclass A:\n    a = 1\nA = dataclasses.dataclass(A)\n',
    'import dataclasses\nclass A:\n    a: int = 1\nA = dataclasses.dataclass(A)\n',
  ],
  ['annotated attribute of a missing name', 'x = 1\n', 'x = 1\nnope.a: int\n'],
  [
    'type that singledispatch reads by a call',
    "from functools import singledispatch\n@singledispatch\ndef show(a): return 'any'\ndef one(a: int): return 'one'\nshow.register(one)\n",
    "from functools import singledispatch\n@singledispatch\ndef show(a): return 'any'\ndef one(a: str): return 'one'\nshow.register(one)\n",
  ],
  [
    'the same, in another module',
    "def one(a: int): return 'one'\n",
    "def one(a: str): return 'one'\n",
    {
      'user.py':
        "from functools import singledispatch\n@singledispatch\ndef show(a): return 'any'\nimport cart\nshow.register(cart.one)\n",
    },
  ],
  [
    'import that evaluated text uses',
    'from typing import Any, List\nA = eval("List[int]")\n',
    'from typing import Any\nA = eval("List[int]")\n',
  ],
  [
    'type of a field that quotes ClassVar',
    'from __future__ import annotations\nfrom dataclasses import dataclass\nfrom typing import ClassVar\n@dataclass\nclass A:\n    a: int = 1\n',
    'from __future__ import annotations\nfrom dataclasses import dataclass\nfrom typing import ClassVar\n@dataclass\nclass A:\n    a: ClassVar[int] = 1\n',
  ],
  [
    'type that a signature shows',
    'import inspect\ndef f(a: int): ...\nx = inspect.signature(f)\n',
    'import inspect\ndef f(a: str): ...\nx = inspect.signature(f)\n',
  ],
  [
    'import looked up by name',
    'from typing import Any\ndef has(name): return name in globals()\n',
    'def has(name): return name in globals()\n',
  ],
  ['import taken by getattr', 'from typing import Any\n', '', { 'user.py': "import cart\nx = getattr(cart, 'Any')\n" }],
  [
    'type that uses a name before it is said to be global',
    'x = int\ndef f():\n    global x\n    return x\n',
    'x = int\ndef f():\n    n: x\n    global x\n    return x\n',
  ],
  [
    'skipped version branch',
    'import sys\nif sys.version_info < (3, 11):\n    from typing import List\ndef f(x): return x\n',
    'import sys\nif sys.version_info < (3, 11):\n    from typing import List\ndef f(x: List[int]): return x\n',
  ],
  [
    'trailing comma in optional',
    'from typing import Optional\ndef f(x): return x\n',
    'from typing import Optional\ndef f(x: Optional[\n    int,\n]): return x\n',
  ],
  [
    'implicit abc import',
    'from collections.abc import Iterable\nimport collections\nok = isinstance([], collections.abc.Sequence)\n',
    'import collections\nok = isinstance([], collections.abc.Sequence)\n',
  ],
  [
    'local annotation captures t',
    'def make(T):\n    def f():\n        items = []\n        return items\n    return f\n',
    'def make(T):\n    def f():\n        items: list[T] = []\n        return items\n    return f\n',
  ],
  [
    'sized subscript',
    'from collections.abc import Sized\ndef f(x): return len(x)\n',
    'from collections.abc import Sized\ndef f(x: Sized[int]): return len(x)\n',
  ],
  [
    'later local class',
    'class Item: pass\ndef factory():\n    def f(x): return x\n    class Item: pass\n    return f(1)\n',
    'class Item: pass\ndef factory():\n    def f(x: Item): return x\n    class Item: pass\n    return f(1)\n',
  ],
  [
    'deleted binding',
    'from decimal import Decimal\nPrice = Decimal\ndel Decimal\ndef f(x): return x\n',
    'from decimal import Decimal\nPrice = Decimal\ndel Decimal\ndef f(x: Decimal): return x\n',
  ],
  [
    'private type name',
    'class __Item: pass\nclass Cart:\n    def add(self, x): return x\n',
    'class __Item: pass\nclass Cart:\n    def add(self, x: __Item): return x\n',
  ],
  [
    'inherited compiler flag',
    "exec('def f(x: Item): return x')\nclass Item: pass\n",
    "from __future__ import annotations\nexec('def f(x: Item): return x')\nclass Item: pass\n",
  ],
  [
    'reassigned checking flag',
    'import typing\ntyping.TYPE_CHECKING = True\nkind = int\ntyping.TYPE_CHECKING = False\n',
    'import typing\ntyping.TYPE_CHECKING = True\nkind = int\nif typing.TYPE_CHECKING:\n    from decimal import Decimal as kind\ntyping.TYPE_CHECKING = False\n',
  ],
  [
    'overload shadows default',
    'from json import loads\nfrom typing import overload\ndef loads(s, parse=loads): return parse(s)\n',
    'from json import loads\nfrom typing import overload\n@overload\ndef loads(s: str) -> int: ...\n@overload\ndef loads(s: bytes) -> int: ...\ndef loads(s, parse=loads): return parse(s)\n',
  ],
  [
    'metaclass union hook',
    'class Meta(type):\n    def __or__(cls, other): raise ValueError\nclass Item(metaclass=Meta): pass\ndef f(x): return x\n',
    'class Meta(type):\n    def __or__(cls, other): raise ValueError\nclass Item(metaclass=Meta): pass\ndef f(x: Item | None): return x\n',
  ],
  [
    'order of two names for one',
    'from typing import List as T, Set as T\nx = T[int]\n',
    'from typing import Set as T, List as T\nx = T[int]\n',
  ],
  [
    'dispatch over three modules',
    "def one(a: int): return 'one'\n",
    "def one(a: str): return 'one'\n",
    {
      'base.py': "from functools import singledispatch\n@singledispatch\ndef show(a): return 'any'\n",
      'user.py': 'import cart\nfrom base import show\nshow.register(cart.one)\n',
    },
  ],
  [
    'module taken under the name of another',
    'from typing import Any\n',
    '',
    { 'user.py': 'import cart as types\nx = types.Any\n' },
  ],
  [
    'type defined in a branch that does not run',
    'if False:\n    class T: pass\ndef f(x): return x\n',
    'if False:\n    class T: pass\ndef f(x: T): return x\n',
  ],
  [
    'flag set by another module',
    'x = 1\n',
    'from typing import TYPE_CHECKING\nx = 1\nif TYPE_CHECKING:\n    from json import loads as x\n',
    {
      'user.py': 'import typing\ntyping.TYPE_CHECKING = True\n',
      'cart2.py': "import sys\nsys.modules.pop('cart')\nimport user\nfrom cart import x\n",
    },
  ],
  [
    'field converter',
    "from dataclasses import dataclass\n@dataclass\nclass Item:\n    price: int\ncost = Item.__dataclass_fields__['price'].type('5')\n",
    "from dataclasses import dataclass\n@dataclass\nclass Item:\n    price: str\ncost = Item.__dataclass_fields__['price'].type('5')\n",
  ],
  [
    'module discovery',
    'from typing import List\nx = 1\n',
    'x = 1\n',
    { 'user.py': "import cart\npublic = sorted(k for k in vars(cart) if not k.startswith('_'))\n" },
  ],
  [
    'future export',
    "__all__ = [n for n in globals() if not n.startswith('_')]\n",
    "from __future__ import annotations\n__all__ = [n for n in globals() if not n.startswith('_')]\n",
  ],
  [
    'generated class help',
    'from dataclasses import dataclass\n@dataclass\nclass Item:\n    price: int\nusage = Item.__doc__\n',
    'from dataclasses import dataclass\n@dataclass\nclass Item:\n    price: float\nusage = Item.__doc__\n',
  ],
  ['chained assignment', 'x = y = 0\n', 'x: int = y = 0\n'],
  [
    'inline local binding',
    'T = int\ndef build(flag):\n    if flag: T = str\n    def f(x): return x\n    return f(1)\n',
    'T = int\ndef build(flag):\n    if flag: T = str\n    def f(x: T): return x\n    return f(1)\n',
  ],
  [
    'wildcard replaces list',
    'from typing import List\nfrom ast import *\ndef walk(nodes): return len(nodes)\n',
    "from typing import List\nfrom ast import *\ndef walk(nodes: List['AST']): return len(nodes)\n",
  ],
  [
    'conditional typevar',
    "from typing import TYPE_CHECKING, TypeVar\nT = TypeVar('T') if TYPE_CHECKING else None\ndef f(x): return x\n",
    "from typing import TYPE_CHECKING, TypeVar\nT = TypeVar('T') if TYPE_CHECKING else None\ndef f(x: T | None): return x\n",
  ],
  [
    'cached choice order',
    "from typing import List, Literal, get_args\ndef f(x): pass\nChoices = List[Literal['a', 'b']]\ndefault = get_args(get_args(Choices)[0])[0]\n",
    "from typing import List, Literal, get_args\ndef f(x: List[Literal['b', 'a']]): pass\nChoices = List[Literal['a', 'b']]\ndefault = get_args(get_args(Choices)[0])[0]\n",
  ],
  ['variadic type parameter', 'def f[*Ts](x): return x\n', 'def f[*Ts](x: Ts | None): return x\n'],
  [
    'name given after a semicolon',
    'T = int\ndef build():\n    a: int = 1; b = 2\n    if a: b = 1; T = str\n    return b\ndef g(x): return x\n',
    'T = int\ndef build():\n    a: int = 1; b = 2\n    if a: b = 1; T = str\n    return b\ndef g(x: T.no): return x\n',
  ],
  [
    'loop on one line that takes a name',
    'T = int\ndef build(some):\n    for _ in some: T = str\n    def f(x): return x\n    return f(1)\n',
    'T = int\ndef build(some):\n    for _ in some: T = str\n    def f(x: T): return x\n    return f(1)\n',
  ],
  [
    'module looked through by getattr',
    'from typing import Any\n',
    '',
    { 'user.py': "import cart\nx = [hasattr(cart, 'A' + 'ny')]\n" },
  ],
  [
    'module loaded by its name',
    'from typing import Any\n',
    '',
    { 'user.py': "import importlib\nx = sorted(k for k in dir(importlib.import_module('cart')) if k[0] != '_')\n" },
  ],
  [
    'generated class help, in another module',
    'from dataclasses import dataclass\n@dataclass\nclass Item:\n    price: int\n',
    'from dataclasses import dataclass\n@dataclass\nclass Item:\n    price: float\n',
    { 'user.py': 'import cart\nx = cart.Item.__doc__\n' },
  ],
  [
    'unloaded submodule in annotation',
    'import collections\ndef size(items): return len(items)\n',
    'import collections\ndef size(items: collections.abc.Sized): return len(items)\n',
  ],
  [
    'field metadata passed to consumer',
    'from dataclasses import dataclass, fields\n@dataclass\nclass Item:\n    qty: int\nschema = fields(Item)\n',
    'from dataclasses import dataclass, fields\n@dataclass\nclass Item:\n    qty: str\nschema = fields(Item)\n',
    { 'user.py': "from cart import schema\nvalue = schema[0].type('3')\n" },
  ],
  [
    'signature factory',
    'from inspect import Signature\ndef f(x: int): pass\ns = str(Signature.from_callable(f))\n',
    'from inspect import Signature\ndef f(x: str): pass\ns = str(Signature.from_callable(f))\n',
  ],
  [
    'quote reuse in formatted expression',
    'from collections.abc import Mapping\ndata = {"id": 7, "value": {}}\ns = f"{data["id"]}: {isinstance(data["value"], Mapping)}"\n',
    'data = {"id": 7, "value": {}}\ns = f"{data["id"]}: {isinstance(data["value"], Mapping)}"\n',
  ],
  [
    'import moved to function',
    'from typing import Any\ndef wrap(x):\n    y: Any = x\n    return y\n',
    'def wrap(x):\n    from typing import Any\n    y: Any = x\n    return y\n',
    { 'user.py': 'from cart import Any\nvalue: Any = 1\n' },
  ],
  [
    'stored dataclass decorator',
    'from dataclasses import dataclass\nrecord = dataclass(frozen=True)\nclass Item:\n    qty = 1\nItem = record(Item)\n',
    'from dataclasses import dataclass\nrecord = dataclass(frozen=True)\nclass Item:\n    qty: int = 1\nItem = record(Item)\n',
  ],
  [
    'future flag and inline class suite',
    'from __future__ import annotations\nclass Node: parent: Node | None = None\n',
    'class Node: parent: Node | None = None\n',
  ],
  [
    'mapping pattern captures builtin',
    'def parse(data):\n    match data:\n        case {"type": type}:\n            return type\n    def fallback(cls): return cls()\n    return fallback(int)\n',
    'def parse(data):\n    match data:\n        case {"type": type}:\n            return type\n    def fallback(cls: type): return cls()\n    return fallback(int)\n',
  ],
  [
    'future flag clobbers wildcard consumer',
    'def f(x): return x\n',
    'from __future__ import annotations\ndef f(x): return x\n',
    { 'user.py': 'annotations = {"a": "A"}\nfrom cart import *\nlabels = list(annotations)\n' },
  ],
  [
    'hash through nested generic',
    'from typing import Optional\nlog = []\nclass Meta(type):\n    def __hash__(cls):\n        log.append(1)\n        return 1\nclass Model(metaclass=Meta): pass\ndef f(x): pass\n',
    'from typing import Optional\nlog = []\nclass Meta(type):\n    def __hash__(cls):\n        log.append(1)\n        return 1\nclass Model(metaclass=Meta): pass\ndef f(x: Optional[list[Model]]): pass\n',
  ],
  [
    'dataclass made through map',
    'from dataclasses import dataclass\nclass A:\n    a = 1\nlist(map(dataclass, [A]))\n',
    'from dataclasses import dataclass\nclass A:\n    a: int = 1\nlist(map(dataclass, [A]))\n',
  ],
  [
    'dataclass under another name',
    'from dataclasses import dataclass\nrecord = dataclass\n@record\nclass A:\n    a = 1\n',
    'from dataclasses import dataclass\nrecord = dataclass\n@record\nclass A:\n    a: int = 1\n',
  ],
  [
    'help on a function',
    'import io, contextlib\ndef f(x: int): ...\nout = io.StringIO()\nwith contextlib.redirect_stdout(out): help(f)\n',
    'import io, contextlib\ndef f(x: str): ...\nout = io.StringIO()\nwith contextlib.redirect_stdout(out): help(f)\n',
  ],
  [
    'import behind a quoted dataclass field',
    'from dataclasses import dataclass\nfrom typing import ClassVar\n@dataclass\nclass Cart:\n    limit: "ClassVar[int]" = 3\n',
    'from dataclasses import dataclass\n@dataclass\nclass Cart:\n    limit: "ClassVar[int]" = 3\n',
  ],
  [
    'saved register method',
    'from functools import singledispatch\n@singledispatch\ndef f(x): return 0\ndef handle(x: int): return 1\nregister = f.register\nregister(handle)\n',
    'from functools import singledispatch\n@singledispatch\ndef f(x): return 0\ndef handle(x: str): return 1\nregister = f.register\nregister(handle)\n',
  ],
  [
    'module exports through a helper parameter',
    'from typing import Any\nx = 1\n',
    'x = 1\n',
    {
      'user.py':
        "import cart\ndef public(mod):\n    return sorted(k for k in vars(mod) if not k.startswith('_'))\nnames = public(cart)\n",
    },
  ],
  [
    'import order during a cycle',
    'from typing import Mapping\nimport user\n',
    'import user\nfrom typing import Mapping\n',
    { 'user.py': 'from cart import Mapping\nok = isinstance({}, Mapping)\n' },
  ],
  [
    'project typing.py',
    'def f(x): return x\n',
    'from typing import Any\ndef f(x: Any): return x\n',
    { 'typing.py': 'Id = int\n' },
  ],
  [
    'cached class in a union',
    'from functools import cache\n@cache\nclass Settings: pass\ndef f(x): return x\n',
    'from functools import cache\n@cache\nclass Settings: pass\ndef f(x: Settings | None): return x\n',
  ],
  [
    'deferred subscript target',
    'from __future__ import annotations\nitems = {}\nitems["price"]: Decimal = 1\n',
    'items = {}\nitems["price"]: Decimal = 1\n',
  ],
  ['unclosed forward reference', 'x = 1\nlabel: "Item"\n', 'x = 1\nlabel: "Item\n'],
  [
    'lazy import check',
    'from typing import Any\nx = 1\n',
    'x = 1\n',
    { 'user.py': "import sys\nimport cart\nloaded = 'typing' in sys.modules\n" },
  ],
  [
    'autospec signature',
    'from unittest.mock import create_autospec\ndef f(x: int): pass\ns = str(create_autospec(f).__signature__)\n',
    'from unittest.mock import create_autospec\ndef f(x: str): pass\ns = str(create_autospec(f).__signature__)\n',
  ],
  [
    'quoted field of more than one name',
    "from dataclasses import dataclass\nimport typing as t\n@dataclass\nclass A:\n    a: 't.ClassVar[dict[str, int]]' = 1\n",
    "from dataclasses import dataclass\n@dataclass\nclass A:\n    a: 't.ClassVar[dict[str, int]]' = 1\n",
  ],
  ['escaped end of a forward reference', 'x = 1\nlabel: "Item"\n', 'x = 1\nlabel: "Item\\"\n'],
  [
    'module looked through by a helper with getattr',
    'from typing import Any\n',
    '',
    { 'user.py': "import cart\ndef has(mod, name): return hasattr(mod, name)\nx = has(cart, 'A' + 'ny')\n" },
  ],
  [
    'wrapped handler under register',
    "from functools import singledispatch, wraps\ncalls = []\n@singledispatch\ndef render(x): return 'default'\ndef render_id(x: int): return f'#{x}'\ndef install(handler):\n    @render.register\n    @wraps(handler)\n    def logged(x):\n        calls.append(handler.__name__)\n        return handler(x)\ninstall(render_id)\n",
    "from functools import singledispatch, wraps\ncalls = []\n@singledispatch\ndef render(x): return 'default'\ndef render_id(x: str): return f'#{x}'\ndef install(handler):\n    @render.register\n    @wraps(handler)\n    def logged(x):\n        calls.append(handler.__name__)\n        return handler(x)\ninstall(render_id)\n",
  ],
  [
    'future import displaces cli docstring',
    "'''Show cart totals.'''\nimport argparse\nparser = argparse.ArgumentParser(description=__doc__)\n",
    "from __future__ import annotations\n'''Show cart totals.'''\nimport argparse\nparser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__)\n",
  ],
  [
    'explicit dataclass constructor',
    'from dataclasses import dataclass\n@dataclass(init=False)\nclass Item:\n    qty: int\n    def __init__(self, qty):\n        self.qty = int(qty)\nusage = Item.__doc__\n',
    'from dataclasses import dataclass\n@dataclass(init=False)\nclass Item:\n    qty: int\n    def __init__(self, qty: str):\n        self.qty = int(qty)\nusage = Item.__doc__\n',
  ],
  [
    'import before the docstring of a function',
    'def f(x):\n    """Adds."""\n    return x\nd = f.__doc__\n',
    'def f(x):\n    from typing import Any\n    """Adds."""\n    return x\nd = f.__doc__\n',
  ],
  [
    'constructor that a dataclass inherits',
    'from dataclasses import dataclass\nclass Base:\n    def __init__(self, a): self.a = a\n@dataclass(init=False)\nclass A(Base):\n    a: int\nd = A.__doc__\n',
    'from dataclasses import dataclass\nclass Base:\n    def __init__(self, a: str): self.a = a\n@dataclass(init=False)\nclass A(Base):\n    a: int\nd = A.__doc__\n',
  ],
  [
    'signature read through a compatibility module',
    'def load(item: int): return item\n',
    'def load(item: str): return item\n',
    {
      'consumer.py': 'import cart\nimport compat\nlabel = str(compat.inspect.signature(cart.load))\n',
      'compat.py': 'import inspect\n',
    },
  ],
  [
    'feature detection after an indirect collections.abc import',
    'from typing import Any\nflag = True\n',
    'flag = True\n',
    { 'consumer.py': "import collections\nimport cart\navailable = hasattr(collections, 'abc')\n" },
  ],
  [
    'an explicit import after a feature check',
    'from typing import Any\nflag = True\n',
    'flag = True\n',
    {
      'consumer.py':
        'import collections\nimport cart\ntry:\n    kind = collections.abc.Mapping\n    available = True\nexcept AttributeError:\n    available = False\n    import collections.abc\n',
    },
  ],
  [
    'an exported mapping moved under a version check',
    'import sys\nfrom typing import Mapping\nif sys.version_info < (3, 9):\n    legacy = True\n',
    'import sys\nif sys.version_info < (3, 9):\n    from typing import Mapping\n    legacy = True\n',
    { 'consumer.py': "import cart\navailable = hasattr(cart,'Mapping')\n" },
  ],
  [
    'competing re-exports bind the public name in different orders',
    'from typing import Mapping\nfrom collections.abc import Mapping\n',
    'from collections.abc import Mapping\nfrom typing import Mapping\n',
    { 'consumer.py': 'from cart import Mapping\nlabel = Mapping.__module__\n' },
  ],
  [
    'dataclass options supplied as a dictionary',
    'from dataclasses import dataclass\nclass Base:\n    def __init__(self, count: int): pass\nOPTIONS = dict(init=False)\n@dataclass(**OPTIONS)\nclass Cart(Base):\n    pass\nlabel = Cart.__doc__\n',
    'from dataclasses import dataclass\nclass Base:\n    def __init__(self, count: str): pass\nOPTIONS = dict(init=False)\n@dataclass(**OPTIONS)\nclass Cart(Base):\n    pass\nlabel = Cart.__doc__\n',
  ],
  [
    'a module registry queried through an alias',
    'from typing import List\ndef run(): return 2\n',
    'def run(): return 2\n',
    { 'consumer.py': "import cart\nimport sys as system\navailable = 'typing' in system.modules\n" },
  ],
  [
    'a bare attribute annotation reads a deleted method parameter',
    'class Cart:\n    def load(self):\n        del self\n        return 1\nvalue = Cart().load()\n',
    'class Cart:\n    def load(self):\n        del self\n        self.rate: int\n        return 1\nvalue = Cart().load()\n',
  ],
  [
    'import moved to the other branch',
    'import sys\nif sys.version_info < (3, 9):\n    from typing import List\n    old = 1\nelse:\n    old = 0\n',
    'import sys\nif sys.version_info < (3, 9):\n    old = 1\nelse:\n    from typing import List\n    old = 0\n',
    { 'user.py': "import cart\nx = hasattr(cart, 'List')\n" },
  ],
  [
    'import moved below one that another file waits for',
    'from typing import Any\nimport user\nx = 1\n',
    'import user\nfrom typing import Any\nx = 1\n',
    { 'user.py': "import cart\nok = hasattr(cart, 'Any')\n" },
  ],
  [
    'constructor of a made dataclass',
    'from dataclasses import make_dataclass\nclass Base:\n    def __init__(self, a: int): ...\nA = make_dataclass("A", [], bases=(Base,), init=False)\nx = A.__doc__\n',
    'from dataclasses import make_dataclass\nclass Base:\n    def __init__(self, a: str): ...\nA = make_dataclass("A", [], bases=(Base,), init=False)\nx = A.__doc__\n',
  ],
  [
    'object of a method given another value',
    'class A:\n    def f(self):\n        for self in (): pass\n        self = None if 0 else 1\n        del self\n        return 1\n',
    'class A:\n    def f(self):\n        for self in (): pass\n        self = None if 0 else 1\n        del self\n        self.a: int\n        return 1\n',
  ],
  [
    'a local type import affects mapping detection in another file',
    'def load():\n    from typing import Any\n    options: dict[str, Any] = {}\n    return options\n',
    'def load():\n    options = {}\n    return options\n',
    {
      'consumer.py':
        'import collections\nfrom cart import load\ndef is_mapping(value):\n    try:\n        return isinstance(value, collections.abc.Mapping)\n    except AttributeError:\n        return isinstance(value, dict)\nsettings = collections.UserDict(load())\nresult = is_mapping(settings)\n',
    },
  ],
  [
    'an unused type import changes a mapping fallback in the same module',
    'import collections\nfrom typing import Any\noptions: dict[str, Any] = {}\nabc = getattr(collections, "abc", None)\nMapping = abc.Mapping if abc else dict\nresult = isinstance(collections.UserDict(options), Mapping)\n',
    'import collections\noptions = {}\nabc = getattr(collections, "abc", None)\nMapping = abc.Mapping if abc else dict\nresult = isinstance(collections.UserDict(options), Mapping)\n',
  ],
  [
    'a local import changes a startup dependency report',
    'def load():\n    from typing import Any\n    options: dict[str, Any] = {}\n    return options\n',
    'def load():\n    options = {}\n    return options\n',
    { 'consumer.py': "import sys\nimport cart\ncart.load()\nloaded = 'typing' in sys.modules\n" },
  ],
  [
    'mapping looked for under another name of collections',
    'import collections as c\nfrom typing import Any\nx = hasattr(c, "abc")\n',
    'import collections as c\nx = hasattr(c, "abc")\n',
  ],
  [
    'moving quoted classvar imports shifts the positional status argument',
    'from dataclasses import dataclass\nfrom typing import ClassVar, Literal\n\n@dataclass\nclass JsonResponse:\n    body: str\n    content_type: "ClassVar[Literal[\'application/json\']]" = "application/json"\n    status: int = 200\n',
    'from dataclasses import dataclass\nfrom typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    from typing import ClassVar, Literal\n\n@dataclass\nclass JsonResponse:\n    body: str\n    content_type: "ClassVar[Literal[\'application/json\']]" = "application/json"\n    status: int = 200\n',
  ],
  [
    'quoted field with a sentence in it',
    'from dataclasses import dataclass\nfrom typing import ClassVar, Literal\n@dataclass\nclass A:\n    a: "ClassVar[Literal[\'two words: ok?\']]" = 1\n',
    'from dataclasses import dataclass\n@dataclass\nclass A:\n    a: "ClassVar[Literal[\'two words: ok?\']]" = 1\n',
  ],
];
test('a change that looks like one to types but is felt when the program runs is behavior', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-types-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  // What needs a test when cart.py changes beside other files: what Git gives is before.
  const behavior = async (before, now, others = {}) => {
    const files = { 'cart.py': now, ...others };
    for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
    const run = async (cwd, args) => (args[0] === 'diff' ? 'cart.py\0' : args[0] === 'cat-file' ? before : '');
    const manifest = { files: Object.keys(files), checks: [] };
    return (await regressionCoverage(root, { base: 'HEAD', manifest }, run)).behavior;
  };
  for (const [name, before, now, others] of CHANGED)
    assert.deepEqual(await behavior(before, now, others), ['cart.py'], name);
  const [before, now] = ['from typing import Any\nx = 1\n', 'x = 1\n'];
  for (const other of ['from typing import Any\n', 'import typing as t\nx: t.Any = 1\n', 'import cart\n'])
    assert.deepEqual(await behavior(before, now, { 'user.py': other }), [], other);
});

test('words in a text, and what a file does with names of its own, are no use of another one', () => {
  for (const text of [
    'class BadSignature(Exception):\n    """The signature. Inspect it, or call help (see below)."""\n    # inspect the signature\n',
    'import inspect\nsource = inspect.getsource(f)\n',
  ])
    assert.equal(reads(text), false, text);
  for (const text of [
    'from collections.abc import Sized\n',
    'import collections.abc\nx = collections.abc.Sized\n',
    'zone = getattr(local, "zone", None)\n',
    'zone = getattr(self, name)\nall = vars(self), dir()\n',
    'this = sys.modules[__name__]\n',
  ])
    for (const name of ['Any', 'collections.abc']) assert.equal(takes(text, name), false, text);
  assert.equal(takes('import collections\nx = collections.abc.Sized\n', 'collections.abc'), true);
  for (const text of [
    'x = getattr(cart, name)\n',
    'x = getattr( cart , some, None)\n',
    'x = vars( cart )\n',
    'x = "typing" in sys.modules\n',
  ])
    assert.equal(takes(text, 'Any'), true, text);
});

test('a name can be taken from a module in more than one way', () => {
  for (const text of [
    'from cart import (\n    x,\n    Any,\n)\n',
    'from . import *\n',
    'x = (cart.\n    Any)\n',
    'patch("cart.Any")\n',
    'from cart import x, \\\n    Any\n',
  ])
    assert.equal(takes(text, 'Any'), true, text);
  for (const text of [
    'from collections.abc import Any\n',
    'import typing as t\nt.Any\n',
    '"""Reads the cart.\n\nAny rate."""\n',
    'Any = 1\n',
    'cart.Anything\n',
  ])
    assert.equal(takes(text, 'Any'), false, text);
});
