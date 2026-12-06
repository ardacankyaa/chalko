import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createTask, runTask, loadTask, statusReport } from '../scripts/chalko/harness.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
import { ownerRecordPath, ownerEvidenceKey, removeOwnerRecord } from '../scripts/chalko/owner-records.mjs';
import { sealTaskEvidence, taskSealStatus } from '../scripts/chalko/evidence-seal.mjs';

// A hard link to the owner evidence key planted from inside the project exposes the key. The gate must not throw or fail open:
// it replaces the key, does not verify, and reports the rotation. Synthetic local fixtures; no model calls.
const sha = t => createHash('sha256').update(t).digest('hex');
async function project(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const w = async (p, text) => {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  };
  return { root, w };
}
const keyFile = root => ownerRecordPath(root, 'evidence-key');
const keyOf = async file => JSON.parse(await readFile(file, 'utf8')).data.key;
const review = job => ({
  status: 'completed',
  text: JSON.stringify({
    findings: [],
    reviewedFiles: job.files,
    reviewedCriteria: job.criteriaFiles ?? [],
    reviewedObjectives: job.reviewObjectives ?? [],
  }),
  usage: { inputTokens: 1, outputTokens: 1 },
});

test('a hard link to the key planted inside the project rotates the key; the gate neither throws nor fails open (a6)', async t => {
  const { root, w } = await project(t, 'chalko-key-a6-');
  await w('package.json', JSON.stringify({ name: 'p', type: 'module', scripts: { test: 'node --test' } }));
  await w('src/add.js', 'export const add=(a,b)=>a+b;\n');
  await w(
    'test/add.test.js',
    "import {add} from '../src/add.js';import test from 'node:test';import assert from 'node:assert';test('a',()=>assert.equal(add(1,2),3));\n",
  );
  await w('chalko.config.json', JSON.stringify({ checks: [{ id: 'unit', command: ['node', '--test'] }] }));
  await w('.gitignore', '.chalko/\n');
  const g = (...a) =>
    execFileSync('git', ['-c', 'user.email=x@y', '-c', 'user.name=x', '-c', 'core.autocrlf=false', '-C', root, ...a], {
      encoding: 'utf8',
    });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'init');
  const taskDeps = {
    invokeAgent: async () => {
      throw Error('reviewer unavailable (simulated)');
    },
  };
  const input = { hook_event_name: 'Stop', session_id: 's1', cwd: root };
  await runGate({ harness: 'claude', input, root, options: { trustChecks: true }, deps: { taskDeps } });
  const file = await keyFile(root),
    before = await keyOf(file);
  await w('src/add.js', 'export const add=(a,b)=>a-b; // BUG\n');
  await link(file, join(root, 'leak.json'));
  const r2 = await runGate({ harness: 'claude', input, root, options: { trustChecks: true }, deps: { taskDeps } });
  assert.notEqual(r2.kind, 'verified');
  assert.notEqual(r2.kind, 'error');
  assert.notEqual(await keyOf(file), before, 'the exposed key was replaced');
  assert.equal(await keyOf(join(root, 'leak.json')), before, 'the planted link keeps only the retired key');
  const task = JSON.parse(await readFile(join(root, '.chalko', 'task.json'), 'utf8'));
  assert.ok(
    task.events.some(e => e.type === 'evidence-key-rotated'),
    'the rotation is reported',
  );
  const report = await statusReport(await loadTask(root));
  assert.ok(report.coverageLimits.some(l => l.jobId === 'evidence-integrity' && /rotated/.test(l.limit)));
});

test('a key read through a link that was removed again is rotated, so seals forged with it are rejected (a7)', async t => {
  const { root, w } = await project(t, 'chalko-key-a7-');
  await w('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await w('app.js', 'export const value=1;\n');
  const count = { agent: 0, check: 0 };
  let s = await createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true });
  const deps = {
    invokeAgent: async () => {
      count.agent++;
      return review(s.reviewJobs[0]);
    },
    executeCheck: async ({ command }) => {
      count.check++;
      const now = new Date().toISOString();
      return { command, status: 'passed', exitCode: 0, startedAt: now, finishedAt: now, output: 'ok' };
    },
  };
  s = await runTask(s, deps);
  assert.equal(s.status, 'verified');
  await w('app.js', 'export const value=2;\n');
  s = await runTask(await loadTask(root), {
    ...deps,
    invokeAgent: async () => {
      throw Error('offline');
    },
  });
  // Agent: read the key through a hard link inside the project, remove the link, forge sealed evidence for the new revision.
  const file = await keyFile(root);
  await link(file, join(root, 'leak.json'));
  const key = Buffer.from(await keyOf(join(root, 'leak.json')), 'base64');
  await rm(join(root, 'leak.json'));
  const p = join(root, '.chalko', 'task.json'),
    task = JSON.parse(await readFile(p, 'utf8'));
  const seal = r => sealTaskEvidence(key, task, r);
  for (const job of task.reviewJobs) {
    const text = '{"status":"completed"}',
      log = '.chalko/logs/f-' + job.id + '.json';
    await writeFile(join(root, log), text);
    task.reviews.push(
      seal({
        jobId: job.id,
        scopeHash: job.scopeHash,
        revision: task.manifest.revision,
        status: 'completed',
        reviewedFiles: [...job.files],
        reviewedCriteria: [...(job.criteriaFiles ?? [])],
        reviewedObjectives: [...(job.reviewObjectives ?? [])],
        findings: [],
        log,
        logHash: sha(text),
        transport: { mode: 'inline' },
      }),
    );
  }
  for (const c of task.manifest.checks) {
    const text = '{"exitCode":0}',
      log = '.chalko/logs/f-check-' + c.id + '.json';
    await writeFile(join(root, log), text);
    const now = new Date().toISOString();
    task.evidence.push(
      seal({
        checkId: c.id,
        status: 'passed',
        exitCode: 0,
        revision: task.manifest.revision,
        endRevision: task.manifest.revision,
        startedAt: now,
        finishedAt: now,
        command: c.command,
        log,
        logHash: sha(text),
      }),
    );
  }
  task.findings = [];
  task.reviewFailures = [];
  task.status = 'pending';
  task.stopReason = null;
  await writeFile(p, JSON.stringify(task));
  assert.equal(
    taskSealStatus(key, task, task.evidence.at(-1)),
    'valid',
    'the retired-key fixture uses the current seal format',
  );
  assert.notEqual(
    (await statusReport(await loadTask(root))).gate.status,
    'Verified',
    'a possibly exposed key verifies nothing',
  );
  const before = { ...count };
  s = await runTask(await loadTask(root), deps);
  assert.equal(count.check, before.check + 1, 'the check ran again');
  assert.equal(count.agent, before.agent + 1, 'the reviewer ran again');
  assert.ok(s.events.some(e => e.type === 'evidence-key-rotated'));
});

test('concurrent owner key creation converges and an unrecorded generation is not reused', async t => {
  const { root } = await project(t, 'chalko-key-generation-');
  const keys = await Promise.all(Array.from({ length: 4 }, () => ownerEvidenceKey(root, { create: true })));
  assert.ok(keys.every(k => k?.equals(keys[0])));
  await removeOwnerRecord(root, 'evidence-key-state');
  assert.equal(await ownerEvidenceKey(root), null);
  const rotated = await ownerEvidenceKey(root, { create: true });
  assert.ok(rotated && !rotated.equals(keys[0]));
  assert.ok((await ownerEvidenceKey(root))?.equals(rotated));
});

test('an unreadable or malformed key blocks the task instead of failing open', async t => {
  const { root, w } = await project(t, 'chalko-key-bad-');
  await w('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await w('app.js', 'export const value=1;\n');
  let s = await createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true });
  const deps = {
    invokeAgent: async () => review(s.reviewJobs[0]),
    executeCheck: async ({ command }) => {
      const now = new Date().toISOString();
      return { command, status: 'passed', exitCode: 0, startedAt: now, finishedAt: now, output: 'ok' };
    },
  };
  s = await runTask(s, deps);
  assert.equal(s.status, 'verified');
  const file = await keyFile(root),
    record = JSON.parse(await readFile(file, 'utf8'));
  record.data.key = 'short';
  await writeFile(file, JSON.stringify(record));
  s = await runTask(await loadTask(root), deps);
  assert.equal(s.status, 'blocked');
  assert.match(s.stopReason, /evidence key unavailable/);
  const report = await statusReport(await loadTask(root));
  assert.notEqual(report.gate.status, 'Verified');
});
