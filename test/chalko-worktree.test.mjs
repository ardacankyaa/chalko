import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { gateTarget, seedWorktreeState } from '../scripts/chalko/worktree.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
import { readOwnerRecord, writeOwnerRecord } from '../scripts/chalko/owner-records.mjs';
// Synthetic repositories only; the gate's model work is faked.
async function repo(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-wt-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...a) =>
    new Promise((ok, no) =>
      execFile('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', root, ...a], e => (e ? no(e) : ok())),
    );
  await writeFile(join(root, 'app.js'), 'export const a=1;\n');
  await writeFile(join(root, '.gitignore'), '.chalko/\n.claude/worktrees/\n');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/b.js'), 'export const b=1;\n');
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  const worktree = join(root, '.claude', 'worktrees', 'w1');
  await git('worktree', 'add', '-q', '-b', 'w1', worktree);
  return { root, worktree: await realpath(worktree) };
}
test('the gate follows a session into another worktree of the same repository, and only there', async t => {
  const { root, worktree } = await repo(t);
  assert.deepEqual(await gateTarget(root, worktree), { target: worktree, origin: root });
  assert.deepEqual(
    await gateTarget(root, join(worktree, 'src')),
    { target: worktree, origin: root },
    'a subfolder of the worktree gates the worktree',
  );
  const installed = join(root, 'src'),
    mapped = join(worktree, 'src');
  assert.deepEqual(
    await gateTarget(installed, mapped),
    { target: mapped, origin: installed },
    'a subfolder install stays at its corresponding worktree subfolder',
  );
  assert.deepEqual(
    await gateTarget(root, join(root, 'src')),
    { target: root, origin: null },
    'a subfolder of the main folder stays on the main folder',
  );
  assert.deepEqual(await gateTarget(root, null), { target: root, origin: null });
  const other = await realpath(await mkdtemp(join(tmpdir(), 'chalko-wt-other-')));
  t.after(() => rm(other, { recursive: true, force: true }));
  await new Promise((ok, no) => execFile('git', ['init', '-q', other], e => (e ? no(e) : ok())));
  assert.deepEqual(
    await gateTarget(root, other),
    { target: root, origin: null },
    'an unrelated repository is never gated in place of the installed one',
  );
});
test('a fresh worktree is seeded once from the main folder: task paths rewritten, acceptance and logs copied', async t => {
  const { root, worktree } = await repo(t);
  await mkdir(join(root, '.chalko/logs'), { recursive: true });
  await writeFile(join(root, '.chalko/logs/1-review.json'), '{"ok":true}');
  await writeFile(join(root, '.chalko/accepted.json'), JSON.stringify({ schema: 1, findings: [{ id: 'forged' }] }));
  await writeOwnerRecord(root, 'accepted', { schema: 1, findings: [{ id: 'f1' }] });
  await writeFile(
    join(root, '.chalko/task.json'),
    JSON.stringify({
      root,
      manifest: { root, checks: [{ id: 'test', cwd: root.replaceAll('\\', '/') }] },
      reviews: [{ log: '.chalko/logs/1-review.json' }],
    }),
  );
  assert.equal(await seedWorktreeState(root, worktree), true);
  const task = JSON.parse(await readFile(join(worktree, '.chalko/task.json'), 'utf8'));
  assert.equal(task.root, worktree);
  assert.equal(task.manifest.root, worktree);
  assert.equal(task.manifest.checks[0].cwd, worktree.replaceAll('\\', '/'));
  assert.equal(await readFile(join(worktree, '.chalko/logs/1-review.json'), 'utf8'), '{"ok":true}');
  assert.deepEqual((await readOwnerRecord(worktree, 'accepted')).findings, [{ id: 'f1' }]);
  await assert.rejects(readFile(join(worktree, '.chalko/accepted.json'), 'utf8'), { code: 'ENOENT' });
  assert.equal(await seedWorktreeState(root, worktree), false, 'an existing worktree state is never overwritten');
});
test("a worktree's first session starts from the main folder's screenshots, so untouched screens stay pre-existing", async t => {
  const { root, worktree } = await repo(t),
    same = 'a'.repeat(64),
    other = 'b'.repeat(64);
  const visual = sha => ({
    gate: { status: 'Needs review', revision: 'r1', reasons: [], scope: 's' },
    checks: [],
    findings: [],
    visualReview: {
      configured: true,
      status: 'findings',
      findings: [
        {
          imageId: 'categories-1440x1000',
          dimension: 'contrast',
          severity: 'medium',
          title: 'Disabled button text has low contrast',
          expected: 'a',
          actual: 'b',
        },
      ],
      opportunities: [],
      views: ['categories-1440x1000'],
      imageReceipts: [{ id: 'categories-1440x1000', sha256: sha }],
    },
    reviewedScopes: 1,
    totalScopes: 1,
    coverageLimits: [],
    pendingMutation: false,
    stopReason: null,
  });
  const deps = r => ({
    env: {},
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    runTask: async s => {
      s.status = 'needs_review';
      return s;
    },
    statusReport: async () => r,
  });
  const stop = (cwd, session) => ({
    session_id: session,
    transcript_path: 't',
    cwd,
    hook_event_name: 'Stop',
    stop_hook_active: false,
  });
  const main = await runGate({ harness: 'claude', input: stop(root, 's0'), root, deps: deps(visual(same)) });
  assert.equal(main.decision, 'continue', "the main folder's own first session has no baseline");
  const first = await runGate({ harness: 'claude', input: stop(worktree, 's1'), root, deps: deps(visual(same)) });
  assert.equal(
    first.kind,
    'session_verified',
    'same pixels as the main folder ended with: the finding predates the worktree session',
  );
  assert.deepEqual(JSON.parse(await readFile(join(worktree, '.chalko/gate.json'), 'utf8')).carriedViews, {
    'categories-1440x1000': same,
  });
  const { worktree: second } = await (async () => {
    const w = join(root, '.claude', 'worktrees', 'w2');
    await new Promise((ok, no) =>
      execFile('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'w2', w], e => (e ? no(e) : ok())),
    );
    return { worktree: await realpath(w) };
  })();
  const changed = await runGate({ harness: 'claude', input: stop(second, 's2'), root, deps: deps(visual(other)) });
  assert.equal(changed.decision, 'continue', "changed pixels in the worktree: the finding is the session's");
});
test('the worktree baseline accepts only well-formed screenshot hashes and never overwrites worktree gate state', async t => {
  const { root, worktree } = await repo(t),
    { readWorktreeBaseline, viewHashes } = await import('../scripts/chalko/worktree.mjs');
  assert.equal(viewHashes({ a: 'x' }), null);
  assert.equal(viewHashes([]), null);
  assert.deepEqual(viewHashes({ a: 'c'.repeat(64), b: 7 }), { a: 'c'.repeat(64) });
  await mkdir(join(root, '.chalko'), { recursive: true });
  await writeFile(join(root, '.chalko/task.json'), JSON.stringify({ root }));
  await writeFile(join(root, '.chalko/gate.json'), JSON.stringify({ schema: 1, endViews: { v: 'f'.repeat(64) } }));
  await writeOwnerRecord(root, 'gate', {
    schema: 1,
    cycleId: 'c1',
    rounds: 0,
    sentImprovements: [],
    history: [],
    endViews: { v: 'd'.repeat(64) },
    endHashes: { 'a.js': 'e'.repeat(64) },
  });
  assert.equal(await seedWorktreeState(root, worktree), true);
  assert.deepEqual(
    await readWorktreeBaseline(worktree),
    { endViews: { v: 'd'.repeat(64) } },
    "endHashes stay behind: the worktree has no copy of the main folder's uncommitted files",
  );
});
test('an installed gate with a fixed --root runs on the worktree the session stopped in', async t => {
  const { root, worktree } = await repo(t),
    roots = [];
  const r = {
    gate: { status: 'Verified', revision: 'r1', reasons: [], scope: 's' },
    checks: [],
    findings: [],
    visualReview: { configured: false, findings: [], opportunities: [], views: [] },
    reviewedScopes: 1,
    totalScopes: 1,
    coverageLimits: [],
    pendingMutation: false,
    stopReason: null,
  };
  const deps = {
    env: {},
    regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
    runTask: async s => {
      roots.push(s.root);
      s.status = 'verified';
      return s;
    },
    statusReport: async () => r,
  };
  const run = await runGate({
    harness: 'claude',
    input: { session_id: 's1', transcript_path: 't', cwd: worktree, hook_event_name: 'Stop', stop_hook_active: false },
    root,
    deps,
  });
  assert.equal(run.kind, 'verified');
  assert.deepEqual(roots, [worktree]);
  assert.ok(JSON.parse(await readFile(join(worktree, '.chalko/gate.json'), 'utf8')).sessionId === 's1');
});
