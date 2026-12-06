import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as testRunsModule from '../scripts/chalko/test-runs.mjs';
import { discover } from '../scripts/chalko/discovery.mjs';

/** The regression runner executes each added test under node --permission with read access to the project only, so writes, including
 * SQLite file creation under os.tmpdir(), are denied. Repair agents are told so they can write tests that run in the sandbox. These
 * tests bind the stated limits to the real command and require that agents are told them. */
const limits = () => {
  assert.equal(typeof testRunsModule.ISOLATED_REGRESSION_LIMITS, 'string', 'ISOLATED_REGRESSION_LIMITS is exported');
  return testRunsModule.ISOLATED_REGRESSION_LIMITS;
};
async function project(t, tests) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-regression-sandbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'p', type: 'module' }));
  await writeFile(join(root, 'data.json'), '{"ok":true}');
  await mkdir(join(root, 'checks', 'added'), { recursive: true });
  for (const [name, body] of Object.entries(tests)) await writeFile(join(root, 'checks', 'added', name), body);
  return root;
}
const TESTS = {
  'writes.test.mjs': 'import {writeFileSync} from "node:fs";writeFileSync("out.txt","1");',
  'temp.test.mjs':
    'import {mkdtempSync} from "node:fs";import {tmpdir} from "node:os";import {join} from "node:path";mkdtempSync(join(tmpdir(),"x-"));',
  'outside.test.mjs': 'import {readdirSync} from "node:fs";readdirSync("..");',
  'worker.test.mjs': 'import {Worker} from "node:worker_threads";new Worker("0",{eval:true});',
  'child.test.mjs': 'import {execFileSync} from "node:child_process";execFileSync(process.execPath,["-v"]);',
  'memory.test.mjs': [
    'import {readFileSync} from "node:fs";import net from "node:net";import {DatabaseSync} from "node:sqlite";',
    'if(!JSON.parse(readFileSync("data.json","utf8")).ok)process.exit(1);',
    'const db=new DatabaseSync(":memory:");db.exec("create table t(a)");',
    'await new Promise((ok,fail)=>{const s=net.createServer().listen(0,"127.0.0.1",()=>s.close(ok)).on("error",fail);});',
  ].join('\n'),
};
test('the stated limits match the command CHALKO runs for checks/added tests', async t => {
  const root = await project(t, TESTS),
    manifest = await discover(root);
  const exit = name => {
    const check = manifest.checks.find(c => c.command?.at(-1) === 'checks/added/' + name);
    assert.ok(check, 'registered: ' + name);
    return spawnSync(check.command[0], check.command.slice(1), { cwd: check.cwd, encoding: 'utf8', timeout: 30000 })
      .status;
  };
  assert.notEqual(exit('writes.test.mjs'), 0, 'no file writes in the project');
  assert.notEqual(exit('temp.test.mjs'), 0, 'no file writes in the OS temp folder');
  assert.notEqual(exit('child.test.mjs'), 0, 'no child processes');
  assert.notEqual(exit('worker.test.mjs'), 0, 'no worker threads');
  assert.notEqual(exit('outside.test.mjs'), 0, 'no reading outside the project folder');
  assert.equal(
    exit('memory.test.mjs'),
    0,
    'reading the project, an in-memory database and a loopback server on port 0 work',
  );
  assert.match(limits(), /read.*project/i);
  assert.match(limits(), /temp/i);
  assert.match(limits(), /child process/i);
  assert.match(limits(), /worker thread/i);
  assert.match(limits(), /outside the project/i);
  assert.match(limits(), /cannot/);
  assert.match(limits(), /:memory:/);
  assert.match(limits(), /port 0/);
});
test('the stop-hook continuation names the limits where it offers checks/added', async t => {
  const root = await project(t, {});
  const r = await testRunsModule.testRuns(root, {
    entries: [{ id: 'c', command: ['node', '-e', '0'], cwd: '', files: [], scripts: [] }],
    tests: [],
  });
  const location = r.locations.find(l => l.startsWith('checks/added/'));
  assert.ok(location);
  assert.ok(location.includes(limits()), 'the location carries the limits');
});
/** A test that imports a .ts module with TypeScript parameter properties fails inside and outside CHALKO, because Node's type stripping
 * cannot load it (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX). Each case asserts the exact error, so an
 * unrelated failure (permission, missing file) cannot pass for it. Type stripping is on by default from Node 22.18. */
test(
  'the stated TypeScript limits match what the regression command can import',
  { skip: !process.features.typescript && 'type stripping is not enabled on this Node' },
  async t => {
    const SOURCES = {
      'plain.ts':
        'export type N = number; export interface I { a: N }\nexport const add=<T extends N>(a:T,b:N):N=>a+b;\n',
      'types.ts': 'export interface Foo { a: number }\nexport const one = 1;\n',
      'importtype.ts': 'import type { Foo } from "./types.ts"; export const f: Foo = { a: 1 };\n',
      'typeimport.ts': 'import { Foo } from "./types.ts"; export const f: Foo = { a: 1 };\n',
      'param.ts': 'export class C { constructor(public x: number) {} }\n',
      'enum.ts': 'export enum E { A, B }\n',
      'ns.ts': 'export namespace NS { export const a = 1; }\n',
      'noext.ts': 'import { add } from "./plain"; export const v = add(1,2);\n',
      'jsext.ts': 'import { add } from "./plain.js"; export const v = add(1,2);\n',
      'alias.ts': 'import { add } from "@/plain"; export const v = add(1,2);\n',
      'view.tsx': 'export const v = <div />;\n',
    };
    const root = await project(
      t,
      Object.fromEntries(
        Object.keys(SOURCES).map(f => [f.replace(/\.tsx?$/, '.test.mjs'), 'import "../../src/' + f + '";\n']),
      ),
    );
    await mkdir(join(root, 'src'), { recursive: true });
    for (const [f, body] of Object.entries(SOURCES)) await writeFile(join(root, 'src', f), body);
    const manifest = await discover(root);
    const run = name => {
      const check = manifest.checks.find(c => c.command?.at(-1) === 'checks/added/' + name + '.test.mjs');
      assert.ok(check, 'registered: ' + name);
      const r = spawnSync(check.command[0], check.command.slice(1), {
        cwd: check.cwd,
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.equal(typeof r.status, 'number', name + ' finished');
      return r;
    };
    for (const name of ['plain', 'importtype']) assert.equal(run(name).status, 0, name + ' loads');
    const fails = {
      typeimport: /does not provide an export named 'Foo'/,
      param: /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/,
      enum: /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/,
      ns: /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/,
      noext: /ERR_MODULE_NOT_FOUND/,
      jsext: /ERR_MODULE_NOT_FOUND/,
      alias: /ERR_MODULE_NOT_FOUND/,
      view: /ERR_UNKNOWN_FILE_EXTENSION/,
    };
    for (const [name, error] of Object.entries(fails)) {
      const r = run(name);
      assert.notEqual(r.status, 0, name + ' does not load');
      assert.match(r.stderr, error, name);
    }
    for (const phrase of [
      'Node 22.18',
      'type stripping',
      'erasable syntax',
      '`import type`',
      'literal .ts file',
      'parameter properties',
      'enums',
      'namespaces that contain values',
      '.tsx/JSX',
      'path aliases',
    ])
      assert.ok(limits().includes(phrase), 'states: ' + phrase);
  },
);
