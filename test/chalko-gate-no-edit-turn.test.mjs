import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { runGate, gateCommand, snapshotUnchanged } from '../scripts/chalko/gate.mjs';
// A question-only turn changes no file. Git alone cannot tell it from an agent that committed its work before its first stop, so both
// counted every finding as the session's own; the pre-prompt snapshot (Claude Code and Codex) tells them apart. Synthetic fixtures only.
async function project(t) {
  const owner = await realpath(await mkdtemp(join(tmpdir(), 'chalko-owner-')));
  const before = process.env.CHALKO_OWNER_DATA_DIR;
  process.env.CHALKO_OWNER_DATA_DIR = owner;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-noedit-')));
  t.after(async () => {
    if (before === undefined) delete process.env.CHALKO_OWNER_DATA_DIR;
    else process.env.CHALKO_OWNER_DATA_DIR = before;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    await rm(owner, { recursive: true, force: true, maxRetries: 5 });
  });
  const git = (...a) =>
    new Promise((ok, no) =>
      execFile(
        'git',
        ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.autocrlf=false', '-C', root, ...a],
        e => (e ? no(e) : ok()),
      ),
    );
  await writeFile(join(root, 'main.js'), 'export const v=1;\n');
  await writeFile(join(root, 'other.js'), 'export const w=1;\n');
  await git('init', '-q');
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  return { root, git };
}
const finding = {
  id: 'old1',
  status: 'open',
  severity: 'medium',
  path: 'other.js',
  line: 1,
  title: 'Older medium issue',
  expected: 'e',
  actual: 'a',
};
const report = {
  gate: { status: 'Needs review', revision: 'r1', reasons: ['Unresolved findings'], scope: 's' },
  checks: [],
  findings: [finding],
  visualReview: { configured: false, status: 'not_configured', findings: [], opportunities: [], views: [] },
  reviewedScopes: 1,
  totalScopes: 1,
  coverageLimits: [],
  stopReason: null,
};
const deps = {
  env: {},
  regressionCoverage: async () => ({ status: 'not_needed', behavior: [], tests: [] }),
  runTask: async s => {
    s.status = 'needs_review';
    return s;
  },
  statusReport: async () => structuredClone(report),
};
async function prompt(harness, root) {
  const turn = harness === 'codex' ? { turn_id: 'T1' } : {};
  assert.deepEqual(
    await gateCommand(['--harness', harness, '--root', root, '--capture-baseline'], {
      stdin: Readable.from([
        JSON.stringify({ session_id: 'S', cwd: root, hook_event_name: 'UserPromptSubmit', ...turn }),
      ]),
      deps,
    }),
    {},
  );
  return () =>
    runGate({
      harness,
      input: { session_id: 'S', cwd: root, hook_event_name: 'Stop', stop_hook_active: false, ...turn },
      root,
      deps,
    });
}
for (const harness of ['claude', 'codex']) {
  test(
    harness +
      ': a turn that changed nothing since its prompt is not sent back for an older medium finding in an untouched file',
    async t => {
      const { root } = await project(t),
        stop = await prompt(harness, root);
      const result = await stop();
      assert.equal(result.decision, 'allow');
      assert.equal(result.kind, 'session_verified');
      assert.match(
        result.output.systemMessage ?? '',
        /older item\(s\) in files or screens this session did not change/,
      );
    },
  );
  test(harness + ": work committed before the first stop still counts as the session's own", async t => {
    const { root, git } = await project(t),
      stop = await prompt(harness, root);
    await writeFile(join(root, 'other.js'), 'export const w=2;\n');
    await git('commit', '-qam', 'agent work');
    const result = await stop();
    assert.equal(result.decision, 'continue', 'the snapshot shows other.js changed after the prompt');
    assert.match(result.output.reason ?? result.output.systemMessage ?? '', /other\.js:1 Older medium issue/);
  });
}
test('the snapshot comparison needs a complete snapshot with the same files and hashes', () => {
  const files = { 'a.js': '1'.repeat(64), 'b.js': '2'.repeat(64) };
  assert.equal(snapshotUnchanged({ files }, { ...files }), true);
  assert.equal(
    snapshotUnchanged({ files }, { ...files, '.chalko/task.json': '3'.repeat(64) }),
    true,
    'harness-private files are not part of the snapshot',
  );
  assert.equal(snapshotUnchanged({ files }, { ...files, 'c.js': '3'.repeat(64) }), false, 'an added file');
  assert.equal(snapshotUnchanged({ files }, { 'a.js': files['a.js'] }), false, 'a removed file');
  assert.equal(snapshotUnchanged({ files }, { ...files, 'b.js': '4'.repeat(64) }), false, 'a changed file');
  assert.equal(snapshotUnchanged({ files: null }, files), false, 'an incomplete snapshot');
  assert.equal(snapshotUnchanged(null, files), false);
});
