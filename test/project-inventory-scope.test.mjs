import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { inspectRepository, rootIgnoreRules } from '../src/project/repository.mjs';
import { moduleImports } from '../src/project/module-graph.mjs';

const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

const put = async (root, files) => {
  for (const [n, c] of Object.entries(files)) {
    await mkdir(join(root, n, '..'), { recursive: true });
    await writeFile(join(root, n), c);
  }
};

const big = (kib, ch = 'a') => '{"x":"' + ch.repeat(kib * 1024) + '"}';

const git = (root, ...a) =>
  new Promise((y, n) =>
    execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? n(e) : y())),
  );

test('large data files and lockfiles leave review scope but stay in the revision; manifests stay; oversized code still stops', async t => {
  const root = await dir(t);
  await put(root, {
    'src/app.js': 'export const a=1;\n',
    'data/catalog.json': big(300),
    'data/huge.json': big(9 * 1024),
    'data/small.json': '{"a":1}',
    'package-lock.json': big(300),
    'package.json': big(300),
  });
  const m = await inspectRepository(root);
  assert.deepEqual(m.files.sort(), ['data/small.json', 'package.json', 'src/app.js']);
  assert.deepEqual(
    m.excludedDataFiles.map(d => d.path),
    ['data/catalog.json', 'data/huge.json', 'package-lock.json'],
  );
  assert.equal(m.excludedDataFileCount, 3);
  assert.match(m.digest, /Large data files over 256 KiB \(hashed into the revision, not source-reviewed\): 3/);
  await writeFile(join(root, 'data/catalog.json'), big(300, 'b'));
  assert.notEqual(
    (await inspectRepository(root)).revision,
    m.revision,
    'a changed data file must make earlier check evidence stale',
  );
  const plain = await dir(t);
  await put(plain, { 'src/app.js': 'export const a=1;\n' });
  const before = (await inspectRepository(plain)).revision;
  await put(plain, { 'notes.txt': 'small' });
  assert.notEqual((await inspectRepository(plain)).revision, before);
  const code = await dir(t);
  await put(code, { 'src/bundle.js': '//' + 'a'.repeat(9 * 1024 * 1024) });
  await assert.rejects(inspectRepository(code), /exceeds the 8388608-byte inventory limit: src\/bundle\.js/);
});

test('skills-lock vendored skills are excluded like dependencies; project-authored skills stay', async t => {
  const root = await dir(t);
  await put(root, {
    'src/app.js': 'x',
    'skills-lock.json': JSON.stringify({
      skills: [
        { name: 'v', repository: 'https://github.com/x/skills', installed_path: '.agents/skills/upstream-skill' },
        { name: 'bad', repository: 'https://github.com/x/skills', installed_path: '../outside' },
        { name: 'local', installed_path: '.agents/skills/mine' },
      ],
    }),
    '.agents/skills/upstream-skill/SKILL.md': '# v',
    '.agents/skills/mine/SKILL.md': '# mine',
  });
  const m = await inspectRepository(root);
  assert.ok(!m.files.some(f => f.startsWith('.agents/skills/upstream-skill/')));
  assert.ok(m.files.includes('.agents/skills/mine/SKILL.md'));
  assert.ok(
    m.excludedDirectories.some(
      d => d.path === '.agents/skills/upstream-skill' && d.reason === 'vendored_skill_from_skills_lock',
    ),
  );
});

test('root .gitignore applies to folders without Git, conservatively; Git repositories keep Git rules', async t => {
  const r = rootIgnoreRules('# c\nandroid/\n/dist\n*.log\n.env.*\nsub/build/\n');
  for (const [p, d, want] of [
    ['android', true, true],
    ['android', false, false],
    ['a/android', true, true],
    ['dist', true, true],
    ['x/dist', true, false],
    ['err.log', false, true],
    ['a/err.log', false, true],
    ['.env.local', false, true],
    ['sub/build', true, true],
    ['other/build', true, false],
    ['src/app.js', false, false],
  ])
    assert.equal(r.test(p, d), want, p);
  assert.equal(rootIgnoreRules('build/\n!build/keep.js\n'), null, 'negations are not interpreted');
  const root = await dir(t);
  await put(root, {
    '.gitignore': 'android/\n*.log\n',
    'src/app.js': 'x',
    'android/app.java': 'class A{}',
    'run.log': 'x',
  });
  const m = await inspectRepository(root);
  assert.equal(m.rootGitignoreApplied, true);
  assert.deepEqual(m.files.sort(), ['.gitignore', 'src/app.js']);
  assert.ok(m.excludedDirectories.some(d => d.path === 'android' && d.reason === 'root_gitignore_without_git'));
  const neg = await dir(t);
  await put(neg, { '.gitignore': 'android/\n!android/keep\n', 'android/app.java': 'class A{}' });
  const n = await inspectRepository(neg);
  assert.equal(n.rootGitignoreApplied, false);
  assert.ok(n.files.includes('android/app.java'), 'unsupported rules never narrow review');
  const repo = await dir(t);
  await put(repo, { '.gitignore': '*.log\n', 'src/app.js': 'x', 'run.log': 'x' });
  await git(repo, 'init', '-q');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-qm', 'i');
  const g = await inspectRepository(repo);
  assert.equal(g.gitIgnoreApplied, true);
  assert.equal(g.rootGitignoreApplied, false);
  assert.ok(!g.files.includes('run.log'));
});

test('module imports resolve relative and alias specifiers to inventory files; packages and other languages add nothing', () => {
  const files = [
    'src/app/lists.tsx',
    'src/domain/lists.ts',
    'src/domain/types.ts',
    'src/theme/index.ts',
    'src/ui.tsx',
    'server/auth.mjs',
    'server/start.mjs',
    'tool.py',
  ];
  const text = {
    'src/app/lists.tsx':
      'import {parseItems} from "@/domain/lists";\nimport {colors} from "@/theme";\nimport {View} from "react-native";\nimport {Button} from "../ui";\n',
    'src/domain/lists.ts': 'import type {Item} from "./types.ts";\nexport const x=1;\n',
    'server/start.mjs': 'const auth=require("./auth.mjs");\nconst lazy=import("./missing.mjs");\n',
    'src/domain/types.ts': 'export type Item={};\n',
    'src/theme/index.ts': '',
    'src/ui.tsx': '',
    'server/auth.mjs': '',
    'tool.py': 'from lists import x\n',
  };
  assert.deepEqual(
    moduleImports(files, f => text[f]),
    {
      'src/app/lists.tsx': ['src/domain/lists.ts', 'src/theme/index.ts', 'src/ui.tsx'],
      'src/domain/lists.ts': ['src/domain/types.ts'],
      'server/start.mjs': ['server/auth.mjs'],
    },
  );
});

test('review hashes ignore CRLF versus LF so a worktree checkout matches the main folder; raw hashes still differ', async t => {
  const lf = await dir(t),
    crlf = await dir(t);
  await put(lf, { 'src/app.js': 'export const a=1;\nexport const b=2;\n' });
  await put(crlf, { 'src/app.js': 'export const a=1;\r\nexport const b=2;\r\n' });
  const a = await inspectRepository(lf),
    b = await inspectRepository(crlf);
  assert.equal(a.fileReviewHashes['src/app.js'], b.fileReviewHashes['src/app.js']);
  assert.notEqual(a.fileHashes['src/app.js'], b.fileHashes['src/app.js']);
  assert.equal(
    a.fileReviewHashes['src/app.js'],
    a.fileHashes['src/app.js'],
    'LF-only files keep their raw hash, so existing review caches stay valid',
  );
});
