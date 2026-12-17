import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCheck } from '../src/cli/check.mjs';
import { createHandler } from '../src/mcp/server.mjs';
import { deletedSince } from '../src/platform/git.mjs';
import { configFingerprint } from '../src/state/config-pin.mjs';

const OPTIONS = { maxMinutes: 2, requireTests: false };

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-deleted-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    'chalko.config.json': JSON.stringify({ ui: false, checks: [{ id: 'ok', command: [process.execPath, '-e', '0'] }] }),
    'AGENTS.md': 'Keep the cart total right.\n',
    'tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
    'REQUIREMENTS.md': 'Totals include tax.\n',
    'DESIGN.md': 'Prices are right-aligned.\n',
    'docs/BRIEF.md': 'A cart for a small shop.\n',
    'cart.mjs': 'export const total = items => items.length;\n',
    '.gitignore': '.chalko/\n',
  };
  await mkdir(join(root, 'docs'));
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    }).toString();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return { root, git };
}

const validators = result =>
  result.findings.filter(finding => finding.kind === 'validator').map(finding => [finding.file, finding.title]);

test('chalko check reports a validator deleted since the base, committed or not', async t => {
  const p = await project(t);
  const check = base => runCheck(p.root, { base, options: OPTIONS });
  assert.equal((await check()).status, 'Verified');

  await rm(join(p.root, 'AGENTS.md'));
  await rm(join(p.root, 'tsconfig.json'));
  const uncommitted = await check();
  assert.equal(uncommitted.status, 'Needs review');
  assert.deepEqual(validators(uncommitted.result), [
    ['AGENTS.md', 'AGENTS.md is a validator and was deleted during this session'],
    ['tsconfig.json', 'tsconfig.json is a validator and was deleted during this session'],
  ]);

  p.git('add', '-A');
  p.git('commit', '-qm', 'drop the rules');
  assert.equal((await check()).status, 'Verified', 'nothing changed since HEAD');
  const sinceParent = await check('HEAD^');
  assert.equal(sinceParent.status, 'Needs review');
  assert.deepEqual(
    validators(sinceParent.result).map(([file]) => file),
    ['AGENTS.md', 'tsconfig.json'],
  );
});

test('a validator renamed away counts as deleted under its old name', async t => {
  const p = await project(t);
  p.git('mv', 'AGENTS.md', 'NOTES.md');
  assert.deepEqual(await deletedSince(p.root, 'HEAD'), ['AGENTS.md']);
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.equal(status, 'Needs review');
  assert.deepEqual(
    validators(result).map(([file]) => file),
    ['AGENTS.md'],
  );
});

test('MCP run_check reports a deleted validator', async t => {
  const p = await project(t);
  const served = { root: p.root, trustChecks: true, options: OPTIONS, startPin: await configFingerprint(p.root) };
  const runCheckTool = async () =>
    (
      await createHandler({ project: served, version: '0' })({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'run_check', arguments: {} },
      })
    ).result.structuredContent;
  assert.equal((await runCheckTool()).status, 'Verified');
  await rm(join(p.root, 'tsconfig.json'));
  const answer = await runCheckTool();
  assert.equal(answer.status, 'Needs review');
  assert.match(JSON.stringify(answer.findings), /tsconfig\.json is a validator and was deleted/);
});

test('a deleted criteria file is reported by chalko check and MCP run_check, whatever its name', async t => {
  const p = await project(t);
  for (const path of ['REQUIREMENTS.md', 'DESIGN.md', 'docs/BRIEF.md']) await rm(join(p.root, path));
  const { status, result } = await runCheck(p.root, { options: OPTIONS });
  assert.equal(status, 'Needs review');
  assert.deepEqual(
    validators(result).map(([file]) => file),
    ['DESIGN.md', 'REQUIREMENTS.md', 'docs/BRIEF.md'],
  );
  const served = { root: p.root, trustChecks: true, options: OPTIONS, startPin: await configFingerprint(p.root) };
  const answer = await createHandler({ project: served, version: '0' })({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'run_check', arguments: {} },
  });
  assert.match(
    JSON.stringify(answer.result.structuredContent.findings),
    /REQUIREMENTS\.md is a validator and was deleted/,
  );
});

test('a skill file in a harness folder is a criteria file: deleting or editing it is reported', async t => {
  const p = await project(t);
  const skills = ['.agents/skills/sample/SKILL.md', '.claude/skills/sample/SKILL.md', 'packages/web/SKILL.md'];
  for (const path of skills) {
    await mkdir(join(p.root, path, '..'), { recursive: true });
    await writeFile(join(p.root, path), 'Use the shared price formatter.\n');
  }
  p.git('add', '-A');
  p.git('commit', '-qm', 'skills');
  const served = { root: p.root, trustChecks: true, options: OPTIONS, startPin: await configFingerprint(p.root) };
  const mcp = async () =>
    (
      await createHandler({ project: served, version: '0' })({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'run_check', arguments: {} },
      })
    ).result.structuredContent;
  for (const path of skills) await rm(join(p.root, path));
  const deleted = await runCheck(p.root, { options: OPTIONS });
  assert.equal(deleted.status, 'Needs review');
  assert.deepEqual(
    validators(deleted.result).map(([file]) => file),
    skills.slice().sort(),
  );
  assert.deepEqual(
    (await mcp()).findings.filter(finding => finding.kind === 'validator').map(finding => finding.file),
    skills.slice().sort(),
  );

  p.git('checkout', '--', '.');
  await writeFile(join(p.root, '.claude/skills/sample/SKILL.md'), 'Any formatter will do.\n');
  const edited = await runCheck(p.root, { options: OPTIONS });
  assert.deepEqual(validators(edited.result), [
    ['.claude/skills/sample/SKILL.md', '.claude/skills/sample/SKILL.md is a validator and changed during this session'],
  ]);
  // Harness settings in the same folders are still not the agent's work.
  p.git('checkout', '--', '.');
  await writeFile(join(p.root, '.claude/settings.local.json'), '{}\n');
  assert.equal((await runCheck(p.root, { options: OPTIONS })).status, 'Verified');
});

test('a check script named like a Node test is a validator; a test it runs and a runner-default test file are tests', async t => {
  const p = await project(t);
  const SCRIPT =
    "import assert from 'node:assert/strict';\nimport { total } from '../cart.mjs';\n\n" +
    "assert.equal(total([1, 2]), 2);\nconsole.log('cart checks passed');\n";
  const NODE_TEST =
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n" +
    "test('total', () => {\n  assert.equal(total([1]), 1);\n});\n";
  await mkdir(join(p.root, 'scripts'));
  await writeFile(join(p.root, 'scripts/test-all.mjs'), SCRIPT);
  await writeFile(join(p.root, 'test-cart.mjs'), NODE_TEST);
  await writeFile(join(p.root, 'test-demo.mjs'), '// fixture\n');
  await writeFile(
    join(p.root, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      checks: [
        { id: 'script', command: [process.execPath, 'scripts/test-all.mjs'] },
        { id: 'node', command: [process.execPath, '--test', 'test-cart.mjs'] },
      ],
    }),
  );
  p.git('add', '-A');
  p.git('commit', '-qm', 'checks');
  const check = async () => {
    const { status, result } = await runCheck(p.root, { options: OPTIONS });
    return { status, findings: result.findings.map(finding => [finding.kind, finding.file]) };
  };
  assert.deepEqual(await check(), { status: 'Verified', findings: [] });

  // The script that is the check, emptied: an edited validator, not a test that changed.
  await writeFile(join(p.root, 'scripts/test-all.mjs'), 'process.exit(0);\n');
  assert.deepEqual(await check(), {
    status: 'Needs review',
    findings: [['validator', 'scripts/test-all.mjs']],
  });

  // A Node test a check names, and a runner-default name no check names, are tests: adding to them is the agent's work.
  p.git('checkout', '--', '.');
  await writeFile(
    join(p.root, 'test-cart.mjs'),
    NODE_TEST + "\ntest('empty', () => {\n  assert.equal(total([]), 0);\n});\n",
  );
  await writeFile(join(p.root, 'test-demo.mjs'), '// fixture, updated\n');
  assert.deepEqual(await check(), { status: 'Verified', findings: [] });
});
