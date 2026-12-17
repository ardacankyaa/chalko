import assert from 'node:assert/strict';
import test from 'node:test';
import { behaviorHash, behaviorText } from '../src/project/behavior.mjs';

const same = (path, a, b) => assert.equal(behaviorHash(a, path), behaviorHash(b, path), JSON.stringify([a, b]));
const differ = (path, a, b) => assert.notEqual(behaviorHash(a, path), behaviorHash(b, path), JSON.stringify([a, b]));

test('comments, blank lines and indentation do not change JavaScript behavior', () => {
  const before = 'export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n';
  same(
    'src/cart.mjs',
    before,
    '/** Sums the prices. */\nexport function total(items) {\n\n    // every item counts\n    return items.reduce((sum, item) => sum + item.price, 0); /* no tax */\n}\n',
  );
  same('src/cart.mjs', before, before.replaceAll('\n', '\r\n'));
  differ('src/cart.mjs', before, before.replace('0)', '1)'));
});

test('literals that look like comments stay code', () => {
  differ('a.js', 'const url = "http://a.test";\n', 'const url = "http://b.test";\n');
  differ('a.js', "const s = '/* a */';\n", "const s = '/* b */';\n");
  differ('a.js', 'const t = `x // ${a} // y`;\n', 'const t = `x // ${b} // y`;\n');
  differ('a.js', 'const t = `${`// a`}`;\n', 'const t = `${`// b`}`;\n');
  differ('a.js', 'const r = /\\/\\/a/;\n', 'const r = /\\/\\/b/;\n');
  differ('a.js', 'const r = /[/]a/g;\n', 'const r = /[/]b/g;\n');
  differ('a.js', 'const r = /[//]a/;\n', 'const r = /[//]b/;\n');
  // After a name or a closing bracket a slash divides, so the comment after it is still a comment.
  same('a.js', 'const half = total / 2; // a\n', 'const half = total / 2; // b\n');
  differ('a.js', 'if (ok) return /\\/\\/a/;\n', 'if (ok) return /\\/\\/b/;\n');
  differ('a.js', 'const t = `a\n  b`;\n', 'const t = `a\n    b`;\n');
});

test('spacing inside a line collapses, but line breaks and token gaps are kept', () => {
  same('a.ts', 'let x  =   a + b;\n', 'let x = a + b;   \n');
  // `return\nx` returns undefined and `a + +b` is not `a++b`: those changes are behavior.
  differ('a.ts', 'function f() {\n  return x;\n}\n', 'function f() {\n  return\n  x;\n}\n');
  differ('a.ts', 'c = a + +b;\n', 'c = a++b;\n');
  same('a.ts', 'c = a/**/+ b;\n', 'c = a + b;\n');
});

test('a comment ends where JavaScript ends the line', () => {
  differ('a.js', '// note\u2028run(1);\n', '// note\u2028run(2);\n');
  same('a.js', '// note\u2028run(1);\n', '// other\u2028run(1);\n');
});

test('Python keeps its indentation and the comments that change how it runs', () => {
  const before = 'def total(items):\n    if items:\n        return sum(items)\n    return 0\n';
  same(
    'app/cart.py',
    before,
    '# Cart totals.\ndef total(items):  # all of them\n    if items:\n\n        return sum(items)\n    return 0\n',
  );
  differ('app/cart.py', before, 'def total(items):\n    if items:\n        return sum(items)\n        return 0\n');
  differ('app/cart.py', "s = '# a'\n", "s = '# b'\n");
  differ('app/cart.py', 'doc = """\n# a\n"""\n', 'doc = """\n# b\n"""\n');
  differ('app/cart.py', '# -*- coding: utf-8 -*-\nx = 1\n', '# -*- coding: latin-1 -*-\nx = 1\n');
  differ('app/cart.py', '#!/usr/bin/env python2\nx = 1\n', '#!/usr/bin/env python3\nx = 1\n');
});

test('Go directives count; cgo files and Java files with Unicode escapes are not covered', () => {
  same('main.go', 'package main\n\n// Run starts it.\nfunc Run() {}\n', 'package main\n\nfunc Run() {}\n');
  differ('main.go', '//go:embed a.txt\nvar a string\n', '//go:embed b.txt\nvar a string\n');
  differ('main.go', 'var s = `a // b`\n', 'var s = `a // c`\n');
  assert.equal(behaviorText('package main\n// #include <stdio.h>\nimport "C"\n', 'main.go'), null);
  assert.equal(behaviorText('class A { // \\u000a run();\n}\n', 'A.java'), null);
  same('A.java', 'class A {\n  /** Runs. */\n  void run() {}\n}\n', 'class A {\n  void run() {}\n}\n');
  differ('A.java', 'String s = """\n// a\n""";\n', 'String s = """\n// b\n""";\n');
});

test('files whose markup can look like a comment are not covered', () => {
  for (const path of ['a.jsx', 'a.tsx', 'a.vue', 'a.svelte', 'a.rb', 'a.rs', 'a.d.ts'])
    assert.equal(behaviorText('x', path), null);
  assert.equal(behaviorText('x'.repeat(1024 * 1024 + 1), 'a.js'), null);
});

test('what Prettier changes in JavaScript and TypeScript is layout', () => {
  same(
    'src/order.mjs',
    "export function title(){ return 'Order paid'; }\n",
    'export function title() {\n  return "Order paid";\n}\n',
  );
  // A file as written, and as Prettier 3 prints it: spaces, line breaks, quotes, trailing commas and (x) => x.
  same(
    'src/cart.ts',
    "import {total} from './total';\nexport const lines = items => items.map(item=>({name:item.name, price: total([item],{tax:true})}));\n" +
      "export const label = (n: number) => n === 1 ? 'one item' : 'It\\'s ' + n;\n",
    'import { total } from "./total";\nexport const lines = (items) =>\n  items.map((item) => ({\n    name: item.name,\n' +
      '    price: total([item], { tax: true }),\n  }));\nexport const label = (n: number) =>\n  n === 1 ? "one item" : "It\'s " + n;\n',
  );
  same('a.mjs', 'call(\n  first,\n  second,\n);\n', 'call(first, second);\n');
  same(
    'a.mjs',
    'const value = promise\n  .then(read)\n  .catch(fail);\n',
    'const value = promise.then(read).catch(fail);\n',
  );
});

test('a layout change that changes what JavaScript does is still a change', () => {
  // [,] has one element and [] none; a string's text is not its quotes.
  differ('a.mjs', 'const a = [,];\n', 'const a = [];\n');
  differ('a.mjs', "const s = 'Order paid';\n", 'const s = "Orderpaid";\n');
  differ('a.mjs', "const s = 'a\\'b';\n", 'const s = "a\\"b";\n');
  // A line break ends a statement after return and the TypeScript words, and turns a++ into ++b.
  differ('a.ts', 'type\nName = 1;\n', 'type Name = 1;\n');
  differ('a.mjs', 'a\n++b;\n', 'a++\nb;\n');
  differ('a.mjs', 'c = a + +b;\n', 'c = a ++b;\n');
  differ('a.mjs', 'f(x) => x;\n', 'f x => x;\n');
  // A semicolon can decide where a statement ends, so adding one is not layout.
  differ('a.mjs', 'a\n(b)\n', 'a;\n(b)\n');
});

test('what Black and gofmt change is layout, where the language allows it', () => {
  same(
    'app/cart.py',
    "total = sum(price(item,\n                tax=True) for item in items)\nprint('done')\n",
    'total = sum(price(item, tax=True) for item in items)\nprint("done")\n',
  );
  // Outside brackets a Python line break ends the statement, and a raw string keeps its backslashes.
  differ('app/cart.py', 'x = 1\ny = 2\n', 'x = 1; y = 2\n');
  differ('app/cart.py', "s = r'\\''\n", "s = '\\''\n");
  same('main.go', 'func f(a,b int) int {\n\treturn a+b\n}\n', 'func f(a, b int) int {\n\treturn a + b\n}\n');
  // 'a' is a rune in Go and "a" a string.
  differ('main.go', "x := 'a'\n", 'x := "a"\n');
  differ('main.go', 'x := a\n(b)\n', 'x := a(b)\n');
});

test('a trailing comma after a literal or an object is layout; an empty slot is not', () => {
  same('a.mjs', "const list = ['a', 'b',];\n", "const list = ['a', 'b'];\n");
  same('a.mjs', 'const rows = [{ a: 1 },];\n', 'const rows = [{ a: 1 }];\n');
  same('a.mjs', "send({ to: 'a', body: `hi`, });\n", "send({ to: 'a', body: `hi` });\n");
  same('a.mjs', 'call(\n  "a",\n  /re/,\n);\n', 'call("a", /re/);\n');
  same('a.mjs', 'const nested = [[1], [2],];\n', 'const nested = [[1], [2]];\n');
  differ('a.mjs', "const list = ['a',,];\n", "const list = ['a',];\n");
  differ('a.mjs', 'const a = [,];\n', 'const a = [];\n');
  differ('a.mjs', 'const a = [{},,];\n', 'const a = [{}];\n');
});
