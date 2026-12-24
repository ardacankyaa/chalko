import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';
import { readsAnnotations, takesName, typeChange } from '../src/project/python-types.mjs';
import { regressionCoverage } from '../src/project/regression.mjs';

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


@t.overload
def load(path: str) -> Cart: ...
@t.overload
def load(path: bytes, mode: t.Literal["r", "w"]) -> Cart: ...
def load(path: str | bytes, mode: t.Literal["r", "w"] = "r") -> Cart:
    return Cart(re.split(",", path))
`;

test('types added to a Python file, with the imports and stubs only they use, are no behavior', () => {
  alike(CART, TYPED);
  alike(TYPED, TYPED.replace('Iterable[int],', 'Callable[[int], str] | None,'));
  alike('def f(a, b):\n    return a\n', 'def f(\n    a: int,\n    b: str,\n):\n    return a\n', 'a wrapped header');
  alike(
    'A = "a" + "b"\n',
    'from typing import Final\nA: Final = (\n    "a" + "b"  # why\n)\n',
    'brackets a formatter adds around a value',
  );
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

test('an overload without the function it describes stays', () => {
  const only = 'class Load(Protocol):\n    @overload\n    def load(self, a: int) -> int: ...\n';
  apart(only, 'class Load(Protocol):\n    pass\n');
  apart(only + 'def load(): ...\n', 'class Load(Protocol):\ndef load(): ...\n', 'a function of another block');
});

test('an overload that Python cannot read stays', () => {
  const load = stub => `from typing import overload\n@overload\n${stub}: ...\ndef load(a=1): ...\n`;
  alike(load('def load() -> int'), load('def load(a: int, *, b: str = "") -> int'));
  for (const stub of [
    'def load(: int)',
    'def load(a, , b)',
    'def load(a, : int = 1)',
    'def load(a, = 1)',
    'def load(a=1, b)',
    'def load(a, a)',
    'def load(**a, b)',
    'def load(*)',
    'def load(None)',
    'def load: int()',
  ])
    apart(load('def load() -> int'), load(stub), stub);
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
  for (const type of ['Money | None', 'Box | int', 'list[Box]', 't.Dict[str, Box]', '"Later"', 't.Callable[..., Box]'])
    alike(file(''), file(': ' + type), type);
  const raising = [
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
  // Which fields a dataclass has is what its annotations say; their types it leaves alone, but for the few it knows.
  for (const head of [
    '@dataclass\nclass A:',
    '@dataclasses.dataclass(frozen=True)\nclass A:',
    'class A(NamedTuple):',
  ]) {
    alike(model(head, 'int'), model(head, 'str'), head);
    apart(model(head, 'int'), model(head, 'int').replace('a: int = 1', 'a = 1'), head);
    apart(model(head, 'int'), model(head, 'ClassVar[int]'), head);
    apart(model(head, 'int'), model(head, '"ClassVar[int]"'), head);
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
    'from dataclasses import fields\nkinds = [f.type for f in fields(A)]\n',
    'from mypyc.build import mypycify\n',
    'import torch\nfast = torch.jit.script(net)\n',
    'from functools import singledispatch\nshow.register(one)\n',
  ])
    assert.equal(readsAnnotations(text, 'a.py'), true, text);
  assert.equal(readsAnnotations('requires = ["hatchling", "hatch-mypyc"]\n', 'pyproject.toml'), true);
  for (const text of ['import os\n', '# like pydantic\n', 'from __future__ import annotations\n', 'x.type\n'])
    assert.equal(readsAnnotations(text, 'a.py'), false, text);
  assert.equal(readsAnnotations('dependencies = ["requests"]\n', 'pyproject.toml'), false);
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

test('a name can be taken from a module in more than one way', () => {
  for (const text of [
    'from cart import (\n    x,\n    Any,\n)\n',
    'from . import *\n',
    'x = (cart.\n    Any)\n',
    'patch("cart.Any")\n',
    'from cart import x, \\\n    Any\n',
  ])
    assert.equal(takesName(text, 'Any'), true, text);
  for (const text of [
    'from collections.abc import Any\n',
    'import typing as t\nt.Any\n',
    '"""Reads the cart.\n\nAny rate."""\n',
    'Any = 1\n',
    'cart.Anything\n',
  ])
    assert.equal(takesName(text, 'Any'), false, text);
});
