import './support/owner-data.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, rename, lstat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, loadTask, runTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
import { hash } from '../scripts/chalko/evidence.mjs';
import { formatStatusLine } from '../scripts/chalko/status-line.mjs';
import { installHooks } from '../scripts/chalko/hooks.mjs';
import { gateCommand } from '../scripts/chalko/gate.mjs';

// Cross-feature guards: flaky-check handling, per-role quota waits, integrity and secret-scan hardening, and moved-checkout handling working together.
// Runs offline with synthetic fixtures and fake providers (zero live calls).
test('flaky check survives reviewer quota wait under --review-agent and resolves cleanly after reset', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-flaky-reviewer-quota-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'app.mjs'), 'export const answer=43;\n');
  await writeFile(join(root, 'checks/public.mjs'), 'process.exit(0);\n');

  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    reviewAdapter: 'codex',
    reviewModels: { standard: { model: 'gpt-review', effort: 'high' } },
    trustChecks: true,
    concurrency: 1,
    repairStrategy: 'native',
    maxIterations: 2,
    maxAgentCalls: 20,
  });

  const retryAt = new Date(Date.now() + 30 * 60000).toISOString();
  let checkCalls = 0,
    repairCalls = 0;
  await runTask(state, {
    executeCheck: async ({ command }) => {
      checkCalls++;
      const nowIso = new Date().toISOString();
      if (checkCalls === 1)
        return {
          command,
          status: 'failed',
          exitCode: 1,
          startedAt: nowIso,
          finishedAt: nowIso,
          output: 'transient flake',
        };
      return { command, status: 'passed', exitCode: 0, startedAt: nowIso, finishedAt: nowIso, output: 'ok' };
    },
    invokeAgent: async o => {
      if (!o.readOnly || o.purpose === 'edit-proposal' || o.purpose === 'visual-diagnosis') {
        repairCalls++;
        return assert.fail('Flaky check + reviewer quota wait must not dispatch repair');
      }
      if (o.adapter === 'codex')
        return { status: 'quota', providerInvoked: true, reason: 'rate_limit', retryAt, usage: null, text: '' };
      return assert.fail('Unexpected adapter: ' + o.adapter);
    },
  });

  assert.equal(checkCalls, 2, 'flaky required check must rerun once before hitting reviewer quota wait');
  assert.equal(repairCalls, 0);
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.waitingQuotaRole, 'reviewer');
  assert.equal(state.waitingQuotaAdapter, 'codex');
  assert.equal(state.quotaWaits?.reviewer?.adapter, 'codex');

  const ev1 = state.evidence.filter(e => e.checkId === 'test').at(-1);
  assert.equal(ev1?.status, 'flaky');
  assert.equal(ev1?.attempts, 2);
  assert.equal(hash(await readFile(join(root, ev1.initialLog), 'utf8')), ev1.initialLogHash);
  assert.equal(hash(await readFile(join(root, ev1.log), 'utf8')), ev1.logHash);

  const midReport = await statusReport(state);
  assert.equal(midReport.quotaRecovery.role, 'reviewer');
  assert.equal(midReport.quotaRecovery.adapter, 'codex');
  assert.equal(midReport.checks[0].evidence.status, 'flaky');

  // Move reviewer quota deadline into the past, reload, and verify flaky evidence is NOT reused while reviewer clears cleanly.
  const pastIso = new Date(Date.now() - 1000).toISOString();
  state.retryAt = pastIso;
  state.quotaWaits.reviewer.retryAt = pastIso;
  await saveTask(state);

  const reloaded = await loadTask(root);
  await runTask(reloaded, {
    executeCheck: async ({ command }) => {
      checkCalls++;
      const nowIso = new Date().toISOString();
      return { command, status: 'passed', exitCode: 0, startedAt: nowIso, finishedAt: nowIso, output: 'stable ok' };
    },
    invokeAgent: async o => {
      if (!o.readOnly) {
        repairCalls++;
        return assert.fail('Clean resume should not repair');
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          providerInvoked: true,
          usage: { inputTokens: 8, outputTokens: 4 },
          text: JSON.stringify({
            findings: [],
            reviewedFiles: paths,
            reviewedCriteria: [],
            ...(o.reviewObjectives ? { reviewedObjectives: o.reviewObjectives } : {}),
            summary: 'Clean',
          }),
        },
        () => false,
      );
    },
  });

  assert.equal(checkCalls, 3, 'resumed run must re-execute instead of reusing prior flaky evidence');
  assert.equal(repairCalls, 0);
  assert.equal(reloaded.status, 'verified');
  assert.equal(reloaded.quotaWaits, undefined);
  const endReport = await statusReport(reloaded);
  assert.equal(endReport.quotaRecovery.waiting, false);
  assert.equal(endReport.gate.status, 'Verified');
  assert.match(formatStatusLine(endReport), /CHALKO Verified/);
});

test('flaky check and moved checkout preserve both flaky and movedFrom metadata in gate.log', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'chalko-flaky-moved-checkout-')));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const oldDir = join(base, 'old-repo'),
    newDir = join(base, 'new-repo'),
    counterFile = join(base, 'calls.txt');
  await mkdir(join(oldDir, 'checks'), { recursive: true });
  await writeFile(
    join(oldDir, 'checks', 'flaky.mjs'),
    `import fs from 'node:fs';\nconst p=${JSON.stringify(counterFile)};\nconst n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;\nfs.writeFileSync(p,String(n));\nprocess.exit(n===1?1:0);\n`,
  );
  await writeFile(
    join(oldDir, 'package.json'),
    JSON.stringify({ name: 'w2-5458', scripts: { test: 'node checks/flaky.mjs' } }),
  );
  await writeFile(join(oldDir, 'index.js'), 'export const ok=true;\n');
  await installHooks({ root: oldDir, harness: 'claude', options: { trustChecks: true, checksOnly: true } });
  await rename(oldDir, newDir);

  const out = await gateCommand(
    ['--harness', 'claude', '--root', oldDir, '--checks-only', '--trust-checks', '--allow-untested'],
    {
      stdin: Readable.from([
        JSON.stringify({
          session_id: 'w2-5458-s1',
          transcript_path: 't',
          cwd: newDir,
          hook_event_name: 'Stop',
          stop_hook_active: false,
        }),
      ]),
      deps: { env: {} },
    },
  );
  assert.equal(
    Number(await readFile(counterFile, 'utf8')),
    2,
    'flaky required check must execute attempt 1 (fail) and attempt 2 (pass) on moved checkout',
  );
  assert.equal(out.decision, undefined, 'not_actionable flaky checks-only stop allows stop rather than looping');
  await assert.rejects(() => lstat(oldDir), { code: 'ENOENT' });
  const entries = await readFile(join(newDir, '.chalko', 'gate.log'), 'utf8');
  const last = JSON.parse(entries.trim().split('\n').at(-1));
  assert.ok(last.movedFrom, 'movedFrom must survive gateCommand merge with flaky');
  assert.deepEqual(last.flaky, ['test'], 'flaky check id must survive gateCommand merge with movedFrom');
});
