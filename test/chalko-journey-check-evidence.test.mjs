import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createTask, loadTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
import { gateCommand, runGate } from '../scripts/chalko/gate.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';

const CLI = join(process.cwd(), 'scripts/chalko.mjs');
const USAGE = { inputTokens: 2, outputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, scope: 'call' };

async function cleanReview(o) {
  const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  const criteria = JSON.parse(o.prompt.split('Required criteria paths: ')[1].split('\n')[0]);
  const objMatch = o.prompt.match(/reviewedObjectives: (\[[^\]]+\])/);
  const reviewedObjectives = objMatch ? JSON.parse(objMatch[1]) : undefined;
  return {
    status: 'completed',
    usage: USAGE,
    text: JSON.stringify({
      findings: [],
      reviewedFiles: files,
      reviewedCriteria: criteria,
      ...(reviewedObjectives ? { reviewedObjectives } : {}),
      summary: 'Synthetic clean review.',
    }),
  };
}

function journeyJson(expected = 'Paid', extraCriterion = '') {
  return (
    JSON.stringify(
      {
        schema: 1,
        id: 'checkout-flow',
        criterion: 'Clicking Pay confirms the order.' + extraCriterion,
        steps: [
          { action: 'click', target: { role: 'button', name: 'Pay' } },
          { action: 'assertText', target: { selector: '#status' }, expected },
        ],
      },
      null,
      2,
    ) + '\n'
  );
}

async function setupFixture(t, { mutateDuringCheck = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-journey-ev-'));
  const ext = await mkdtemp(join(tmpdir(), 'chalko-journey-cnt-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(ext, { recursive: true, force: true });
  });
  const testCounter = join(ext, 'test-count.txt');
  const uiCounter = join(ext, 'ui-count.txt');
  await writeFile(testCounter, '0');
  await writeFile(uiCounter, '0');

  execFileSync('git', ['init', '-q', root], { windowsHide: true });
  await writeFile(join(root, '.gitignore'), 'checks/added/\n.chalko/\n');
  await mkdir(join(root, 'checks', 'added'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'journey-ev', type: 'module' }));
  await writeFile(join(root, 'app.js'), 'export const orderTotal = 10;\n');
  await writeFile(
    join(root, 'checks', 'unit.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs';\nconst f = ${JSON.stringify(testCounter)};\nwriteFileSync(f, String(Number(readFileSync(f, 'utf8')) + 1));\n`,
  );
  await writeFile(
    join(root, 'checks', 'ui-journeys.mjs'),
    `import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const f = ${JSON.stringify(uiCounter)};
writeFileSync(f, String(Number(readFileSync(f, 'utf8')) + 1));
if (existsSync('checks/added')) {
  for (const name of readdirSync('checks/added').filter(n => n.endsWith('.journey.json'))) {
    const plan = JSON.parse(readFileSync(join('checks/added', name), 'utf8'));
    if (${JSON.stringify(mutateDuringCheck)}) {
      plan.criterion += ' [mutated]';
      writeFileSync(join('checks/added', name), JSON.stringify(plan, null, 2));
    }
    const assertStep = plan.steps.find(s => s.action === 'assertText');
    if (assertStep && assertStep.expected !== 'Paid') {
      console.error('Journey expected mismatch:', assertStep.expected);
      process.exit(1);
    }
  }
}
`,
  );
  await writeFile(join(root, 'checks', 'added', 'checkout-flow.journey.json'), journeyJson('Paid'));
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify(
      {
        ui: false,
        checks: [
          { id: 'test', command: [process.execPath, 'checks/unit.mjs'] },
          { id: 'ui-journeys', command: [process.execPath, 'checks/ui-journeys.mjs'], journeys: true },
        ],
      },
      null,
      2,
    ),
  );

  const counts = async () => ({
    test: Number(await readFile(testCounter, 'utf8')),
    ui: Number(await readFile(uiCounter, 'utf8')),
  });
  return { root, counts };
}

async function runCliJson(args) {
  const r = await runCommand({
    command: [process.execPath, CLI, ...args],
    cwd: process.cwd(),
    timeoutMs: 15000,
    maxOutputBytes: 131072,
  });
  return { exitCode: r.exitCode, json: JSON.parse(r.output), raw: r };
}

test('Stage E in statusReport, chalko status, checkAll cache reuse and chalko init: gitignored journey edit invalidates only journeys:true checks', async t => {
  const { root, counts } = await setupFixture(t);
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  const initialRevision = state.revision;
  await runTask(state, { invokeAgent: cleanReview });
  assert.equal(state.status, 'verified');
  assert.deepEqual(await counts(), { test: 1, ui: 1 });

  const cleanStatus = await runCliJson(['status', root, '--json']);
  assert.equal(cleanStatus.exitCode, 0);
  assert.equal(cleanStatus.json.gate.status, 'Verified');

  const cleanInit = await runCliJson(['init', root, '--json']);
  assert.equal(cleanInit.exitCode, 0);
  assert.equal(cleanInit.json.matrix.find(r => r.source === 'check' && r.checkId === 'test').status, 'verified');
  assert.equal(cleanInit.json.matrix.find(r => r.source === 'check' && r.checkId === 'ui-journeys').status, 'verified');

  // Edit ONLY gitignored journey file: repository source revision stays identical
  await writeFile(
    join(root, 'checks', 'added', 'checkout-flow.journey.json'),
    journeyJson('Paid', ' Updated wording.'),
  );

  const staleReport = await statusReport(await loadTask(root));
  assert.equal(staleReport.gate.revision, initialRevision);
  assert.equal(staleReport.gate.status, 'Needs review');
  assert.ok(staleReport.gate.reasons.includes('Check stale: ui-journeys'), JSON.stringify(staleReport.gate.reasons));
  assert.equal(staleReport.checks.find(c => c.id === 'test').current, true);
  assert.equal(staleReport.checks.find(c => c.id === 'ui-journeys').current, false);

  const staleCli = await runCliJson(['status', root, '--json']);
  assert.equal(staleCli.exitCode, 2);
  assert.equal(staleCli.json.gate.status, 'Needs review');
  assert.ok(staleCli.json.gate.reasons.includes('Check stale: ui-journeys'));

  const staleInit = await runCliJson(['init', root, '--json']);
  assert.equal(staleInit.exitCode, 0);
  assert.equal(staleInit.json.matrix.find(r => r.source === 'check' && r.checkId === 'test').status, 'verified');
  const staleUiInitRow = staleInit.json.matrix.find(r => r.source === 'check' && r.checkId === 'ui-journeys');
  assert.equal(staleUiInitRow.status, 'stale');
  assert.equal(staleUiInitRow.evidence.journeysMatches, false);

  // Resuming re-runs ONLY ui-journeys and preserves the unrelated test check cache
  const resumed = await loadTask(root);
  await runTask(resumed, { invokeAgent: cleanReview });
  assert.equal(resumed.status, 'verified');
  assert.deepEqual(await counts(), { test: 1, ui: 2 });
  assert.equal((await statusReport(resumed)).gate.status, 'Verified');
});

test('Completion gate runGate does not no_changes-skip when gitignored journey changes and fails', async t => {
  const { root, counts } = await setupFixture(t);
  const stopInput = {
    session_id: 's1',
    transcript_path: '/tmp/t.jsonl',
    cwd: root,
    hook_event_name: 'Stop',
    stop_hook_active: false,
  };
  const captureBaseline = () =>
    gateCommand(['--harness', 'claude', '--root', root, '--capture-baseline'], {
      stdin: Readable.from([
        JSON.stringify({ ...stopInput, hook_event_name: 'UserPromptSubmit', prompt: 'Check order.' }),
      ]),
      deps: { env: {} },
    });

  await captureBaseline();
  const first = await runGate({
    harness: 'claude',
    input: stopInput,
    root,
    options: { adapter: 'claude', checksOnly: false, trustChecks: true, requireTests: false },
    deps: { env: {}, taskDeps: { invokeAgent: cleanReview } },
  });
  assert.equal(first.decision, 'allow');
  assert.equal(first.kind, 'verified');
  assert.equal(first.status, 'Verified');
  assert.deepEqual(await counts(), { test: 1, ui: 1 });

  // Edit ONLY gitignored journey so it now fails when re-run, capture a new baseline (same revision!), and runGate
  await writeFile(join(root, 'checks', 'added', 'checkout-flow.journey.json'), journeyJson('Shipped'));
  await captureBaseline();
  const second = await runGate({
    harness: 'claude',
    input: stopInput,
    root,
    options: { adapter: 'claude', checksOnly: false, trustChecks: true, requireTests: false },
    deps: { env: {}, taskDeps: { invokeAgent: cleanReview } },
  });
  assert.notEqual(second.kind, 'no_changes');
  assert.notEqual(second.status, 'Verified');
  assert.equal(second.decision, 'continue');
  assert.deepEqual(await counts(), { test: 1, ui: 3 });
});

test('Adding or deleting gitignored journeys invalidates ui-journeys without invalidating unrelated checks, and self-mutation blocks', async t => {
  const { root, counts } = await setupFixture(t);
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(state, { invokeAgent: cleanReview });
  assert.deepEqual(await counts(), { test: 1, ui: 1 });

  // Adding a second gitignored journey invalidates ui-journeys only
  await writeFile(
    join(root, 'checks', 'added', 'reset-flow.journey.json'),
    JSON.stringify({
      schema: 1,
      id: 'reset-flow',
      criterion: 'Status resets cleanly.',
      steps: [{ action: 'assertVisible', target: { selector: '#status' }, expected: true }],
    }),
  );
  let r = await statusReport(await loadTask(root));
  assert.equal(r.gate.status, 'Needs review');
  assert.equal(r.checks.find(c => c.id === 'test').current, true);
  assert.equal(r.checks.find(c => c.id === 'ui-journeys').current, false);

  await runTask(await loadTask(root), { invokeAgent: cleanReview });
  assert.deepEqual(await counts(), { test: 1, ui: 2 });

  // Deleting all journey files invalidates ui-journeys only
  await unlink(join(root, 'checks', 'added', 'checkout-flow.journey.json'));
  await unlink(join(root, 'checks', 'added', 'reset-flow.journey.json'));
  r = await statusReport(await loadTask(root));
  assert.equal(r.gate.status, 'Needs review');
  assert.equal(r.checks.find(c => c.id === 'test').current, true);
  assert.equal(r.checks.find(c => c.id === 'ui-journeys').current, false);

  await runTask(await loadTask(root), { invokeAgent: cleanReview });
  assert.equal((await statusReport(await loadTask(root))).gate.status, 'Verified');
  assert.deepEqual(await counts(), { test: 1, ui: 3 });

  // Mutating a journey file during execution blocks cleanly
  const mutFixture = await setupFixture(t, { mutateDuringCheck: true });
  const mutTask = await createTask(mutFixture.root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(mutTask, { invokeAgent: cleanReview });
  assert.equal(mutTask.status, 'blocked');
  assert.match(mutTask.stopReason, /Validation changed journey files: ui-journeys/);
});

test('Legacy saved evidence lacking journeysHash on a journeys:true check stays stale', async t => {
  const { root } = await setupFixture(t);
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  await runTask(state, { invokeAgent: cleanReview });
  assert.equal(state.status, 'verified');

  const taskPath = join(root, '.chalko', 'task.json');
  const saved = JSON.parse(await readFile(taskPath, 'utf8'));
  for (const ev of saved.evidence) {
    if (ev.checkId === 'ui-journeys') {
      delete ev.journeysHash;
      delete ev.endJourneysHash;
    }
  }
  await writeFile(taskPath, JSON.stringify(saved, null, 2));

  const rep = await statusReport(await loadTask(root));
  assert.equal(rep.gate.status, 'Needs review');
  assert.ok(rep.gate.reasons.includes('Check stale: ui-journeys'));
  assert.equal(rep.checks.find(c => c.id === 'test').current, true);
  assert.equal(rep.checks.find(c => c.id === 'ui-journeys').current, false);

  const initRep = await runCliJson(['init', root, '--json']);
  assert.equal(initRep.json.matrix.find(r => r.source === 'check' && r.checkId === 'test').status, 'verified');
  assert.equal(initRep.json.matrix.find(r => r.source === 'check' && r.checkId === 'ui-journeys').status, 'stale');
});

test('fix-mode repair of only a gitignored journey re-runs ui-journeys and verifies without source revision change', async t => {
  const { root, counts } = await setupFixture(t);
  await writeFile(join(root, 'checks', 'added', 'checkout-flow.journey.json'), journeyJson('Shipped'));
  const state = await createTask(root, 'fix', {
    adapter: 'codex',
    repairStrategy: 'native',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
  });
  let nativeCalls = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (o.readOnly) return cleanReview(o);
      nativeCalls++;
      await writeFile(join(root, 'checks', 'added', 'checkout-flow.journey.json'), journeyJson('Paid'));
      return { status: 'completed', usage: USAGE, text: 'Updated gitignored checkout-flow journey.' };
    },
  });
  assert.equal(nativeCalls, 1);
  assert.equal(state.status, 'verified');
  assert.equal(state.gate.status, 'Verified');
  assert.deepEqual(await counts(), { test: 1, ui: 3 });
});
