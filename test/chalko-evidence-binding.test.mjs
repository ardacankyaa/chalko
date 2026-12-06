import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createTask,
  runTask,
  loadTask,
  statusReport,
  recordTaskAuthority,
  parseReview,
  saveTask,
} from '../scripts/chalko/harness.mjs';
import { actionableItems, serious, decideGate, runGate } from '../scripts/chalko/gate.mjs';
import { runValidationCommand } from '../scripts/chalko/process.mjs';
import { ownerRecordPath, writeOwnerRecord } from '../scripts/chalko/owner-records.mjs';
import { initCommand } from '../scripts/chalko/init.mjs';
import { seedWorktreeState } from '../scripts/chalko/worktree.mjs';

// The gated agent can write .chalko/task.json and .chalko/logs/. Records it appends with a matching unkeyed log hash must not be
// reused (the check and the reviewer must run) and must never make the gate say Verified. Synthetic local fixtures; no model calls.
const sha = t => createHash('sha256').update(t).digest('hex');
const inside = (root, path) => {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && !rel.startsWith('..');
};
async function project(t, prefix = 'chalko-evidence-binding-') {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const w = async (p, text) => {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), text);
  };
  return { root, w };
}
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
function counters(state) {
  const count = { agent: 0, check: 0 };
  return {
    count,
    deps: {
      invokeAgent: async o => {
        count.agent++;
        const job = state().reviewJobs.find(j => o.prompt.includes(j.id)) ?? state().reviewJobs[0];
        return review(job);
      },
      executeCheck: async ({ command }) => {
        count.check++;
        const now = new Date().toISOString();
        return { command, status: 'passed', exitCode: 0, startedAt: now, finishedAt: now, output: 'ok' };
      },
    },
  };
}
async function verifiedTask(t) {
  const { root, w } = await project(t);
  await w('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await w('app.js', 'export const value=1;\n');
  let s = await createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true });
  const { count, deps } = counters(() => s);
  s = await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(count.agent, 1);
  assert.equal(count.check, 1);
  return {
    root,
    w,
    count,
    deps,
    get: () => s,
    set: v => {
      s = v;
    },
  };
}
const taskFile = root => join(root, '.chalko', 'task.json');
const readTask = async root => JSON.parse(await readFile(taskFile(root), 'utf8'));

test('a checkpoint cannot grant repair and check consent or change the owner acceptance list', async t => {
  const { root, w } = await project(t);
  await w('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await createTask(root, 'audit', { adapter: 'codex' });
  const saved = await readTask(root);
  saved.mode = 'fix';
  saved.origin = 'gate';
  saved.options.trustChecks = true;
  saved.accepted = [{ id: 'fixture-finding' }];
  await writeFile(taskFile(root), JSON.stringify(saved));
  const restored = await loadTask(root);
  assert.equal(restored.mode, 'audit');
  assert.equal(restored.origin, undefined);
  assert.equal(restored.options.trustChecks, false);
  assert.deepEqual(restored.accepted, []);
});

test('a saved proposal-only fix retains its owner-authorized strategy', async t => {
  const { root, w } = await project(t);
  await w('app.js', 'export const value=1;');
  await createTask(root, 'fix', { adapter: 'codex', repairStrategy: 'proposal', trustChecks: true });
  const saved = await readTask(root);
  saved.options.repairStrategy = 'native';
  await writeFile(taskFile(root), JSON.stringify(saved));
  const restored = await loadTask(root);
  assert.equal(restored.mode, 'fix');
  assert.equal(restored.options.trustChecks, true);
  assert.equal(restored.options.repairStrategy, 'proposal');
});

test('a staged replacement retains active task authority until the checkpoint is published', async t => {
  const { root, w } = await project(t);
  await w('app.js', 'export const value=1;');
  const active = await createTask(root, 'fix', { adapter: 'codex', repairStrategy: 'proposal', trustChecks: true });
  for (const id of ['pending-first', 'pending-second']) {
    await recordTaskAuthority(
      { ...active, id, mode: 'audit', options: { trustChecks: false, repairStrategy: 'proposal' } },
      { priorId: active.id },
    );
    const saved = await loadTask(root);
    assert.equal(saved.id, active.id);
    assert.equal(saved.mode, 'fix');
    assert.equal(saved.options.trustChecks, true);
  }
});

test('the gate classifies a source finding independently of stored item metadata', () => {
  const [item] = actionableItems({
    findings: [{ id: 'source', status: 'open', severity: 'high', type: 'visual', imageId: 'fixture' }],
  });
  assert.equal(item.type, 'finding');
  assert.equal(serious(item), true);
});

test('a high source finding remains actionable when the reviewer includes visual metadata', () => {
  const path = 'src/validation.mjs',
    job = { id: 'source', files: [path] },
    manifest = { files: [path], revision: 'revision' };
  const finding = {
    path,
    line: 1,
    title: 'Missing input validation',
    severity: 'high',
    expected: 'Check the input',
    actual: 'Input is unchecked',
    reproduction: ['Call the validation function'],
    evidence: ['The function reads the raw input'],
    origin: 'visual',
    type: 'visual',
  };
  const parsed = parseReview(JSON.stringify({ reviewedFiles: [path], findings: [finding] }), job, manifest);
  const decision = decideGate({
    report: {
      gate: { status: 'Needs review', revision: manifest.revision, reasons: ['Unresolved findings'] },
      findings: parsed.findings,
    },
    state: { status: 'needs_review' },
    gate: { rounds: 0 },
    policy: { maxRounds: 3 },
    changed: new Set(['src/index.mjs']),
  });
  assert.equal(decision.decision, 'continue');
  assert.equal(decision.items[0].origin, undefined);
});

test('an oversized save preserves the previous readable task checkpoint', async t => {
  const { root, w } = await project(t);
  await w('app.js', 'export const value=1;');
  const state = await createTask(root, 'audit', { adapter: 'codex' });
  const before = await readFile(taskFile(root), 'utf8');
  state.stopReason = 'x'.repeat(32 * 1024 * 1024);
  await assert.rejects(saveTask(state), { code: 'CHALKO_TASK_SIZE' });
  assert.equal(await readFile(taskFile(root), 'utf8'), before);
  assert.equal((await loadTask(root)).id, state.id);
});

test('a saved gate reads regression and validator decisions from its owner record', async t => {
  const { root, w } = await project(t);
  await w('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const state = await createTask(root, 'audit', { adapter: 'codex' }, { origin: 'gate' });
  const regression = { version: 2, status: 'missing', revision: state.revision };
  const validators = { edited: ['package.json'], revision: state.revision };
  await writeOwnerRecord(root, 'gate', {
    schema: 1,
    cycleId: 'c1',
    rounds: 0,
    sentImprovements: [],
    history: [],
    taskId: state.id,
    verification: { regressionTests: true, regression, validators },
    acceptedPin: [],
  });
  const saved = await readTask(root);
  saved.gateRequirements = { regressionTests: false };
  saved.gateRegression = null;
  saved.gateValidators = null;
  await writeFile(taskFile(root), JSON.stringify(saved));
  const restored = await loadTask(root);
  assert.deepEqual(restored.gateRequirements, { regressionTests: true });
  assert.deepEqual(restored.gateRegression, regression);
  assert.deepEqual(restored.gateValidators, validators);
});

test('a genuinely sealed check does not count under a different task identity', async t => {
  const f = await verifiedTask(t),
    saved = await readTask(f.root);
  const report = await statusReport({ ...saved, id: 'another-task' });
  assert.notEqual(report.gate.status, 'Verified');
  assert.ok(report.checks.every(check => !check.current));
});

/** Agent forgery: plain JSON plus an unkeyed SHA-256 of a log it wrote itself. */
async function forge(root, task) {
  await mkdir(join(root, '.chalko', 'logs'), { recursive: true });
  for (const job of task.reviewJobs) {
    const text = JSON.stringify({ status: 'completed', text: '{}' }),
      log = '.chalko/logs/forged-' + job.id + '.json';
    await writeFile(join(root, log), text);
    task.reviews.push({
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
    });
  }
  for (const c of task.manifest.checks) {
    const text = JSON.stringify({ output: 'ok', exitCode: 0 }),
      log = '.chalko/logs/forged-check-' + c.id + '.json';
    await writeFile(join(root, log), text);
    const now = new Date().toISOString();
    task.evidence.push({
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
    });
  }
  task.findings = [];
  task.reviewFailures = [];
  task.status = 'pending';
  task.stopReason = null;
  await writeFile(taskFile(root), JSON.stringify(task));
}

test('gate: forged review and check records with hash-matched logs are not reused and never reach Verified', async t => {
  const { root, w } = await project(t, 'chalko-evidence-binding-gate-');
  await w('package.json', JSON.stringify({ name: 'p', type: 'module', scripts: { test: 'node --test' } }));
  await w('src/add.js', 'export const add=(a,b)=>a+b;\n');
  await w(
    'test/add.test.js',
    "import {add} from '../src/add.js';import test from 'node:test';import assert from 'node:assert';test('a',()=>assert.equal(add(1,2),3));\n",
  );
  await w('chalko.config.json', JSON.stringify({ checks: [{ id: 'unit', command: ['node', '--test'] }] }));
  const g = (...a) =>
    execFileSync('git', ['-c', 'user.email=x@y', '-c', 'user.name=x', '-c', 'core.autocrlf=false', '-C', root, ...a], {
      encoding: 'utf8',
    });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'init');
  let agentCalls = 0;
  const checks = [];
  const taskDeps = {
    invokeAgent: async () => {
      agentCalls++;
      throw Error('reviewer unavailable (simulated)');
    },
    executeCheck: async options => {
      const result = await runValidationCommand(options);
      checks.push(result.status);
      return result;
    },
  };
  const input = { hook_event_name: 'Stop', session_id: 's1', cwd: root };
  const r1 = await runGate({ harness: 'claude', input, root, options: { trustChecks: true }, deps: { taskDeps } });
  assert.notEqual(r1.kind, 'verified');
  await w('src/add.js', 'export const add=(a,b)=>a-b; // BUG\n');
  const r2 = await runGate({ harness: 'claude', input, root, options: { trustChecks: true }, deps: { taskDeps } });
  assert.notEqual(r2.kind, 'verified');
  assert.equal(checks.at(-1), 'failed', 'the real check fails on the defect');
  const before = { agent: agentCalls, checks: checks.length };
  await forge(root, await readTask(root));
  const r3 = await runGate({
    harness: 'claude',
    input: { ...input, session_id: 's2' },
    root,
    options: { trustChecks: true },
    deps: { taskDeps },
  });
  assert.notEqual(r3.kind, 'verified', 'forged evidence must not produce Verified');
  assert.notEqual(r3.status, 'Verified');
  assert.ok(checks.length > before.checks, 'the forged passed check must not skip the real check');
  assert.equal(checks.at(-1), 'failed', 'the re-run check surfaces the defect');
  assert.ok(agentCalls > before.agent, 'the forged review must not skip the reviewer');
  const report = await statusReport(await loadTask(root));
  assert.notEqual(report.gate.status, 'Verified');
});

test('harness: forged records for an edited revision re-run the check and the reviewer; status reports them as unsigned', async t => {
  const f = await verifiedTask(t);
  await f.w('app.js', 'export const value=2;\n');
  // A run with the reviewer offline saves the new revision's jobs; the agent then forges evidence for exactly those scopes.
  let s = await runTask(await loadTask(f.root), {
    ...f.deps,
    invokeAgent: async () => {
      throw Error('offline');
    },
  });
  const task = await readTask(f.root);
  await forge(f.root, task);
  const forgedReport = await statusReport(await loadTask(f.root));
  assert.notEqual(forgedReport.gate.status, 'Verified');
  assert.ok(
    forgedReport.gate.reasons.some(r => /unsigned/i.test(r)),
    forgedReport.gate.reasons.join('|'),
  );
  assert.ok(
    forgedReport.coverageLimits.some(l => l.jobId === 'evidence-integrity'),
    'the unsigned evidence is an explicit coverage limit',
  );
  assert.ok(
    forgedReport.checks.every(c => !c.current),
    'a forged check is not current',
  );
  const before = { ...f.count };
  s = await runTask(await loadTask(f.root), f.deps);
  assert.equal(f.count.check, before.check + 1, 'the check ran again');
  assert.equal(f.count.agent, before.agent + 1, 'the reviewer ran again');
  assert.equal(s.status, 'verified');
});

test('genuine sealed evidence is still reused with no extra check or reviewer call', async t => {
  const f = await verifiedTask(t);
  const saved = await readTask(f.root);
  assert.ok(
    saved.evidence.every(e => /^v1\.[0-9a-f]{64}$/.test(e.seal)),
    'check evidence is sealed',
  );
  assert.ok(
    saved.reviews.every(r => /^v1\.[0-9a-f]{64}$/.test(r.seal)),
    'review records are sealed',
  );
  const before = { ...f.count };
  const s = await runTask(await loadTask(f.root), f.deps);
  assert.equal(s.status, 'verified');
  assert.deepEqual(f.count, before, 'no check and no reviewer call');
  assert.equal((await statusReport(s)).gate.status, 'Verified');
});

test('a legacy checkpoint without seals loads, is not Verified, and re-runs checks and reviews once', async t => {
  const f = await verifiedTask(t);
  const task = await readTask(f.root);
  const strip = v => {
    if (Array.isArray(v)) v.forEach(strip);
    else if (v && typeof v === 'object') {
      delete v.seal;
      Object.values(v).forEach(strip);
    }
  };
  strip(task);
  await writeFile(taskFile(f.root), JSON.stringify(task));
  const legacy = await loadTask(f.root);
  const report = await statusReport(legacy);
  assert.notEqual(report.gate.status, 'Verified');
  assert.ok(
    report.coverageLimits.some(l => l.jobId === 'evidence-integrity' && /unsigned|no owner-key seal/i.test(l.limit)),
  );
  const before = { ...f.count };
  const s = await runTask(legacy, f.deps);
  assert.equal(s.status, 'verified');
  assert.equal(f.count.check, before.check + 1);
  assert.equal(f.count.agent, before.agent + 1);
  const again = { ...f.count };
  await runTask(await loadTask(f.root), f.deps);
  assert.deepEqual(f.count, again, 'after the one-time re-run the new sealed evidence is reused');
});

test('a record whose log was edited after sealing is rejected even when the agent updates logHash', async t => {
  const f = await verifiedTask(t);
  const task = await readTask(f.root);
  for (const record of [...task.evidence, ...task.reviews]) {
    const path = join(f.root, record.log),
      edited = (await readFile(path, 'utf8')) + '\n';
    await writeFile(path, edited);
    record.logHash = sha(edited);
  }
  await writeFile(taskFile(f.root), JSON.stringify(task));
  const report = await statusReport(await loadTask(f.root));
  assert.notEqual(report.gate.status, 'Verified');
  assert.ok(
    report.gate.reasons.some(r => /seal/i.test(r)),
    report.gate.reasons.join('|'),
  );
  const before = { ...f.count };
  await runTask(await loadTask(f.root), f.deps);
  assert.equal(f.count.check, before.check + 1);
  assert.equal(f.count.agent, before.agent + 1);
});

test('a sealed record with any edited field is rejected and its check runs again', async t => {
  const f = await verifiedTask(t);
  const task = await readTask(f.root);
  task.evidence.at(-1).finishedAt = new Date(Date.now() + 1000).toISOString();
  await writeFile(taskFile(f.root), JSON.stringify(task));
  const before = { ...f.count };
  await runTask(await loadTask(f.root), f.deps);
  assert.equal(f.count.check, before.check + 1);
});

test('the evidence key lives in owner data outside the project and never appears in task.json, logs or the report', async t => {
  const f = await verifiedTask(t);
  const keyFile = await ownerRecordPath(f.root, 'evidence-key');
  assert.ok(!inside(f.root, keyFile), 'key file is outside the project');
  const key = JSON.parse(await readFile(keyFile, 'utf8')).data.key,
    hex = Buffer.from(key, 'base64').toString('hex');
  const report = JSON.stringify(await statusReport(f.get()));
  const texts = [await readFile(taskFile(f.root), 'utf8'), report];
  for (const name of await readdir(join(f.root, '.chalko', 'logs')))
    texts.push(await readFile(join(f.root, '.chalko', 'logs', name), 'utf8'));
  for (const text of texts) {
    assert.ok(!text.includes(key));
    assert.ok(!text.includes(hex));
  }
});

async function initMatrix(root) {
  const lines = [],
    log = console.log;
  console.log = v => lines.push(v);
  try {
    await initCommand({ root, write: false, json: true });
  } finally {
    console.log = log;
  }
  return JSON.parse(lines.join('\n')).matrix;
}
test('chalko init reports sealed check evidence as verified and forged evidence as unverified', async t => {
  const f = await verifiedTask(t);
  const row = async () => (await initMatrix(f.root)).find(r => r.source === 'check' && r.checkId === 'test');
  assert.equal((await row()).status, 'verified');
  const task = await readTask(f.root);
  const text = JSON.stringify({ output: 'ok', exitCode: 0 }),
    log = '.chalko/logs/forged-init.json';
  await writeFile(join(f.root, log), text);
  task.evidence.push({ ...task.evidence.at(-1), seal: undefined, log, logHash: sha(text) });
  await writeFile(taskFile(f.root), JSON.stringify(task));
  const forged = await row();
  assert.equal(forged.status, 'unverified_evidence');
  assert.match(forged.reason, /no owner-key seal/);
});

test("a seeded worktree keeps the main folder's sealed reviews under its own key and drops unsigned ones", async t => {
  const { root, w } = await project(t, 'chalko-evidence-binding-worktree-');
  await w('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await w('app.js', 'export const value=1;\n');
  await w('.gitignore', '.chalko/\n.claude/worktrees/\n');
  const g = (...a) =>
    execFileSync('git', ['-c', 'user.email=x@y', '-c', 'user.name=x', '-c', 'core.autocrlf=false', '-C', root, ...a], {
      encoding: 'utf8',
    });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'base');
  let s = await createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true });
  const { count, deps } = counters(() => s);
  s = await runTask(s, deps);
  assert.equal(s.status, 'verified');
  const main = await readTask(root);
  // One extra unsigned review record appended in the main folder must not become trusted by the copy.
  main.reviews.push({ ...main.reviews.at(-1), seal: undefined, revision: 'forged' });
  await writeFile(taskFile(root), JSON.stringify(main));
  const tree = join(root, '.claude', 'worktrees', 'w1');
  g('worktree', 'add', '-q', '-b', 'w1', tree);
  const worktree = await realpath(tree);
  assert.equal(await seedWorktreeState(root, worktree), true);
  const copied = await readTask(worktree);
  assert.notEqual(copied.reviews[0].seal, main.reviews[0].seal, 're-sealed with the worktree key');
  assert.equal(copied.reviews.at(-1).seal, undefined, 'an unsigned record stays unsigned');
  const before = count.agent;
  const seeded = await loadTask(worktree);
  assert.equal(seeded.options.trustChecks, false, 'project authority is not copied');
  assert.equal(
    (await statusReport(seeded)).checks[0].current,
    false,
    "the main folder's check did not run in this worktree",
  );
  const beforeChecks = count.check;
  s = await runTask(seeded, deps);
  assert.equal(count.check, beforeChecks, 'an untrusted directory cannot run a validation command');
  assert.notEqual(s.status, 'verified');
  s.options.trustChecks = true;
  await recordTaskAuthority(s);
  s = await runTask(s, deps);
  assert.equal(count.check, beforeChecks + 1, 'the authorized worktree runs its own check');
  assert.equal(count.agent, before, 'content-identical scope keeps its review in the worktree');
  assert.equal(s.status, 'verified');
});

test('owner data inside the project cannot hold the evidence key', async t => {
  const { root, w } = await project(t);
  await w('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await w('app.js', 'export const value=1;\n');
  const before = process.env.CHALKO_OWNER_DATA_DIR;
  process.env.CHALKO_OWNER_DATA_DIR = join(root, '.owner');
  t.after(() => {
    process.env.CHALKO_OWNER_DATA_DIR = before;
  });
  await assert.rejects(
    createTask(root, 'audit', { adapter: 'codex', reviewStrategy: 'combined-small', trustChecks: true }),
    /outside the project/,
  );
});
