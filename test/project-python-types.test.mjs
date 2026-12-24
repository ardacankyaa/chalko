import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discover } from '../src/project/discovery.mjs';
import { installHashes } from '../src/project/validators.mjs';
import { onlyAnnotationsDiffer, readsAnnotations } from '../src/project/python-types.mjs';
import { regressionCoverage } from '../src/project/regression.mjs';

const same = (before, now) => onlyAnnotationsDiffer(before, now, 'cart.py');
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
  alike('A = "a" + "b"\n', 'A: Final = (\n    "a" + "b"  # why\n)\n', 'brackets a formatter adds around a value');
  alike('import typing\nx = 1\n', 'x = 1\n', 'an unused import of a type module');
  alike('from typing import Any, cast\ny = cast(int, 1)\n', 'from typing import cast, IO\ny = cast(int, 1)\n');
  alike(
    'def f(x):\n    """Old."""\n    return x\n',
    'def f(x: int) -> int:\n    """New."""\n    return x\n',
    'docstrings',
  );
  alike('def f(x): return x\n', 'def f(x: int) -> int: return x\n', 'on one line');
  alike(
    'def f(a, k=lambda x, y=1: x, b=2): ...\n',
    'def f(a: int, k: F = lambda x, y=1: x, b: int = 2): ...\n',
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
  assert.equal(onlyAnnotationsDiffer('let a: b', 'let a: c', 'cart.js'), false);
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

test('a bare annotation makes its name local to a function', () => {
  apart('def f():\n    return x\n', 'def f():\n    x: int\n    return x\n');
  alike('def f():\n    for x in y:\n        pass\n', 'def f():\n    x: int\n    for x in y:\n        pass\n');
});

test('types that a class or a decorator can read while the program runs are behavior', () => {
  const model = (head, type) => `${head}\n    a: ${type} = 1\n    def m(self, b: ${type}): ...\n`;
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
  const route = (decorator, type) => `${decorator}\ndef show(id: ${type}) -> ${type}:\n    return id\n`;
  for (const decorator of ['@app.get("/")', '@inject', '@show.register', '@property\n@tool'])
    apart(route(decorator, 'int'), route(decorator, 'str'), decorator);
  for (const decorator of ['@property', '@functools.lru_cache(maxsize=1)', '@size.setter', '@abc.abstractmethod'])
    alike(route(decorator, 'int'), route(decorator, 'str'), decorator);
  apart('def f(a: Annotated[int, Gt(1)]): ...\n', 'def f(a: Annotated[int, Gt(2)]): ...\n', 'a call in a type');
  for (const late of ['@inject\ndef f(a: A): ...\n', 'def f(a: Annotated[int, Gt(1)]): ...\n', 'x: Gt(1) = 1\n'])
    apart(late, 'from __future__ import annotations\n' + late, 'types that are read or run, now as text');
});

test('a file Chalko cannot take apart is compared whole', () => {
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
  const own = 'from cart import load\n\n\ndef test_load(tmp_path):\n    assert load("1").rate == 1\n';
  const edit = await project(t, { 'cart.py': CART, 'test_cart.py': own });
  const change = CART.replace('= 10', '= 11');
  await edit.write('test_cart.py', own.replace('tmp_path)', 'tmp_path: Path) -> None'));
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
