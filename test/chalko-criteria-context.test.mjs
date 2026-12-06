import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { runCommand } from '../scripts/chalko/process.mjs';
import { protectedValidationFiles } from '../scripts/chalko/protection.mjs';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { createTask, runTask, statusReport, parseReview, buildReviewJobs } from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-criteria-'));
  t.after(async () => {
    const p = relative(resolve(tmpdir()), resolve(root));
    assert.ok(p && !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  return root;
}
function reviewer(calls) {
  return async o => {
    const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    calls.push({ files, prompt: o.prompt });
    return {
      status: 'completed',
      usage: { input_tokens: 1, output_tokens: 1 },
      text: JSON.stringify({
        findings: [],
        reviewedFiles: files,
        reviewedCriteria: ['TASK.md', 'docs/product-contract.md'],
      }),
    };
  };
}
test('changing a separately batched acceptance contract invalidates every code review and reuses none under old requirements', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'src'));
  for (let i = 0; i < 13; i++)
    await writeFile(join(root, 'src', 'module-' + String(i).padStart(2, '0') + '.mjs'), 'export const value=1;\n');
  await writeFile(join(root, 'TASK.md'), 'Required value is 1.');
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  const calls = [];
  await runTask(s, { invokeAgent: reviewer(calls) });
  assert.equal((await statusReport(s)).gate.status, 'Verified');
  const original = calls.length;
  assert.ok(calls.some(c => c.files.includes('src/module-00.mjs') && !c.files.includes('TASK.md')));
  await writeFile(join(root, 'TASK.md'), 'Required value is 2.');
  assert.equal((await statusReport(s)).gate.status, 'Needs review');
  await runTask(s, { invokeAgent: reviewer(calls) });
  assert.equal(calls.length, original * 2);
  assert.ok(calls.slice(original).some(c => c.files.includes('src/module-00.mjs') && !c.files.includes('TASK.md')));
});
test('architecture receives exact root task criteria even when they are outside its source assignment', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/main.mjs'), 'export const value=1;');
  const contract = 'ACCEPTANCE_MARKER: only positive integer quantities are supplied by a trusted validated caller.';
  await writeFile(join(root, 'TASK.md'), contract);
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    calls = [];
  await runTask(s, { invokeAgent: reviewer(calls) });
  const architecture = calls.find(c => !c.files.includes('TASK.md'));
  assert.ok(architecture);
  assert.ok(architecture.prompt.includes(contract));
});
test('explicit inventoried nonstandard criteria reach every reviewer', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'docs'));
  await writeFile(
    join(root, 'docs/product-contract.md'),
    'CUSTOM_CRITERIA_MARKER: delivery identity is tenant and event ID.',
  );
  await writeFile(join(root, 'app.mjs'), 'export const value=1;');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ criteriaFiles: ['docs/product-contract.md'] }));
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    calls = [];
  await runTask(s, { invokeAgent: reviewer(calls) });
  assert.ok(calls.every(c => c.prompt.includes('CUSTOM_CRITERIA_MARKER: delivery identity is tenant and event ID.')));
});
test('configured missing or private criterion paths are rejected before any agent can run', async t => {
  const root = await fixture(t);
  await writeFile(join(root, '.env'), 'PRIVATE=never-load');
  for (const criteriaFiles of [['.env'], ['../elsewhere.md'], ['missing.md'], 'TASK.md']) {
    await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ criteriaFiles }));
    await assert.rejects(createTask(root, 'audit'), /criteria/i);
  }
});

test('required criterion inspection cannot be omitted from an otherwise complete architecture report', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'TASK.md'), 'Only supported inputs are in scope.');
  await writeFile(join(root, 'app.mjs'), 'export const value=1;');
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  await runTask(state, {
    invokeAgent: async o => {
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1 },
        text: JSON.stringify({ findings: [], reviewedFiles: files }),
      };
    },
  });
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /criteria.*coverage/i);
});
test('host validation protection also discovers explicitly configured criteria from a bare adapter inventory', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs/product-contract.md'), 'Do not weaken this contract.');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ criteriaFiles: ['docs/product-contract.md'] }));
  const protectedPaths = await protectedValidationFiles(await inspectRepository(root));
  assert.ok(protectedPaths.includes('docs/product-contract.md'));
});
test('a criterion already included in shared context is not repeated in the assigned source snapshots', async t => {
  const root = await fixture(t);
  const text = 'UNIQUE_CONTRACT_BODY: preserve correctly calculated quantities.';
  await writeFile(join(root, 'TASK.md'), text);
  await writeFile(join(root, 'app.mjs'), 'export const value=1;');
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    calls = [];
  await runTask(state, { invokeAgent: reviewer(calls) });
  assert.ok(calls.every(c => c.prompt.split(text).length - 1 === 1));
});

test('claiming to inspect a criterion while listing it unreviewed cannot pass coverage', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'TASK.md'), 'Required behavior.');
  await writeFile(join(root, 'app.mjs'), 'export const value=1;');
  const state = await createTask(root, 'audit'),
    job = state.reviewJobs.find(j => j.kind === 'architecture');
  assert.throws(
    () =>
      parseReview(
        JSON.stringify({
          findings: [],
          reviewedFiles: job.files,
          reviewedCriteria: ['TASK.md'],
          unreviewed: ['TASK.md'],
        }),
        job,
        state.manifest,
      ),
    /coverage/,
  );
});
test('a direct adapter protects configured criteria even when the local policy is Git ignored', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs/product-contract.md'), 'Protected contract.');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ criteriaFiles: ['docs/product-contract.md'] }));
  await writeFile(join(root, '.gitignore'), 'chalko.config.json\n.chalko/\n');
  const initialized = await runCommand({ command: ['git', 'init', '-q'], cwd: root, timeoutMs: 10000 });
  assert.equal(initialized.exitCode, 0);
  const manifest = await inspectRepository(root);
  assert.equal(manifest.files.includes('chalko.config.json'), false);
  assert.ok((await protectedValidationFiles(manifest)).includes('docs/product-contract.md'));
});

test('tool-less repair proposals cannot guess mandatory criteria omitted from their bounded context', async t => {
  const root = await fixture(t);
  await writeFile(
    join(root, 'TASK.md'),
    'The exported value must be 43.\n' + 'Supporting contract detail.\n'.repeat(1200),
  );
  await writeFile(join(root, 'app.mjs'), 'export const value=42;\n');
  const state = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    repairStrategy: 'proposal',
    concurrency: 1,
    maxAgentCalls: 6,
  });
  let proposals = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        proposals++;
        return {
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1 },
          text: JSON.stringify({
            edits: [
              {
                path: 'app.mjs',
                expectedHash: state.manifest.fileHashes['app.mjs'],
                content: 'export const value=43;\n',
              },
            ],
          }),
        };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        broken = (await readFile(join(root, 'app.mjs'), 'utf8')).includes('42');
      return {
        status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1 },
        text: JSON.stringify({
          reviewedFiles: paths,
          reviewedCriteria: ['TASK.md'],
          findings:
            broken && paths.includes('app.mjs')
              ? [
                  {
                    path: 'app.mjs',
                    line: 1,
                    title: 'Value mismatch',
                    severity: 'high',
                    expected: '43',
                    actual: '42',
                    reproduction: ['Read the value'],
                    evidence: ['app.mjs:1'],
                  },
                ]
              : [],
        }),
      };
    },
  });
  assert.equal(proposals, 0);
  assert.equal(await readFile(join(root, 'app.mjs'), 'utf8'), 'export const value=42;\n');
  assert.equal(state.pendingMutation, false);
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /criteria.*context/i);
});

test('automatic repair uses its permitted native reader when required criteria exceed inline proposal context', async t => {
  const root = await fixture(t);
  await writeFile(
    join(root, 'TASK.md'),
    'The exported value must be 43.\n' + 'Supporting contract detail.\n'.repeat(1200),
  );
  await writeFile(join(root, 'app.mjs'), 'export const value=42;\n');
  const state = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    repairStrategy: 'auto',
    concurrency: 1,
    maxAgentCalls: 6,
  });
  let native = 0,
    proposals = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        proposals++;
        throw Error('Missing criteria must not reach tool-less planning');
      }
      if (!o.readOnly) {
        native++;
        assert.match(o.prompt, /TASK.md/);
        await writeFile(join(root, 'app.mjs'), 'export const value=43;\n');
        return { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 }, text: 'Controlled native edit' };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        broken = (await readFile(join(root, 'app.mjs'), 'utf8')).includes('42');
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1 },
          text: JSON.stringify({
            reviewedFiles: paths,
            reviewedCriteria: ['TASK.md'],
            findings:
              broken && paths.includes('app.mjs')
                ? [
                    {
                      path: 'app.mjs',
                      line: 1,
                      title: 'Value mismatch',
                      severity: 'high',
                      expected: '43',
                      actual: '42',
                      reproduction: ['Read the value'],
                      evidence: ['app.mjs:1'],
                    },
                  ]
                : [],
          }),
        },
        () => broken,
      );
    },
  });
  assert.equal(proposals, 0);
  assert.equal(native, 1);
  assert.equal(state.status, 'verified');
  assert.equal(state.calls, 5);
  assert.equal(state.pendingMutation, false);
});

test('verified resolution metrics cannot ignore missing required-criteria coverage in a relevant scope', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'TASK.md'), 'Value must be 43.');
  await writeFile(join(root, 'src/app.mjs'), 'export const value=42;\n');
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  const review = async o => {
    const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
      broken = (await readFile(join(root, 'src/app.mjs'), 'utf8')).includes('42');
    return withVerdicts(
      o.prompt,
      {
        status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1 },
        text: JSON.stringify({
          reviewedFiles: paths,
          reviewedCriteria: ['TASK.md'],
          findings:
            broken && paths.includes('src/app.mjs')
              ? [
                  {
                    path: 'src/app.mjs',
                    line: 1,
                    title: 'Value mismatch',
                    severity: 'high',
                    expected: '43',
                    actual: '42',
                    reproduction: ['Read value'],
                    evidence: ['src/app.mjs:1'],
                  },
                ]
              : [],
        }),
      },
      () => broken,
    );
  };
  await runTask(state, { invokeAgent: review });
  await writeFile(join(root, 'src/app.mjs'), 'export const value=43;\n');
  await runTask(state, { invokeAgent: review });
  assert.equal((await statusReport(state)).metrics.verifiedResolvedFindings, 1);
  state.reviews.find(r => r.jobId === 'architecture-security').reviewedCriteria = [];
  const report = await statusReport(state);
  assert.equal(report.gate.status, 'Needs review');
  assert.equal(report.metrics.verifiedResolvedFindings, 0);
});

test('shared criteria retain full coverage without a redundant criteria-only source worker', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/test.mjs' } }),
  );
  const modules = Array.from({ length: 10 }, (_, i) => 'src/module-' + i + '.mjs');
  for (const path of modules) await writeFile(join(root, path), 'export const value=1;\n');
  await writeFile(
    join(root, 'checks/test.mjs'),
    "import assert from 'node:assert/strict';" +
      modules.map((p, i) => 'import {value as v' + i + "} from '../" + p + "';").join('') +
      'assert.deepEqual([' +
      modules.map((_, i) => 'v' + i).join(',') +
      '],Array(10).fill(1));',
  );
  await writeFile(join(root, 'TASK.md'), 'CRITERION_TASK: all ten modules export one.');
  await writeFile(join(root, 'AGENTS.md'), 'CRITERION_POLICY: preserve all validation files.');
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  assert.equal(s.manifest.files.length, 14);
  assert.equal(
    s.reviewJobs.filter(j => j.kind === 'source').length,
    1,
    'Shared criteria must not require a third provider call just to reread their bodies',
  );
  assert.deepEqual(
    new Set(s.reviewJobs.flatMap(j => [...j.files, ...j.criteriaFiles])),
    new Set(s.manifest.files),
    'Every discovered path still has mandatory inspection coverage',
  );
  let calls = 0;
  await runTask(s, {
    invokeAgent: async o => {
      calls++;
      assert.ok(o.prompt.includes('CRITERION_TASK'));
      assert.ok(o.prompt.includes('CRITERION_POLICY'));
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({ findings: [], reviewedFiles: files, reviewedCriteria: ['AGENTS.md', 'TASK.md'] }),
      };
    },
  });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(calls, 2, 'One source worker and an independent architecture worker remain');
  assert.ok(s.evidence.some(e => e.checkId === 'test' && e.exitCode === 0 && e.revision === s.revision));
  const report = await statusReport(s);
  assert.equal(report.reviewedScopes, 2);
  assert.equal(report.totalScopes, 2);
  s.reviews[0].reviewedCriteria = [];
  assert.equal(
    (await statusReport(s)).gate.status,
    'Needs review',
    'A missing criterion must invalidate completion even without its former standalone worker',
  );
});

test('criteria deduplication keeps executable criteria and documentation-only repositories assigned', () => {
  for (const files of [
    ['AGENTS.md', 'TASK.md'],
    ['TASK.md', 'contract.mjs', 'app.mjs'],
  ]) {
    const manifest = {
      files,
      fileHashes: Object.fromEntries(files.map(p => [p, p])),
      criteriaFiles: files.filter(p => p !== 'app.mjs'),
      stack: [],
      checks: [],
      revision: 'revision',
      policyHash: 'policy',
    };
    const jobs = buildReviewJobs(manifest),
      assigned = jobs.filter(j => j.kind === 'source').flatMap(j => j.files);
    if (files.includes('contract.mjs'))
      assert.ok(assigned.includes('contract.mjs'), 'Executable criteria require ordinary source inspection as well');
    else assert.deepEqual(new Set(assigned), new Set(files), 'No empty source assignment for a text-only repository');
  }
});
