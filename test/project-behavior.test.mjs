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
