import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import {
  protectedValidationFiles,
  checkTargetFiles,
  inspectValidationProtection,
} from '../scripts/chalko/protection.mjs';
import { projectReadiness } from '../scripts/chalko/hooks.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
async function fixture(t, files, scripts = { test: 'node scripts/validate.mjs' }) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-protection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({ 'package.json': JSON.stringify({ scripts }), ...files })) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return inspectRepository(root);
}
test('repository instructions and acceptance criteria are protected from autonomous rewrites', async t => {
  const manifest = await fixture(t, {
    'scripts/validate.mjs': 'process.exit(0);',
    'AGENTS.md': 'Do not weaken checks.',
    'TASK.md': 'Acceptance criteria.',
    'docs/ACCEPTANCE.md': 'Public contract.',
    'app.js': 'export default 1;',
  });
  const files = await protectedValidationFiles(manifest);
  for (const file of ['AGENTS.md', 'TASK.md', 'docs/ACCEPTANCE.md']) assert.ok(files.includes(file), file);
  assert.ok(!files.includes('app.js'));
});
test('protects arbitrary executable validation entry points without freezing unrelated app files', async t => {
  const manifest = await fixture(t, {
    'scripts/validate.mjs': 'import {answer} from "../app.js"; if(answer!==43) process.exit(1);',
    'app.js': 'export const answer=42;',
  });
  const protectedFiles = await protectedValidationFiles(manifest);
  assert.ok(protectedFiles.includes('scripts/validate.mjs'));
  assert.ok(protectedFiles.includes('package.json'));
  assert.ok(!protectedFiles.includes('app.js'));
});
test('protects transitive relative validation helpers and resolves extensions and index modules', async t => {
  const manifest = await fixture(t, {
    'scripts/validate.mjs': 'import "./quality/helper";',
    'scripts/quality/helper.js': 'const rules=require("./rules");',
    'scripts/quality/rules/index.js': 'import("./last.mjs");',
    'scripts/quality/rules/last.mjs': 'export default true;',
    'app.js': 'export default 1;',
  });
  assert.deepEqual(
    (await protectedValidationFiles(manifest)).filter(f => f.startsWith('scripts/')),
    [
      'scripts/quality/helper.js',
      'scripts/quality/rules/index.js',
      'scripts/quality/rules/last.mjs',
      'scripts/validate.mjs',
    ],
  );
});
test('discovers quoted custom argv entries in a package working directory', async t => {
  const manifest = await fixture(
    t,
    {
      'packages/api/quality/entry script.mjs': 'import "./helper.mjs";',
      'packages/api/quality/helper.mjs': 'export default true;',
      'packages/api/app.js': 'export default 1;',
    },
    {},
  );
  manifest.checks = [
    { id: 'custom', command: ['node', 'quality/entry script.mjs'], cwd: join(manifest.root, 'packages/api') },
  ];
  const protectedFiles = await protectedValidationFiles(manifest);
  assert.ok(protectedFiles.includes('packages/api/quality/entry script.mjs'));
  assert.ok(protectedFiles.includes('packages/api/quality/helper.mjs'));
});
test('follows package validation aliases and script arguments without executing them', async t => {
  const manifest = await fixture(
    t,
    {
      'quality/check entry.mjs': 'export default true;',
      'quality/helper.mjs': 'export default true;',
      'app.js': 'export default 1;',
    },
    { test: 'npm run verify', verify: 'node "quality/check entry.mjs" --config=quality/helper.mjs' },
  );
  const protectedFiles = await protectedValidationFiles(manifest);
  assert.ok(protectedFiles.includes('quality/check entry.mjs'));
  assert.ok(protectedFiles.includes('quality/helper.mjs'));
});
test('preserves existing test and quality-file protection and rejects checks outside repository', async t => {
  const manifest = await fixture(t, {
    'tests/deep/check.js': '',
    'app.test.js': '',
    'tsconfig.json': '{}',
    'chalko.config.json': '{}',
    'app.js': '',
  });
  const protectedFiles = await protectedValidationFiles(manifest);
  for (const path of ['tests/deep/check.js', 'app.test.js', 'tsconfig.json', 'chalko.config.json'])
    assert.ok(protectedFiles.includes(path));
  manifest.checks = [{ id: 'outside', command: ['node', 'x.js'], cwd: join(manifest.root, '..') }];
  await assert.rejects(() => protectedValidationFiles(manifest), /outside|scope/i);
});
test('protects multiline named imports in validator dependencies', async t => {
  const manifest = await fixture(t, {
    'scripts/validate.mjs': 'import {\n check,\n report\n} from "./helper.mjs";',
    'scripts/helper.mjs': 'export const check=1,report=2;',
  });
  assert.ok((await protectedValidationFiles(manifest)).includes('scripts/helper.mjs'));
});
test('protects Python and native toolchain quality configuration', async t => {
  const manifest = await fixture(
    t,
    {
      'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths=["tests"]',
      'pytest.ini': '[pytest]',
      'tox.ini': '[tox]',
      'setup.cfg': '[tool:pytest]',
      'Cargo.toml': '[package]',
      'go.mod': 'module example',
      Makefile: 'check:\n\tpython -m pytest',
      'app.py': 'print(1)',
    },
    {},
  );
  const protectedFiles = await protectedValidationFiles(manifest);
  for (const path of ['pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg', 'Cargo.toml', 'go.mod', 'Makefile'])
    assert.ok(protectedFiles.includes(path), path);
  assert.ok(!protectedFiles.includes('app.py'));
});
test('protects local validators after shell working-directory changes without interpreting the shell', async t => {
  const manifest = await fixture(
    t,
    {
      'scripts/validate.mjs': 'import "./helper.mjs";',
      'scripts/helper.mjs': 'export default true;',
      'other/validate.mjs': 'export default true;',
      'app.js': 'export default 1;',
    },
    { test: 'cd scripts && node validate.mjs' },
  );
  const protectedFiles = await protectedValidationFiles(manifest);
  for (const path of ['scripts/validate.mjs', 'scripts/helper.mjs', 'other/validate.mjs'])
    assert.ok(protectedFiles.includes(path), path);
  assert.ok(!protectedFiles.includes('app.js'));
});
test('refuses dynamic validation paths and unsupported package cwd delegation for human review', async t => {
  for (const script of ['node "$VALIDATOR"', 'node %VALIDATOR%', 'npm --prefix sub run verify']) {
    const manifest = await fixture(t, { 'scripts/validate.mjs': 'export default true;' }, { test: script });
    await assert.rejects(() => protectedValidationFiles(manifest), /human review|dynamic|delegation/i, script);
  }
});
test('ordinary chained npm validation scripts continue resolving local helpers', async t => {
  const manifest = await fixture(
    t,
    { 'scripts/validate.mjs': 'export default true;', 'scripts/bundle.mjs': 'export default true;' },
    { test: 'node scripts/validate.mjs && npm run bundle', bundle: 'node scripts/bundle.mjs' },
  );
  const protectedFiles = await protectedValidationFiles(manifest);
  for (const path of ['scripts/validate.mjs', 'scripts/bundle.mjs']) assert.ok(protectedFiles.includes(path));
});

test('portable and local skill instructions remain protected review criteria', async t => {
  const manifest = await fixture(t, {
    'scripts/validate.mjs': 'process.exit(0);',
    'skills/harness-review/SKILL.md': 'Mandatory source criteria.',
    '.agents/skills/custom/SKILL.md': 'Local operator criteria.',
    'app.js': 'export const answer=1;',
  });
  const files = await protectedValidationFiles(manifest);
  for (const path of ['skills/harness-review/SKILL.md', '.agents/skills/custom/SKILL.md'])
    assert.ok(files.includes(path), path);
  assert.ok(!files.includes('app.js'));
});

test('separates co-located application modules from tests, transitive test helpers, fixture resources, criteria and ambiguous roles', async t => {
  const manifest = await fixture(
    t,
    {
      'server/auth.mjs':
        'export const PORT_MODE="ok";\nexport function verifyOrigin(o){return o==="http://localhost:8082";}\n',
      'server/start.mjs': 'import {verifyOrigin} from "./auth.mjs";\nexport const boot=()=>verifyOrigin;\n',
      'server/auth.test.mjs':
        'import test from "node:test";import assert from "node:assert/strict";import {verifyOrigin} from "./auth.mjs";import {seedUsers} from "./auth.helper.mjs";test("auth",()=>assert.equal(verifyOrigin("http://localhost:8082")&&seedUsers().length>0,true));\n',
      'server/auth.helper.mjs':
        'import {readFileSync} from "node:fs";import {extraRule} from "./helper-support/rules.mjs";const users=JSON.parse(readFileSync(new URL("./fixtures/users.json",import.meta.url),"utf8"));export const seedUsers=()=>extraRule(users);\n',
      'server/helper-support/rules.mjs': 'export const extraRule=list=>list;\n',
      'server/fixtures/users.json': '[{"id":"u1"}]\n',
      'src/calc.mjs': 'export const add=(a,b)=>a+b;\n',
      'src/calc.test.mjs':
        'import assert from "node:assert/strict";import {add} from "./calc.mjs";assert.equal(add(1,2),3);\n',
      'tests/e2e.test.mjs':
        'import {verifyOrigin} from "../server/auth.mjs";import {makeClient} from "./support/client.mjs";export {verifyOrigin,makeClient};\n',
      'tests/support/client.mjs': 'export const makeClient=()=>({});\n',
      'docs/ACCOUNTS.md': '# Account Criteria\n',
    },
    { test: 'node --test server/auth.test.mjs && node tests/e2e.test.mjs' },
  );
  manifest.criteriaFiles = ['docs/ACCOUNTS.md'];

  const info = await inspectValidationProtection(manifest);
  const protectedFiles = await protectedValidationFiles(manifest);
  const targets = await checkTargetFiles(manifest);

  assert.equal(protectedFiles.includes('server/auth.mjs'), false, 'co-located module under test must remain editable');
  assert.equal(
    protectedFiles.includes('server/start.mjs'),
    false,
    'application entry importing module under test must remain editable',
  );
  assert.equal(
    protectedFiles.includes('src/calc.mjs'),
    false,
    'standalone co-located module matching test stem must remain editable',
  );
  assert.equal(
    targets.includes('server/auth.mjs'),
    false,
    'checkTargetFiles must not treat server/auth.mjs as a validator',
  );
  assert.equal(targets.includes('src/calc.mjs'), false, 'checkTargetFiles must not treat src/calc.mjs as a validator');

  for (const requiredProtected of [
    'server/auth.test.mjs',
    'server/auth.helper.mjs',
    'server/helper-support/rules.mjs',
    'server/fixtures/users.json',
    'src/calc.test.mjs',
    'tests/e2e.test.mjs',
    'tests/support/client.mjs',
    'docs/ACCOUNTS.md',
    'package.json',
  ]) {
    assert.ok(protectedFiles.includes(requiredProtected), 'expected protected validation asset: ' + requiredProtected);
  }
  assert.deepEqual(info.ambiguous, []);
});

test('explicitly reports co-located imports with ambiguous validator vs application roles across protection, preflight and status', async t => {
  const manifest = await fixture(
    t,
    {
      'server/suite.test.mjs':
        'import assert from "node:assert/strict";import {mystery} from "./mystery.mjs";assert.equal(mystery(),1);\n',
      'server/mystery.mjs': 'export const mystery=()=>1;\n',
    },
    { test: 'node --test server/suite.test.mjs' },
  );

  const info = await inspectValidationProtection(manifest);
  assert.ok(
    info.ambiguous.some(a => a.path === 'server/mystery.mjs' && a.importedBy.includes('server/suite.test.mjs')),
    'expected explicit ambiguous role for server/mystery.mjs',
  );
  assert.equal(
    (await protectedValidationFiles(manifest)).includes('server/mystery.mjs'),
    false,
    'ambiguous standalone co-located module is not blindly locked',
  );

  const ready = await projectReadiness(manifest.root, { options: { trustChecks: true } });
  assert.ok(ready.validationProtection?.ambiguous?.some(a => a.path === 'server/mystery.mjs'));
  assert.ok(ready.warnings.some(w => /ambiguous/i.test(w) && /server\/mystery\.mjs/.test(w)));

  const task = await createTask(manifest.root, 'audit', { adapter: 'codex', checksOnly: true, trustChecks: true });
  await runTask(task, {
    executeCheck: async ({ command }) => ({
      command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    }),
  });
  const report = await statusReport(task);
  assert.ok(report.coverageLimits.some(l => l.jobId === 'protection' && /server\/mystery\.mjs/.test(l.limit)));
});

test('end-to-end fake-provider repair fixes co-located server/auth.mjs via read-only edit-proposal without native fallback while rejecting helper edits', async t => {
  const { createHash } = await import('node:crypto');
  const { readFile } = await import('node:fs/promises');
  const sha = s => createHash('sha256').update(s).digest('hex');

  const root = (
    await fixture(
      t,
      {
        'server/auth.mjs': 'export function checkOrigin(o){new URL(o);return o==="http://[::1]:8082";}\n',
        'server/start.mjs':
          'import {checkOrigin} from "./auth.mjs";export const ready=()=>typeof checkOrigin==="function";\n',
        'server/auth.test.mjs':
          'import test from "node:test";import assert from "node:assert/strict";import {checkOrigin} from "./auth.mjs";import {badOrigins} from "./auth.helper.mjs";test("ipv6 and bad origin",()=>{for(const o of badOrigins())assert.equal(checkOrigin(o),false);assert.equal(checkOrigin("http://[::1]:8082"),true);});\n',
        'server/auth.helper.mjs': 'export const badOrigins=()=>["null","not-a-url"];\n',
        'docs/ACCOUNTS.md':
          '# Account Contract\nAllow http://[::1]:8082 and return false (never throw) on malformed origins.\n',
      },
      { type: 'module', scripts: { test: 'node --test server/auth.test.mjs' } },
    )
  ).root;
  // Replace package.json with valid type:module script cleanly
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node --test server/auth.test.mjs' } }),
  );

  const state = await createTask(root, 'fix', {
    adapter: 'codex',
    repairStrategy: 'auto',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 2,
  });
  const seenPurposes = [];
  const helperBefore = await readFile(join(root, 'server/auth.helper.mjs'), 'utf8');
  const testBefore = await readFile(join(root, 'server/auth.test.mjs'), 'utf8');

  await runTask(state, {
    invokeAgent: async o => {
      seenPurposes.push(o.purpose ?? (o.readOnly ? 'review' : 'native'));
      if (o.purpose === 'edit-proposal') {
        const src = await readFile(join(root, 'server/auth.mjs'), 'utf8');
        return {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 20, outputTokens: 15, accountingStatus: 'complete' },
          text: JSON.stringify({
            edits: [
              {
                path: 'server/auth.mjs',
                expectedHash: sha(src),
                content:
                  'export function checkOrigin(o){try{new URL(o);}catch{return false;}return o==="http://[::1]:8082";}\n',
              },
            ],
          }),
        };
      }
      if (!o.readOnly)
        throw Error('Unexpected native writable session; proposal repair should handle server/auth.mjs directly');
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      const src = await readFile(join(root, 'server/auth.mjs'), 'utf8');
      const buggy = src.includes('new URL(o);return');
      const findings =
        files.includes('server/auth.mjs') && buggy
          ? [
              {
                title: 'Malformed Origin throws',
                severity: 'high',
                path: 'server/auth.mjs',
                line: 1,
                expected: 'return false',
                actual: 'throws TypeError',
                reproduction: ['call checkOrigin("null")'],
                evidence: ['server/auth.mjs:1'],
              },
            ]
          : [];
      const priorIds = o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)
        ? JSON.parse(o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)[1]).map(x => x.id)
        : [];
      return {
        status: 'completed',
        providerInvoked: true,
        usage: { inputTokens: 20, outputTokens: 10, accountingStatus: 'complete' },
        text: JSON.stringify({
          findings,
          reviewedFiles: files,
          reviewedCriteria: ['docs/ACCOUNTS.md'],
          reviewedObjectives: o.prompt.includes('architecture/security')
            ? ['source', 'architecture', 'security']
            : undefined,
          priorFindings: priorIds.map(id => ({
            id,
            status: buggy ? 'unresolved' : 'resolved',
            evidence: buggy ? 'server/auth.mjs:1 still throws' : 'server/auth.mjs:1 wraps URL in try/catch',
          })),
        }),
      };
    },
  });

  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal(state.repairs.length, 1);
  assert.equal(
    state.repairs[0].method,
    'proposal',
    'co-located app module uses cheap proposal instead of forced native',
  );
  assert.ok(!seenPurposes.includes('native'), 'must never fall back to native repair when only app code needs fixing');
  assert.equal(await readFile(join(root, 'server/auth.helper.mjs'), 'utf8'), helperBefore);
  assert.equal(await readFile(join(root, 'server/auth.test.mjs'), 'utf8'), testBefore);

  // Verify modifying helper triggers tamper rejection even while server/auth.mjs is editable.
  const root2 = (
    await fixture(
      t,
      {
        'server/auth.mjs': 'export const ok=true;\n',
        'server/auth.test.mjs':
          'import {seed} from "./auth.helper.mjs";import {ok} from "./auth.mjs";if(!ok||!seed())process.exit(1);\n',
        'server/auth.helper.mjs': 'export const seed=()=>false;\n',
      },
      { type: 'module', scripts: { test: 'node server/auth.test.mjs' } },
    )
  ).root;
  await writeFile(
    join(root2, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node server/auth.test.mjs' } }),
  );
  const tamperState = await createTask(root2, 'fix', {
    adapter: 'codex',
    repairStrategy: 'native',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
  });
  await runTask(tamperState, {
    executeCheck: async () => ({
      exitCode: 0,
      status: 'passed',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'ok',
    }),
    invokeAgent: async o => {
      if (o.readOnly) {
        const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
        const priorIds = o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)
          ? JSON.parse(o.prompt.match(/Prior source findings[^:]*: (\[[^\n]*\])/)[1]).map(x => x.id)
          : [];
        return {
          status: 'completed',
          usage: { inputTokens: 5, outputTokens: 5 },
          text: JSON.stringify({
            findings: files.includes('server/auth.mjs')
              ? [
                  {
                    title: 'Defect',
                    severity: 'medium',
                    path: 'server/auth.mjs',
                    line: 1,
                    expected: 'x',
                    actual: 'y',
                    reproduction: ['r'],
                    evidence: ['e'],
                  },
                ]
              : [],
            reviewedFiles: files,
            reviewedObjectives: o.prompt.includes('architecture/security')
              ? ['source', 'architecture', 'security']
              : undefined,
            priorFindings: priorIds.map(id => ({ id, status: 'unresolved', evidence: 'open' })),
          }),
        };
      }
      await writeFile(join(root2, 'server/auth.helper.mjs'), 'export const seed=()=>true;\n');
      return { status: 'completed', usage: { inputTokens: 5, outputTokens: 5 }, text: 'done' };
    },
  });
  assert.equal(tamperState.status, 'blocked');
  assert.match(tamperState.stopReason, /changed or removed tests|quality criteria/i);
});

test('non-dedicated check-entry scripts protect local non-JS URL assets and non-app dependencies transitively', async t => {
  const manifest = await fixture(
    t,
    {
      'scripts/validate.mjs':
        'import {runCheck} from "./sub/check-lib.mjs";import {readFileSync} from "node:fs";readFileSync(new URL("./launcher.cs",import.meta.url));runCheck();\n',
      'scripts/sub/check-lib.mjs': 'export const runCheck=()=>true;\n',
      'scripts/launcher.cs': 'class Launcher {}\n',
      'src/app.mjs':
        'import {readFileSync} from "node:fs";export const asset=()=>readFileSync(new URL("./tpl.bin",import.meta.url));\n',
      'src/tpl.bin': 'ok',
    },
    { test: 'node scripts/validate.mjs' },
  );
  const protectedFiles = await protectedValidationFiles(manifest);
  assert.ok(protectedFiles.includes('scripts/validate.mjs'));
  assert.ok(protectedFiles.includes('scripts/sub/check-lib.mjs'));
  assert.ok(protectedFiles.includes('scripts/launcher.cs'));
  assert.equal(protectedFiles.includes('src/app.mjs'), false);
  assert.equal(protectedFiles.includes('src/tpl.bin'), false);
});
