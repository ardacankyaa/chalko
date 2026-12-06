import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { acceptCommand, parseAcceptArguments, readAccepted } from '../scripts/chalko/accept.mjs';
import { gateCommand, recordInstalledPolicy, runGate } from '../scripts/chalko/gate.mjs';
import {
  createTask,
  loadTask,
  readTaskSnapshot,
  recordTaskAuthority,
  runTask,
  statusReport,
} from '../scripts/chalko/harness.mjs';
import {
  ownerEvidenceKeyInfo,
  ownerRecordPath,
  readOwnerRecord,
  removeOwnerRecord,
  writeOwnerRecord,
} from '../scripts/chalko/owner-records.mjs';
import { readWorktreeBaseline, seedWorktreeState } from '../scripts/chalko/worktree.mjs';

const projectId = root =>
  createHash('sha256')
    .update(process.platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex');
const passCheck = async ({ command }) => {
  const now = new Date().toISOString();
  return { command, status: 'passed', exitCode: 0, startedAt: now, finishedAt: now, output: 'ok' };
};
const cleanReview = job => ({
  status: 'completed',
  text: JSON.stringify({
    findings: [],
    reviewedFiles: job.files,
    reviewedCriteria: job.criteriaFiles ?? [],
    reviewedObjectives: job.reviewObjectives ?? [],
  }),
  usage: { inputTokens: 1, outputTokens: 1 },
});
const findingReview = job => ({
  status: 'completed',
  text: JSON.stringify({
    findings: [
      {
        path: 'src/app.mjs',
        line: 1,
        severity: 'high',
        title: 'Open defect',
        expected: 'safe',
        actual: 'unsafe',
        reproduction: ['inspect src/app.mjs'],
        evidence: ['src/app.mjs:1'],
      },
    ],
    reviewedFiles: job.files,
    reviewedCriteria: job.criteriaFiles ?? [],
    reviewedObjectives: job.reviewObjectives ?? [],
  }),
  usage: { inputTokens: 1, outputTokens: 1 },
});
const sink = () => {
  const s = {
    text: '',
    write(chunk) {
      s.text += chunk;
    },
  };
  return s;
};
const git = (cwd, ...args) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'user.email=t@chalko.local', '-c', 'user.name=t', '-c', 'core.autocrlf=false', '-C', cwd, ...args],
      (err, stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message));
        else resolve(stdout);
      },
    );
  });

async function makeProject(t, prefix = 'chalko-owner-integrity-') {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'owner-records-fixture', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'src/app.mjs'), 'export const value = 1;\n');
  return root;
}

async function writeRawEnvelope(root, kind, data) {
  const path = await ownerRecordPath(root, kind);
  await writeFile(path, JSON.stringify({ schema: 1, project: projectId(root), kind, data }), 'utf8');
  return path;
}

test('a malformed gate owner record fails closed instead of letting status report Verified', async t => {
  const root = await makeProject(t, 'chalko-owner-integrity-gate-');
  let s = await createTask(
    root,
    'audit',
    { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true },
    { origin: 'gate' },
  );
  s = await runTask(s, { invokeAgent: async () => findingReview(s.reviewJobs[0]), executeCheck: passCheck });
  const fid = s.findings[0].id;
  assert.equal((await statusReport(await readTaskSnapshot(root))).gate.status, 'Needs review');

  // A gate record without schema, cycleId, rounds, sentImprovements and history must fail validation on load; restoring its
  // acceptedPin as owner authority would hide the open finding.
  await writeRawEnvelope(root, 'gate', {
    taskId: s.id,
    acceptedPin: [{ id: fid }],
    verification: { regressionTests: false, regression: null, validators: { edited: [], revision: s.revision } },
  });
  await assert.rejects(readTaskSnapshot(root), err => err?.name === 'OwnerRecordError' && err?.kind === 'gate');

  // A well-formed cycle with a malformed acceptedPin entry must fail schema validation, not crash later with a TypeError.
  await writeRawEnvelope(root, 'gate', {
    schema: 1,
    cycleId: 'c1',
    harness: 'claude',
    sessionId: 's1',
    taskId: s.id,
    rounds: 0,
    sentImprovements: [],
    history: [],
    acceptedPin: [null],
  });
  await assert.rejects(readTaskSnapshot(root), err => err?.name === 'OwnerRecordError' && err?.kind === 'gate');
});

test('concurrent task-authority updates never drop the active or prior authority', async t => {
  const root = await makeProject(t, 'chalko-owner-integrity-authority-');
  const s0 = await createTask(root, 'audit', {
    adapter: 'codex',
    trustChecks: false,
    improveUX: false,
    repairStrategy: 'proposal',
  });
  const peers = Array.from({ length: 10 }, (_, i) => ({
    id: `task-${i}`,
    root,
    origin: undefined,
    mode: i % 2 ? 'fix' : 'audit',
    options: { trustChecks: i % 2 === 0, improveUX: false, repairStrategy: 'proposal' },
  }));

  await Promise.all(peers.map((st, i) => recordTaskAuthority(st, { priorId: i === 0 ? s0.id : `task-${i - 1}` })));

  const afterChain = await readOwnerRecord(root, 'task-authority');
  assert.ok(afterChain?.current?.taskId, 'current task authority must be present');
  assert.ok(afterChain?.previous?.taskId, 'concurrent RMW must not clobber previous authority to null');
  assert.notEqual(afterChain.current.taskId, afterChain.previous.taskId);

  // An active task re-recording itself while a new task records its authority keeps a valid prior entry.
  const s1 = {
    id: 'active-s1',
    root,
    origin: undefined,
    mode: 'fix',
    options: { trustChecks: true, improveUX: false, repairStrategy: 'proposal' },
  };
  const s2 = {
    id: 'next-s2',
    root,
    origin: undefined,
    mode: 'audit',
    options: { trustChecks: false, improveUX: false, repairStrategy: 'proposal' },
  };
  await recordTaskAuthority(s1, { priorId: s0.id });
  await Promise.all([recordTaskAuthority(s1, { priorId: s1.id }), recordTaskAuthority(s2, { priorId: s1.id })]);
  const afterPair = await readOwnerRecord(root, 'task-authority');
  assert.ok(afterPair?.current?.taskId);
  assert.ok(afterPair?.previous?.taskId, 'prior active authority must remain recorded across concurrent updates');
});

test('a corrupt accepted record is named in the gate report, fails closed for non-interactive accept, and can be cleared atomically only from a terminal', async t => {
  const rootFresh = await makeProject(t, 'chalko-owner-integrity-accepted-');
  const freshAcceptedPath = await ownerRecordPath(rootFresh, 'accepted');
  await writeFile(freshAcceptedPath, '{corrupt', 'utf8');

  const gateOut = await gateCommand(['--harness', 'claude', '--root', rootFresh, '--allow-untested'], {
    stdin: Readable.from([JSON.stringify({ cwd: rootFresh, hook_event_name: 'Stop', session_id: 's-acc' })]),
    deps: { env: {} },
  });
  assert.match(gateOut.systemMessage, /owner record could not be read/i);
  assert.match(gateOut.systemMessage, /accepted/i);
  const reportMd = await readFile(join(rootFresh, '.chalko/gate-report.md'), 'utf8');
  assert.match(reportMd, /accepted/i);
  assert.match(reportMd, /owner record could not be read/i);

  // Non-interactive accept --clear exits 2 and leaves the corrupt record untouched.
  const clearErr = sink();
  const nonTtyClearCode = await acceptCommand(parseAcceptArguments([rootFresh, '--clear']), {
    stdin: { isTTY: false },
    stdout: sink(),
    stderr: clearErr,
  });
  assert.equal(nonTtyClearCode, 2);
  assert.match(clearErr.text, /interactive terminal/i);
  assert.equal(await readFile(freshAcceptedPath, 'utf8'), '{corrupt');

  // Non-interactive accept --list on a corrupt record fails closed with OwnerRecordError instead of reporting a missing checkpoint.
  await assert.rejects(
    acceptCommand(parseAcceptArguments([rootFresh]), { stdin: { isTTY: false }, stdout: sink(), stderr: sink() }),
    err => err?.name === 'OwnerRecordError' && err?.kind === 'accepted',
  );

  // Interactive accept --clear atomically resets the corrupt record, even without a gate checkpoint.
  const clearOut = sink();
  const ttyClearCode = await acceptCommand(parseAcceptArguments([rootFresh, '--clear']), {
    stdin: { isTTY: true },
    stdout: clearOut,
    stderr: sink(),
  });
  assert.equal(ttyClearCode, 0);
  assert.match(clearOut.text, /Cleared all accepted findings/i);
  assert.deepEqual(await readAccepted(rootFresh), []);

  // Non-interactive --list still works on a valid checkpoint and accepted record.
  const rootValid = await makeProject(t, 'chalko-owner-integrity-accepted-list-');
  let s = await createTask(rootValid, 'audit', { adapter: 'codex', trustChecks: true });
  s = await runTask(s, { invokeAgent: async () => findingReview(s.reviewJobs[0]), executeCheck: passCheck });
  const listOut = sink();
  const listCode = await acceptCommand(parseAcceptArguments([rootValid]), {
    stdin: { isTTY: false },
    stdout: listOut,
    stderr: sink(),
  });
  assert.equal(listCode, 0);
  assert.match(listOut.text, new RegExp(s.findings[0].id));
});

test('a missing task-authority record downgrades to least privilege; a corrupt task-authority or worktree-baseline record stops the gate with a report', async t => {
  const root = await makeProject(t, 'chalko-owner-integrity-errors-');
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, repairStrategy: 'proposal' });
  // Missing task-authority downgrades safely to least privilege.
  await removeOwnerRecord(root, 'task-authority');
  const downgraded = await loadTask(root);
  assert.equal(downgraded.mode, 'audit');
  assert.equal(downgraded.options.trustChecks, false);

  // A corrupt task-authority record names that record in the gate stop, not the misleading "checkpoint is unreadable" message.
  await writeFile(await ownerRecordPath(root, 'task-authority'), '{corrupt', 'utf8');
  const gateTaskAuth = await runGate({
    harness: 'claude',
    root,
    input: { cwd: root, hook_event_name: 'Stop', session_id: 's1' },
    deps: {
      env: {},
      runTask: async () => {
        throw Error('must not dispatch');
      },
    },
  });
  assert.equal(gateTaskAuth.kind, 'human');
  assert.match(gateTaskAuth.message, /task-authority/i);
  assert.doesNotMatch(gateTaskAuth.message, /Existing CHALKO checkpoint is unreadable/i);
  await removeOwnerRecord(root, 'task-authority');

  // A corrupt worktree-baseline record makes gateCommand return a human stop and write gate-report.md.
  const rootWt = await makeProject(t, 'chalko-owner-integrity-wt-err-');
  await writeFile(await ownerRecordPath(rootWt, 'worktree-baseline'), '{corrupt', 'utf8');
  const gateWt = await gateCommand(['--harness', 'claude', '--root', rootWt, '--allow-untested'], {
    stdin: Readable.from([JSON.stringify({ cwd: rootWt, hook_event_name: 'Stop', session_id: 's2' })]),
    deps: {
      env: {},
      runTask: async () => {
        throw Error('must not dispatch');
      },
    },
  });
  assert.match(gateWt.systemMessage, /worktree-baseline/i);
  const wtReport = await readFile(join(rootWt, '.chalko/gate-report.md'), 'utf8');
  assert.match(wtReport, /worktree-baseline/i);
});

test('install-policy accepts tracked .agents/skills/*/SKILL.md validators and rejects unsafe paths or unreadable chalko.config.json', async t => {
  const root = await makeProject(t, 'chalko-owner-integrity-install-');
  await mkdir(join(root, '.agents/skills/harness-review'), { recursive: true });
  await writeFile(join(root, '.agents/skills/harness-review/SKILL.md'), '# skill\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'unit', command: ['node', '-e', 'process.exit(0)'] }] }),
  );
  await recordInstalledPolicy(root);
  const stored = await readOwnerRecord(root, 'install-policy');
  assert.ok(stored.validators['.agents/skills/harness-review/SKILL.md']);

  // An install-policy record naming a path outside the project is rejected.
  await writeRawEnvelope(root, 'install-policy', {
    schema: 1,
    policyPin: 'absent',
    validators: { '../outside.js': 'a'.repeat(64) },
  });
  await assert.rejects(
    readOwnerRecord(root, 'install-policy'),
    err => err?.name === 'OwnerRecordError' && err?.kind === 'install-policy',
  );

  // With a valid policy recorded, an unreadable chalko.config.json makes runGate stop for a human instead of crashing.
  await recordInstalledPolicy(root);
  await writeFile(join(root, 'chalko.config.json'), '{bad json');
  const r = await runGate({
    harness: 'antigravity',
    root,
    input: { cwd: root, hook_event_name: 'Stop', session_id: 's-cfg' },
    options: { requireInstallPin: true },
    deps: {
      env: {},
      runTask: async () => {
        throw Error('must not dispatch');
      },
    },
  });
  assert.equal(r.kind, 'human');
  assert.match(r.message, /installed validation policy/i);
});

test('prompt-baseline: Codex capture replaces a corrupt record, the invalidation sentinel stays valid, and corruption after the report does not turn the gate into an error', async t => {
  const root = await makeProject(t, 'chalko-owner-integrity-prompt-');
  const pbPath = await ownerRecordPath(root, 'prompt-baseline');
  await writeFile(pbPath, '{corrupt', 'utf8');

  // Codex UserPromptSubmit overwrites a corrupt prompt-baseline instead of staying stuck on it.
  const codexRes = await gateCommand(['--harness', 'codex', '--root', root, '--capture-baseline'], {
    stdin: Readable.from([
      JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', session_id: 's1', turn_id: 't1' }),
    ]),
    deps: { env: {} },
  });
  assert.deepEqual(codexRes, {});
  const captured = await readOwnerRecord(root, 'prompt-baseline');
  assert.equal(captured.harness, 'codex');
  assert.equal(captured.turnId, 't1');

  // The invalidation sentinel (files: null without policyPin) is a valid record.
  await writeRawEnvelope(root, 'prompt-baseline', {
    schema: 1,
    id: 'sentinel-1',
    harness: 'codex',
    sessionId: 's1',
    turnId: 't1',
    files: null,
  });
  const sentinel = await readOwnerRecord(root, 'prompt-baseline');
  assert.equal(sentinel.files, null);

  // A prompt baseline corrupted after the report is written (when it is closed) must not turn the gate result into kind:'error'.
  await gateCommand(['--harness', 'claude', '--root', root, '--capture-baseline'], {
    stdin: Readable.from([JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', session_id: 'sc' })]),
    deps: { env: {} },
  });
  const r = await runGate({
    harness: 'claude',
    root,
    input: { cwd: root, hook_event_name: 'Stop', session_id: 'sc' },
    options: { allowUntested: true },
    deps: {
      env: {},
      runTask: async st => {
        await writeFile(pbPath, '{corrupt-mid-run', 'utf8');
        st.status = 'verified';
        return st;
      },
      statusReport: async () => ({
        gate: { status: 'Verified', revision: 'r1', reasons: [], scope: 's' },
        checks: [],
        findings: [],
        reviewedScopes: 1,
        totalScopes: 1,
        coverageLimits: [],
      }),
    },
  });
  assert.equal(r.kind, 'verified');
});

test('a corrupt origin accepted record stops worktree seeding with a human report in the worktree', async t => {
  const root = await makeProject(t, 'chalko-owner-integrity-wt-');
  await git(root, 'init', '-q');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-qm', 'init');
  const wt = join(root, '.claude/worktrees/wt1');
  await git(root, 'worktree', 'add', '-q', '-b', 'wt1', wt);
  const wtReal = await realpath(wt);

  // Seeding a worktree copies the origin checkout's owner records; a corrupt origin record must fail closed with a human report,
  // not be skipped silently or crash the gate.
  await mkdir(join(root, '.chalko'), { recursive: true });
  await writeFile(join(root, '.chalko/task.json'), JSON.stringify({ root }));
  await writeFile(await ownerRecordPath(root, 'accepted'), '{corrupt-origin', 'utf8');

  const out = await gateCommand(['--harness', 'claude', '--root', root, '--allow-untested'], {
    stdin: Readable.from([JSON.stringify({ cwd: wtReal, hook_event_name: 'Stop', session_id: 's-wt' })]),
    deps: {
      env: {},
      runTask: async () => {
        throw Error('should not dispatch');
      },
    },
  });
  assert.match(out.systemMessage, /worktree state could not be seeded|accepted/i);
  const report = await readFile(join(wtReal, '.chalko/gate-report.md'), 'utf8');
  assert.match(report, /worktree state could not be seeded|accepted/i);
});

test('schema 1 records with extra fields stay readable, a hard-linked evidence key is rotated without touching other records, and writes leave no .last-valid.json or orphaned .tmp', async t => {
  const root = await makeProject(t, 'chalko-owner-integrity-compat-');
  let s = await createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true });
  s = await runTask(s, { invokeAgent: async () => cleanReview(s.reviewJobs[0]), executeCheck: passCheck });

  // Older schema 1 writers added extra fields; those records must still load.
  await writeOwnerRecord(root, 'gate', {
    schema: 1,
    cycleId: 'legacy-c1',
    harness: 'claude',
    sessionId: 's1',
    taskId: s.id,
    rounds: 1,
    sentImprovements: [],
    history: [],
    legacyNote: 'preserve',
  });
  assert.equal((await readOwnerRecord(root, 'gate')).cycleId, 'legacy-c1');

  // A hard link to the evidence key may have exposed it, so the next creating read rotates the key; other owner records stay intact.
  const keyPath = await ownerRecordPath(root, 'evidence-key');
  await link(keyPath, join(root, 'leaked.json'));
  const rotated = await ownerEvidenceKeyInfo(root, { create: true });
  assert.ok(rotated.key);
  assert.match(rotated.rotated, /hard link/);
  assert.equal((await readOwnerRecord(root, 'gate')).cycleId, 'legacy-c1');

  // A leftover temp file from an interrupted write is removed by the next write of that record, and no backup copy is created.
  const folder = dirname(keyPath);
  const orphan = join(folder, 'gate.json.12345678.tmp');
  await writeFile(orphan, 'stale-tmp', 'utf8');
  await writeOwnerRecord(root, 'gate', {
    schema: 1,
    cycleId: 'legacy-c2',
    harness: 'claude',
    sessionId: 's1',
    taskId: s.id,
    rounds: 2,
    sentImprovements: [],
    history: [],
  });
  const files = await readdir(folder);
  assert.equal(
    files.some(f => f.includes('.last-valid.json')),
    false,
    '.last-valid.json must not be written',
  );
  assert.equal(
    files.includes('gate.json.12345678.tmp'),
    false,
    'orphaned .tmp for that record must be cleaned up under lock',
  );
});
