// Background paragraphs are not clauses, and in fix mode one evidence round asks the agent to add tests for clauses that are
// still unverified once every finding is resolved. Without that round, unverified clauses can keep the gate at Needs review even
// after every finding is closed and every check passes.
import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseContractFile, discoverContract } from '../scripts/chalko/contract.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';

test('paragraphs under Background-style headings and inside chalko:context markers are not clauses; everything else still is', () => {
  const md = [
    '# Account service',
    '',
    '- Return 401 when the session is missing.',
    '',
    '## Background',
    '',
    'The old service stored passwords in plain text.',
    '',
    '- It ran on port 8080.',
    '',
    '### Still background',
    '',
    'A nested heading under Background stays background.',
    '',
    '## 2. Notes:',
    '',
    'Numbered and colon headings count too.',
    '',
    '## Requirements',
    '',
    '- Hash passwords with scrypt.',
    '',
    '<!-- chalko:context -->',
    'Explanatory text between markers.',
    '<!-- /chalko:context -->',
    '',
    'A paragraph after the markers is a clause again.',
    '',
    '## Notes for operators',
    '',
    'Only an exact name is background: this is a clause.',
  ].join('\n');
  const items = parseContractFile('ACCEPTANCE.md', md);
  const clauses = items.filter(i => !i.background).map(i => i.text),
    background = items.filter(i => i.background).map(i => i.text);
  assert.deepEqual(clauses, [
    'Return 401 when the session is missing.',
    'Hash passwords with scrypt.',
    'A paragraph after the markers is a clause again.',
    'Only an exact name is background: this is a clause.',
  ]);
  assert.deepEqual(background, [
    'The old service stored passwords in plain text.',
    'It ran on port 8080.',
    'A nested heading under Background stays background.',
    'Numbered and colon headings count too.',
    'Explanatory text between markers.',
  ]);
  // Clause ids do not depend on the new flag, so existing reviews of unchanged clauses keep their ids.
  const plain = parseContractFile('ACCEPTANCE.md', '# Account service\n\n- Return 401 when the session is missing.\n');
  assert.equal(items[0].id, plain[0].id);
  assert.throws(
    () => parseContractFile('ACCEPTANCE.md', '<!-- chalko:context -->\nnever closed\n'),
    /unterminated <!-- chalko:context -->/,
  );
  // Markers inside a fenced example are example text, not markers.
  const fenced = parseContractFile(
    'ACCEPTANCE.md',
    '- Clause one.\n\n```\n<!-- chalko:context -->\n```\n\n- Clause two.\n',
  );
  assert.deepEqual(fenced.filter(i => !i.background).length, 2);
});

test('the contract checklist drops background, reports it, and its hash changes with it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-contract-bg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'ACCEPTANCE.md'),
    '# Rules\n\n- `app.mjs` exports value 43.\n\n## Background\n\nThe value used to be 42.\n',
  );
  await writeFile(join(root, 'app.mjs'), 'export const value = 43;\n');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false, criteriaFiles: ['ACCEPTANCE.md'] }));
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  const contract = state.manifest.contract;
  assert.deepEqual(
    contract.items.map(i => i.text),
    ['`app.mjs` exports value 43.'],
  );
  assert.deepEqual(contract.background, [{ path: 'ACCEPTANCE.md', count: 1, lines: [7] }]);
  const without = await discoverContract({ ...state.manifest, root }, ['ACCEPTANCE.md']);
  assert.equal(without.hash, contract.hash);
});

// A fix-mode project whose only contract clause is unverified until a test for it exists.
async function project(t, { priorEvidence = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-contract-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(root, 'errors.mjs'), 'export const errorBody = message => ({ error: String(message) });\n');
  await writeFile(join(root, 'ACCEPTANCE.md'), '# API\n\n- JSON error responses carry `{ "error": string }`.\n');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false, criteriaFiles: ['ACCEPTANCE.md'] }));
  if (priorEvidence) {
    await mkdir(join(root, 'checks', 'added'), { recursive: true });
    await writeFile(
      join(root, 'checks', 'added', 'other.test.mjs'),
      'import assert from "node:assert/strict";\nassert.equal(2 + 2, 4);\n',
    );
  }
  const state = await createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    repairStrategy: 'native',
    reviewStrategy: 'combined-small',
    concurrency: 1,
    maxAgentCalls: 10,
  });
  return { root, state };
}
const passed = ({ command }) => {
  const at = new Date().toISOString();
  return { command, status: 'passed', exitCode: 0, startedAt: at, finishedAt: at, output: 'ok' };
};
const contractTestPath = state => `checks/added/contract-${state.manifest.contract.items[0].id}.test.mjs`;
async function testFiles(root) {
  try {
    return (await readdir(join(root, 'checks', 'added'))).filter(n => n.endsWith('.test.mjs'));
  } catch {
    return [];
  }
}
function reviewer(root, state, log) {
  return async o => {
    const job = state.reviewJobs[0];
    const items = JSON.parse(o.prompt.split('Contract checklist: ')[1].split('\n')[0]);
    const tests = await testFiles(root);
    log.push(tests.length ? 'review-with-test' : 'review');
    const status = tests.length ? 'met' : 'unverified';
    const evidence = tests.length
      ? {
          path: 'checks/added/' + tests[0],
          line: 1,
          reason: 'The added test asserts the error shape and its required check passed on this revision.',
        }
      : { reason: 'No test or call site shows the error body shape.' };
    return {
      status: 'completed',
      usage: { inputTokens: 1, outputTokens: 1 },
      text: JSON.stringify({
        reviewedFiles: [...job.files, ...tests.map(n => 'checks/added/' + n)],
        reviewedCriteria: job.criteriaFiles,
        reviewedObjectives: job.reviewObjectives,
        findings: [],
        priorFindings: [],
        summary: 'ok',
        contractVerdicts: items.map(i => ({ id: i.id, status, evidence })),
      }),
    };
  };
}

test('an unverified clause gets one evidence round that adds a test, and the clause becomes met with the test as evidence', async t => {
  const { root, state } = await project(t);
  const log = [],
    prompts = [];
  const review = reviewer(root, state, log);
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async o => {
      if (o.readOnly) return review(o);
      log.push('evidence-round');
      prompts.push(o.prompt);
      await mkdir(join(root, 'checks', 'added'), { recursive: true });
      await writeFile(
        join(root, contractTestPath(state)),
        'import assert from "node:assert/strict";\nimport { errorBody } from "../../errors.mjs";\nassert.deepEqual(errorBody("x"), { error: "x" });\n',
      );
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'added' };
    },
  });
  assert.deepEqual(log, ['review', 'evidence-round', 'review-with-test']);
  assert.match(prompts[0], /Contract evidence round/);
  assert.match(prompts[0], /JSON error responses carry/);
  assert.match(prompts[0], /Change no other file/);
  assert.ok(
    state.manifest.checks.some(c => c.command?.at(-1) === contractTestPath(state)),
    'the added test runs as a required check',
  );
  assert.equal((await statusReport(state)).gate.status, 'Verified', state.stopReason);
  assert.deepEqual(state.contractEvidence.attempted.length, 1);
  const check = state.manifest.checks.find(c => c.command.at(-1) === contractTestPath(state));
  const receipt = state.evidence.findLast(record => record.checkId === check.id);
  await rm(join(root, receipt.log));
  const stale = await statusReport(state);
  assert.equal(stale.contract.counts.met, 0);
  assert.notEqual(stale.gate.status, 'Verified');
});

test('a pre-existing unrelated test cannot substantiate the clause after its evidence round', async t => {
  const { root, state } = await project(t, { priorEvidence: true });
  const item = state.manifest.contract.items[0];
  const cited = 'checks/added/other.test.mjs';
  let round = false;
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async request => {
      if (!request.readOnly) {
        round = true;
        await writeFile(
          join(root, 'checks', 'added', `contract-${item.id}.test.mjs`),
          'import assert from "node:assert/strict";\nimport { errorBody } from "../../errors.mjs";\nassert.deepEqual(errorBody("x"), { error: "x" });\n',
        );
        return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'added' };
      }
      const job = state.reviewJobs[0];
      const evidence = round
        ? { path: cited, line: 1, reason: 'This test passed.' }
        : { reason: 'No evidence for this behavior.' };
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({
          reviewedFiles: job.files,
          reviewedCriteria: job.criteriaFiles,
          reviewedObjectives: job.reviewObjectives,
          findings: [],
          priorFindings: [],
          summary: 'Checked.',
          contractVerdicts: [{ id: item.id, status: round ? 'met' : 'unverified', evidence }],
        }),
      };
    },
  });
  const report = await statusReport(state);
  assert.equal(report.contract.counts.unverified, 1);
  assert.notEqual(report.gate.status, 'Verified');
});

test('a repair blocked by provider preflight preserves the clause evidence attempt for resume', async t => {
  const { root, state } = await project(t);
  const review = reviewer(root, state, []);
  let repairCalls = 0;
  const invokeAgent = async request => {
    if (request.readOnly) return review(request);
    if (++repairCalls === 1)
      return { status: 'blocked', providerInvoked: false, reason: 'Provider launch unavailable' };
    await mkdir(join(root, 'checks', 'added'), { recursive: true });
    const id = state.manifest.contract.items[0].id;
    await writeFile(
      join(root, 'checks', 'added', `contract-${id}.test.mjs`),
      'import assert from "node:assert/strict";\nimport { errorBody } from "../../errors.mjs";\nassert.deepEqual(errorBody("x"), { error: "x" });\n',
    );
    return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'added' };
  };
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(state.contractEvidence?.attempted?.length ?? 0, 0);
  state.status = 'pending';
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(repairCalls, 2);
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('recovering a check log revalidates the sealed reviewer verdict without rereviewing the same revision', async t => {
  const { root, state } = await project(t);
  const review = reviewer(root, state, []);
  let reviews = 0;
  const invokeAgent = async request => {
    if (!request.readOnly) {
      await mkdir(join(root, 'checks', 'added'), { recursive: true });
      await writeFile(
        join(root, contractTestPath(state)),
        'import assert from "node:assert/strict";\nimport { errorBody } from "../../errors.mjs";\nassert.deepEqual(errorBody("x"), { error: "x" });\n',
      );
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'added' };
    }
    if (++reviews === 2) {
      const check = state.manifest.checks.find(c => c.command.at(-1) === contractTestPath(state));
      const receipt = state.evidence.findLast(record => record.checkId === check.id);
      await rm(join(root, receipt.log));
    }
    return review(request);
  };
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(state.reviews.at(-1).contractVerdicts[0].status, 'met', 'the recorded verdict is the reviewer’s claim');
  assert.equal((await statusReport(state)).contract.counts.unverified, 1);
  state.status = 'pending';
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(reviews, 2);
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('a completed attempt survives invalid post-repair discovery', async t => {
  const { root, state } = await project(t);
  const review = reviewer(root, state, []);
  const attemptedClause = state.manifest.contract.items[0].id;
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async request => {
      if (request.readOnly) return review(request);
      await mkdir(join(root, 'checks', 'added'), { recursive: true });
      await writeFile(join(root, 'checks', 'added', `contract-${attemptedClause}.journey.json`), '{broken');
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'added' };
    },
  });
  assert.equal(state.status, 'blocked');
  assert.deepEqual(state.contractEvidence.attempted, [attemptedClause]);
  const attempt = state.evidence.findLast(record => record.kind === 'contract-evidence-attempt');
  assert.equal(attempt.clauseId, attemptedClause);
  assert.match(attempt.seal, /\./);
  assert.ok(
    !state.evidence.some(record => record.kind === 'contract-evidence-round'),
    'failed discovery cannot seal any new file as evidence',
  );
});

test('an evidence round that changes product code stops the task for a person instead of verifying it', async t => {
  const { root, state } = await project(t);
  const review = reviewer(root, state, []);
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async o => {
      if (o.readOnly) return review(o);
      await mkdir(join(root, 'checks', 'added'), { recursive: true });
      await writeFile(
        join(root, contractTestPath(state)),
        'import assert from "node:assert/strict";\nassert.ok(true);\n',
      );
      await writeFile(
        join(root, 'errors.mjs'),
        'export const errorBody = message => ({ error: String(message), changed: true });\n',
      );
      return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'added' };
    },
  });
  assert.equal(state.status, 'blocked');
  assert.match(
    state.stopReason,
    /Contract evidence round changed 1 file\(s\) other than new checks\/added tests or journeys \(errors\.mjs\)/,
  );
  assert.match(state.stopReason, /in the worktree and unverified/);
  assert.equal(state.repairs.at(-1).status, 'rejected');
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('a clause the agent cannot test stays unverified for a person, and is not tried again', async t => {
  const { root, state } = await project(t);
  const log = [];
  const review = reviewer(root, state, log);
  const agent = async o => {
    if (o.readOnly) return review(o);
    log.push('evidence-round');
    return {
      status: 'completed',
      usage: { inputTokens: 1, outputTokens: 1 },
      text: 'This clause is about the mobile client; nothing to add here.',
    };
  };
  await runTask(state, { executeCheck: passed, invokeAgent: agent });
  assert.deepEqual(log, ['review', 'evidence-round']);
  assert.match(
    state.stopReason,
    /Contract evidence round added no test: the 1 unverified clause\(s\) may not be checkable inside this repository and need a person/,
  );
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
  state.status = 'pending';
  await runTask(state, { executeCheck: passed, invokeAgent: agent });
  assert.equal(log.filter(x => x === 'evidence-round').length, 1, 'the clause is not tried again on resume');
});

test('audit mode and checks-only runs never start an evidence round', async t => {
  const { root } = await project(t);
  for (const options of [{ mode: 'audit' }, { mode: 'fix', checksOnly: true }]) {
    const state = await createTask(root, options.mode, {
      adapter: 'claude',
      trustChecks: true,
      repairStrategy: 'native',
      reviewStrategy: 'combined-small',
      concurrency: 1,
      maxAgentCalls: 10,
      ...(options.checksOnly ? { checksOnly: true } : {}),
    });
    const log = [];
    await runTask(state, {
      executeCheck: passed,
      invokeAgent: async o => {
        if (o.readOnly) return reviewer(root, state, log)(o);
        log.push('evidence-round');
        return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: '' };
      },
    });
    assert.ok(!log.includes('evidence-round'), JSON.stringify(options));
  }
  assert.equal((await readFile(join(root, 'errors.mjs'), 'utf8')).includes('changed'), false);
});

test('after an evidence round, met counts only when the review cites an added test it read; the added test is recorded as evidence', async t => {
  const { root, state } = await project(t);
  let round = false;
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async o => {
      if (!o.readOnly) {
        round = true;
        await mkdir(join(root, 'checks', 'added'), { recursive: true });
        await writeFile(
          join(root, contractTestPath(state)),
          'import assert from "node:assert/strict";\nassert.ok(true);\n',
        );
        return { status: 'completed', usage: { inputTokens: 1, outputTokens: 1 }, text: 'added' };
      }
      const job = state.reviewJobs[0];
      const items = JSON.parse(o.prompt.split('Contract checklist: ')[1].split('\n')[0]);
      // After the round the reviewer says met, but cites the product file instead of the test it never read.
      const evidence = round ? { path: 'errors.mjs', line: 1, reason: 'Check passed.' } : { reason: 'Not shown.' };
      return {
        status: 'completed',
        usage: { inputTokens: 1, outputTokens: 1 },
        text: JSON.stringify({
          reviewedFiles: job.files,
          reviewedCriteria: job.criteriaFiles,
          reviewedObjectives: job.reviewObjectives,
          findings: [],
          priorFindings: [],
          summary: 'ok',
          contractVerdicts: items.map(i => ({ id: i.id, status: round ? 'met' : 'unverified', evidence })),
        }),
      };
    },
  });
  const report = await statusReport(state);
  assert.equal(report.contract.counts.met, 0, JSON.stringify(report.contract.counts));
  assert.match(
    report.contract.open[0].evidence.reason,
    /did not accept met for a clause that went through an evidence round/,
  );
  assert.notEqual(report.gate.status, 'Verified');
  const record = state.evidence.findLast(e => e.checkId === 'red-before-green:' + contractTestPath(state));
  assert.equal(record?.status, 'evidence', 'an evidence-round test is recorded as evidence, not run on old code');
});

test('chalko status names the paragraphs it read as background', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-contract-bg-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(
    join(root, 'ACCEPTANCE.md'),
    '# Rules\n\n- `app.mjs` exports value 43.\n\n## Notes\n\nOne.\n\nTwo.\n',
  );
  await writeFile(join(root, 'app.mjs'), 'export const value = 43;\n');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ ui: false, criteriaFiles: ['ACCEPTANCE.md'] }));
  const { saveTask } = await import('../scripts/chalko/harness.mjs');
  await saveTask(await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }));
  const { main } = await import('../scripts/chalko.mjs');
  const out = [];
  t.mock.method(console, 'log', v => out.push(String(v)));
  await main(['status', root]);
  assert.ok(
    out.some(l => /Read as background, not checked: 2 paragraph\(s\) in ACCEPTANCE\.md \(lines 7, 9\)/.test(l)),
    out.join('\n'),
  );
});
