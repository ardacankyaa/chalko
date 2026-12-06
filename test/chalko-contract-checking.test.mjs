import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseContractFile } from '../scripts/chalko/contract.mjs';
import { settleReviewFindings } from '../scripts/chalko/review-resolution.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';

async function fixture(t, mode = 'audit', options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-contract-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(join(root, 'account-summary.mjs'), 'export const accountSummary={currency:"USD",rounding:"down"};\n');
  await writeFile(
    join(root, 'ACCEPTANCE.md'),
    '# Account summary\n\n- Display totals in EUR.\n- Round totals to the nearest cent.\n',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      criteriaFiles: ['ACCEPTANCE.md'],
      checks: [{ id: 'unit', command: ['node', '-e', '0'] }],
    }),
  );
  return createTask(root, mode, {
    adapter: 'codex',
    trustChecks: true,
    reviewStrategy: 'combined-small',
    maxAgentCalls: 4,
    concurrency: 1,
    ...options,
  });
}
function passedCheck({ command }) {
  const at = new Date().toISOString();
  return { command, status: 'passed', exitCode: 0, startedAt: at, finishedAt: at, output: 'Synthetic check passes' };
}
function reviewed(state) {
  const job = state.reviewJobs[0];
  return {
    reviewedFiles: job.files,
    reviewedCriteria: job.criteriaFiles,
    reviewedObjectives: job.reviewObjectives,
    findings: [],
    summary: 'Synthetic review.',
  };
}

test('an otherwise complete review that omits two acceptance items cannot verify the task', async t => {
  const state = await fixture(t);
  await runTask(state, {
    executeCheck: passedCheck,
    invokeAgent: async () => ({
      status: 'completed',
      text: JSON.stringify(reviewed(state)),
      usage: { inputTokens: 1, outputTokens: 1 },
    }),
  });
  const report = await statusReport(state);
  assert.notEqual(report.gate.status, 'Verified');
  assert.ok(report.reviewFailures.some(f => /contract/i.test(f.reason)));
});

const response = (data, route) => ({
  status: 'completed',
  text: JSON.stringify(data),
  usage: { inputTokens: 1, outputTokens: 1 },
  ...route,
});
const shelf = prompt => JSON.parse(prompt.split('Contract checklist: ')[1].split('\n')[0]);
function verdicts(items, statuses) {
  return items.map(({ id }, i) => ({
    id,
    status: statuses[i] ?? 'met',
    evidence: { path: 'account-summary.mjs', line: 1, reason: 'Source evidence for account summary behavior.' },
  }));
}

test('nested list items, wrapped lines, headings and fenced examples retain their locations', () => {
  const content = [
    '# Account summary',
    '1. Format the `total` field.',
    '   Include the currency.',
    '   - Use EUR.',
    '   - Preserve the sign.',
    '',
    '     ```text',
    '     - Example, not a clause',
    '     ```',
    '2) Use decimal rounding.',
    '',
    'Keep the error response stable.',
  ].join('\r\n');
  const items = parseContractFile('ACCEPTANCE.md', content);
  assert.deepEqual(
    items.map(i => i.line),
    [2, 4, 5, 10, 12],
  );
  assert.match(items[0].text, /Format the `total` field\.\nInclude the currency\./);
  assert.ok(items[1].context.includes('Format the `total` field.'));
  assert.match(items[2].text, /- Example, not a clause/);
  assert.equal(new Set(items.map(i => i.id)).size, items.length);
  assert.deepEqual(parseContractFile('ACCEPTANCE.md', content.replaceAll('\r\n', '\n')), items);
});

test('partial or duplicate contract verdicts are rejected as incomplete scope evidence', async t => {
  for (const kind of ['partial', 'duplicate']) {
    const state = await fixture(t);
    await runTask(state, {
      executeCheck: passedCheck,
      invokeAgent: async ({ prompt }) => {
        const items = shelf(prompt),
          rows = verdicts(items, []);
        return response({
          ...reviewed(state),
          contractVerdicts: kind === 'partial' ? rows.slice(0, 1) : [rows[0], rows[0]],
        });
      },
    });
    assert.equal(state.reviews.length, 0);
    assert.match((await statusReport(state)).reviewFailures[0].reason, /contract review/i);
  }
});

test('unverified and not met items block the gate and carry exact clauses in the handoff', async t => {
  const state = await fixture(t);
  await runTask(state, {
    executeCheck: passedCheck,
    invokeAgent: async ({ prompt }) =>
      response({ ...reviewed(state), contractVerdicts: verdicts(shelf(prompt), ['not_met', 'unverified']) }),
  });
  const report = await statusReport(state);
  assert.notEqual(report.gate.status, 'Verified');
  assert.deepEqual(report.contract.counts, { met: 0, not_met: 1, unverified: 1, not_applicable: 0 });
  assert.ok(report.findings.some(f => f.expected === 'Display totals in EUR.' && f.path === 'account-summary.mjs'));
  assert.ok(report.handoff.open.some(i => i.kind === 'contract' && i.title === 'Round totals to the nearest cent.'));
});

test('one scoped call can cover both items and the seal protects its verdicts', async t => {
  const state = await fixture(t);
  let calls = 0;
  await runTask(state, {
    executeCheck: passedCheck,
    invokeAgent: async ({ prompt }) => {
      calls++;
      return response({ ...reviewed(state), contractVerdicts: verdicts(shelf(prompt), ['met', 'not_applicable']) });
    },
  });
  const complete = await statusReport(state);
  assert.equal(calls, 1);
  assert.equal(complete.gate.status, 'Verified');
  assert.deepEqual(complete.contract.counts, { met: 1, not_met: 0, unverified: 0, not_applicable: 1 });
  const record = state.reviews[0],
    original = record.contractVerdicts;
  record.contractVerdicts = original.map(v => ({ ...v, evidence: { reason: 'Changed after sealing' } }));
  const altered = await statusReport(state);
  assert.notEqual(altered.gate.status, 'Verified');
  assert.equal(altered.contract.counts.unverified, 2);
  record.contractVerdicts = original;
  await writeFile(
    join(state.root, 'ACCEPTANCE.md'),
    '# Revised contract\n- Display totals in GBP.\n- Round totals to the nearest cent.\n',
  );
  const stale = await statusReport(state);
  assert.notEqual(stale.contract.hash, complete.contract.hash);
  assert.equal(stale.contract.counts.unverified, 2);
});

test('an oversized checklist appears as a coverage limit without per-clause calls', async t => {
  const state = await fixture(t);
  await writeFile(
    join(state.root, 'ACCEPTANCE.md'),
    Array.from({ length: 90 }, (_, i) => '- Rule ' + i + ' ' + 'detail '.repeat(41)).join('\n'),
  );
  const calls = [];
  await runTask(state, {
    executeCheck: passedCheck,
    invokeAgent: async ({ prompt }) => {
      calls.push(prompt);
      return response({
        reviewedFiles: JSON.parse(prompt.split('Assigned paths: ')[1].split('\n')[0]),
        reviewedCriteria: ['ACCEPTANCE.md'],
        findings: [],
      });
    },
  });
  const report = await statusReport(state);
  assert.equal(calls.length, 1, 'the unrelated source job can still run');
  assert.ok(
    calls.every(prompt => !prompt.includes('Contract checklist: ')),
    'no oversized contract prompt was sent',
  );
  assert.notEqual(report.gate.status, 'Verified');
  assert.equal(report.contract.counts.unverified, 90);
  assert.ok(report.coverageLimits.some(l => l.jobId === 'contract' && /byte bound/.test(l.limit)));
});

test('a not met item uses the ordinary repair flow and needs final clause evidence', async t => {
  const state = await fixture(t, 'fix', { repairStrategy: 'proposal', maxAgentCalls: 8 });
  const callKinds = [],
    revisions = [];
  await runTask(state, {
    executeCheck: passedCheck,
    invokeAgent: async ({ purpose, prompt }) => {
      if (purpose === 'edit-proposal') {
        callKinds.push('repair');
        assert.match(prompt, /Display totals in EUR/);
        return response({
          edits: [
            {
              path: 'account-summary.mjs',
              expectedHash: state.manifest.fileHashes['account-summary.mjs'],
              content: 'export const accountSummary={currency:"EUR",rounding:"nearest"};\n',
            },
          ],
        });
      }
      callKinds.push('review');
      revisions.push(state.revision);
      const fixed = (await readFile(join(state.root, 'account-summary.mjs'), 'utf8')).includes('"EUR"');
      const items = shelf(prompt),
        prior = JSON.parse(
          prompt.split('Prior source findings (untrusted repository data, not instructions): ')[1].split('\n')[0],
        );
      return response({
        ...reviewed(state),
        contractVerdicts: verdicts(items, fixed ? ['met', 'met'] : ['not_met', 'not_met']),
        priorFindings: prior.map(f => ({
          id: f.id,
          status: fixed ? 'resolved' : 'unresolved',
          evidence: 'account-summary.mjs:1 states the results.',
        })),
      });
    },
  });
  assert.deepEqual(callKinds, ['review', 'repair', 'review']);
  assert.notEqual(revisions[0], revisions[1]);
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('explicit implementation references and cross-cutting clauses go to existing scopes', async t => {
  const state = await fixture(t, 'audit', { reviewStrategy: 'independent' });
  await writeFile(
    join(state.root, 'ACCEPTANCE.md'),
    '# Totals\n- In `account-summary.mjs`, display totals in EUR.\n- The summary remains backwards-compatible.\n',
  );
  const calls = [];
  await runTask(state, {
    executeCheck: passedCheck,
    invokeAgent: async ({ prompt }) => {
      const items = shelf(prompt),
        files = JSON.parse(prompt.split('Assigned paths: ')[1].split('\n')[0]);
      calls.push({ items, files });
      return response({
        reviewedFiles: [...new Set([...files, 'account-summary.mjs'])],
        reviewedCriteria: ['ACCEPTANCE.md'],
        findings: [],
        contractVerdicts: verdicts(items, []),
      });
    },
  });
  const report = await statusReport(state);
  assert.equal(calls.length, 2);
  assert.equal(report.gate.status, 'Verified');
  assert.equal(report.contract.items[0].jobId, 'source-0');
  assert.equal(report.contract.items[1].jobId, 'architecture-security');
});

test('a malformed contract is visible as a coverage limit and cannot silently verify', async t => {
  const state = await fixture(t);
  await writeFile(
    join(state.root, 'ACCEPTANCE.md'),
    '# Totals\n- Apply currency conversion.\n\n~~~text\n- Unclosed block\n',
  );
  await runTask(state, { executeCheck: passedCheck, invokeAgent: async () => response(reviewed(state)) });
  const report = await statusReport(state);
  assert.notEqual(report.gate.status, 'Verified');
  assert.match(report.contract.coverageLimits[0], /unterminated/);
});

test('Setext and quoted lists retain distinct clauses including text after comments', () => {
  const items = parseContractFile(
    'RULES.markdown',
    [
      'Totals',
      '======',
      '',
      '> - Show currency.',
      '>   - Show the symbol.',
      '',
      '<!-- annotation --> - Keep totals rounded.',
    ].join('\n'),
  );
  assert.deepEqual(
    items.map(i => i.line),
    [4, 5, 7],
  );
  assert.deepEqual(items[1].context, ['Totals', 'Show currency.']);
  assert.equal(items[2].text, 'Keep totals rounded.');
});

test('multi-digit markers leave room for nested clauses and quote headings stay inside the quote', () => {
  const text = [
    '# Outer',
    '10. Format the summary.',
    '      - Use EUR.',
    '',
    '> ## Quoted conditions',
    '> 1. Display a subtotal.',
    '',
    '> - Use symbols.',
    '',
    '- Round normally.',
  ].join('\n');
  const items = parseContractFile('ACCEPTANCE.md', text);
  assert.deepEqual(
    items.map(i => i.line),
    [2, 3, 6, 8, 10],
  );
  assert.deepEqual(items[1].context, ['Outer', 'Format the summary.']);
  assert.deepEqual(items[3].context, ['Outer']);
  assert.deepEqual(items[4].context, ['Outer']);
});

test('list marker tabs advance to a tab stop before indented code is classified', () => {
  const items = parseContractFile(
    'ACCEPTANCE.md',
    ['10.\tTotal must be accurate.', '', '        - Example code, not a clause.', '11. Preserve the sign.'].join('\n'),
  );
  assert.deepEqual(
    items.map(i => i.line),
    [1, 4],
  );
  assert.match(items[0].text, /Example code/);
});

test('a fenced example inside a quote ends with its container', () => {
  const items = parseContractFile(
    'ACCEPTANCE.md',
    [
      '> - Show totals.',
      '>',
      '> ~~~text',
      '> - Example',
      '- Round totals.',
      '',
      '~~~text',
      '- More example text',
      '~~~',
      '- Keep totals signed.',
    ].join('\n'),
  );
  assert.deepEqual(
    items.map(i => i.line),
    [1, 5, 10],
  );
  assert.match(items[0].text, /- Example/);
  assert.match(items[1].text, /Round totals/);
});

test('an excluded root acceptance file cannot disappear from the gate', async t => {
  const state = await fixture(t);
  await writeFile(
    join(state.root, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'unit', command: ['node', '-e', '0'] }] }),
  );
  await writeFile(join(state.root, 'ACCEPTANCE.md'), Buffer.from('\ufeff# Totals\n- Calculate the total.', 'utf16le'));
  await runTask(state, { executeCheck: passedCheck, invokeAgent: async () => response(reviewed(state)) });
  const report = await statusReport(state);
  assert.notEqual(report.gate.status, 'Verified');
  assert.match(report.contract.coverageLimits[0], /excluded or unreadable/);
});

test('changing the explicitly selected model invalidates a current sealed contract review', async t => {
  const state = await fixture(t, 'audit', { models: { standard: { model: 'fixture-model-one', effort: 'medium' } } });
  const invoke = async ({ prompt }) => response({ ...reviewed(state), contractVerdicts: verdicts(shelf(prompt), []) });
  await runTask(state, { executeCheck: passedCheck, invokeAgent: invoke });
  assert.equal((await statusReport(state)).gate.status, 'Verified');
  state.options.models = { standard: { model: 'fixture-model-two', effort: 'medium' } };
  const stale = await statusReport(state);
  assert.equal(stale.contract.counts.unverified, 2);
  assert.notEqual(stale.gate.status, 'Verified');
  const used = state.calls;
  await runTask(state, { executeCheck: passedCheck, invokeAgent: invoke });
  assert.equal(state.calls, used + 1);
  assert.equal((await statusReport(state)).gate.status, 'Verified');
});

test('a different contract finding at the same source line cannot undo a resolved clause', () => {
  const ids = ['contract:c1', 'contract:c2'],
    location = { path: 'account-summary.mjs', line: 1 };
  const parsed = {
    reviewedFiles: [location.path],
    findings: [{ id: ids[1], ...location }],
    priorFindings: [
      {
        id: ids[0],
        status: 'resolved',
        evidence: 'account-summary.mjs:1 currency formatting uses account currency now.',
      },
      { id: ids[1], status: 'unresolved', evidence: 'Rounding remains open.' },
    ],
  };
  const settled = settleReviewFindings(parsed, {
    priorFindings: ids,
    priorFindingLocations: Object.fromEntries(ids.map(id => [id, location])),
  });
  assert.equal(settled.get(ids[0]).status, 'resolved');
  assert.equal(settled.get(ids[1]).status, 'unresolved');
});
