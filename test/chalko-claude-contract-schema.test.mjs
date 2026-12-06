import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAgentCommand, runAgent } from '../scripts/chalko/agents.mjs';
import { createTask, parseReview, runTask } from '../scripts/chalko/harness.mjs';
import { parseContractVerdicts } from '../scripts/chalko/contract.mjs';

const root = process.cwd();
const sid = '12345678-1234-4234-8234-123456789abc';
const jsonl = (...values) => values.map(v => JSON.stringify(v)).join('\n') + '\n';

function fakeProvider(output) {
  const observed = {};
  const spawn = (command, args, options) => {
    Object.assign(observed, { command, args, options, input: '' });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        observed.input += chunk;
        done();
      },
    });
    child.kill = () => {
      observed.killed = true;
      queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      return true;
    };
    child.stdin.on('finish', () =>
      queueMicrotask(() => {
        child.stdout.end(output);
        child.stderr.end('');
        child.emit('close', 0, null);
      }),
    );
    return child;
  };
  return {
    observed,
    spawn,
    prepareLaunch: async command => command,
    inspectLimits: async () => ({ status: 'read', classification: { kind: 'ready', source: 'codex_app_server' } }),
    inspectMcp: async () => ({ status: 'passed', output: '[]' }),
    inspectVersion: async () => ({ status: 'passed', output: '2.1.325 (Claude Code)' }),
  };
}

test('Claude source review schema includes contractVerdicts only when hasContract is true, and allows optional detail/category on findings', () => {
  const plainArgs = buildAgentCommand({ adapter: 'claude', root, readOnly: true });
  const plainSchema = JSON.parse(plainArgs[plainArgs.indexOf('--json-schema') + 1]);
  assert.equal(plainSchema.properties.contractVerdicts, undefined, 'omitted hasContract must keep existing schema');
  assert.equal(plainSchema.required.includes('contractVerdicts'), false);

  const findingProps = plainSchema.properties.findings.items.properties;
  assert.equal(
    findingProps.detail?.type,
    'string',
    'findings.items must allow optional detail accepted by parseReview',
  );
  assert.equal(
    findingProps.category?.type,
    'string',
    'findings.items must allow optional category accepted by parseReview',
  );
  assert.equal(plainSchema.properties.findings.items.required.includes('detail'), false);
  assert.equal(plainSchema.properties.findings.items.required.includes('category'), false);

  const falseArgs = buildAgentCommand({ adapter: 'claude', root, readOnly: true, hasContract: false });
  const falseSchema = JSON.parse(falseArgs[falseArgs.indexOf('--json-schema') + 1]);
  assert.equal(falseSchema.properties.contractVerdicts, undefined);

  const contractArgs = buildAgentCommand({
    adapter: 'claude',
    root,
    readOnly: true,
    hasContract: true,
    reviewObjectives: ['source', 'architecture', 'security'],
  });
  const contractSchema = JSON.parse(contractArgs[contractArgs.indexOf('--json-schema') + 1]);
  assert.ok(contractSchema.required.includes('contractVerdicts'), 'hasContract:true must require contractVerdicts');
  assert.ok(contractSchema.required.includes('reviewedObjectives'));
  assert.equal(contractSchema.oneOf, undefined);
  assert.equal(contractSchema.anyOf, undefined);
  assert.equal(contractSchema.allOf, undefined);
  const cv = contractSchema.properties.contractVerdicts;
  assert.equal(cv.type, 'array');
  assert.equal(cv.minItems, undefined, 'Claude schema should not force minItems');
  assert.equal(cv.items.additionalProperties, false);
  assert.deepEqual(cv.items.required, ['id', 'status', 'evidence']);
  assert.deepEqual(cv.items.properties.status.enum, ['met', 'not_met', 'unverified', 'not_applicable']);
  assert.equal(cv.items.properties.evidence.additionalProperties, false);
  assert.ok(cv.items.properties.evidence.properties.reason);
  assert.ok(cv.items.properties.evidence.properties.path);
  assert.ok(cv.items.properties.evidence.properties.line);
  assert.ok(cv.items.properties.evidence.properties.reproduction);

  for (const bad of [
    { hasContract: 'yes' },
    { readOnly: false, hasContract: true },
    { purpose: 'edit-proposal', hasContract: true },
    { purpose: 'visual-diagnosis', hasContract: true },
    { purpose: 'visual-review', hasContract: true },
  ]) {
    assert.throws(
      () => buildAgentCommand({ adapter: 'claude', root, ...bad }),
      /contract|purpose/i,
      JSON.stringify(bad),
    );
  }
  // Contract-only scope without reviewObjectives does not require reviewedObjectives.
  const contractOnlyArgs = buildAgentCommand({ adapter: 'claude', root, readOnly: true, hasContract: true });
  const contractOnlySchema = JSON.parse(contractOnlyArgs[contractOnlyArgs.indexOf('--json-schema') + 1]);
  assert.ok(contractOnlySchema.required.includes('contractVerdicts'));
  assert.equal(contractOnlySchema.required.includes('reviewedObjectives'), false);

  // Combined-inline contract jobs pass purpose: 'inline-review' alongside hasContract: true (omits --json-schema to keep needsContext escape hatch).
  const inlineArgs = buildAgentCommand({
    adapter: 'claude',
    root,
    readOnly: true,
    purpose: 'inline-review',
    hasContract: true,
  });
  assert.equal(inlineArgs.includes('--json-schema'), false);
});

test('Claude structured_output with contractVerdicts and finding detail/category round-trips through runAgent, parseReview and parseContractVerdicts', async () => {
  const job = {
    id: 'architecture-security',
    files: ['server/auth.mjs'],
    criteriaFiles: ['ACCEPTANCE.md'],
    contractHash: 'h',
    contractItems: [
      { id: 'c1', path: 'ACCEPTANCE.md', line: 3, text: 'Return 401 on missing auth.' },
      { id: 'c2', path: 'ACCEPTANCE.md', line: 4, text: 'Reject malformed Origin.' },
      { id: 'c3', path: 'ACCEPTANCE.md', line: 5, text: 'Log startup failures.' },
      { id: 'c4', path: 'ACCEPTANCE.md', line: 6, text: 'Skip telemetry.' },
    ],
  };
  const manifest = {
    files: ['server/auth.mjs', 'ACCEPTANCE.md'],
    criteriaFiles: ['ACCEPTANCE.md'],
    fileLineCounts: { 'server/auth.mjs': 50, 'ACCEPTANCE.md': 10 },
    revision: 'rev1',
  };
  const report = {
    findings: [
      {
        title: 'Missing origin check',
        severity: 'high',
        path: 'server/auth.mjs',
        line: 10,
        expected: '403 on bad Origin',
        actual: '200 returned',
        reproduction: ['Send Origin: null'],
        evidence: ['server/auth.mjs:10'],
        detail: 'Detailed trace of missing origin check',
        category: 'security',
      },
    ],
    priorFindings: [],
    contractVerdicts: [
      { id: 'c1', status: 'met', evidence: { path: 'server/auth.mjs', line: 5, reason: 'Checked at line 5.' } },
      {
        id: 'c2',
        status: 'not_met',
        evidence: {
          path: 'server/auth.mjs',
          line: 10,
          reason: 'No origin check.',
          reproduction: ['Send Origin: null'],
        },
      },
      { id: 'c3', status: 'unverified', evidence: { reason: 'Startup path not exercised here.' } },
      {
        id: 'c4',
        status: 'not_applicable',
        evidence: { path: 'ACCEPTANCE.md', line: 6, reason: 'No telemetry module exists.' },
      },
    ],
    summary: 'Reviewed with contract.',
    reviewedFiles: ['server/auth.mjs'],
    reviewedCriteria: ['ACCEPTANCE.md'],
    unreviewed: [],
    coverageLimits: [],
  };

  const fixture = fakeProvider(
    jsonl(
      { type: 'system', subtype: 'init', session_id: sid },
      {
        type: 'result',
        subtype: 'success',
        session_id: sid,
        result: 'ignored prose',
        structured_output: report,
        modelUsage: { m: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
      },
    ),
  );
  const res = await runAgent(
    { adapter: 'claude', root, prompt: 'Review contract.', readOnly: true, hasContract: true },
    fixture,
  );
  assert.equal(res.status, 'completed');
  const schema = JSON.parse(fixture.observed.args[fixture.observed.args.indexOf('--json-schema') + 1]);
  assert.ok(schema.required.includes('contractVerdicts'));

  const parsed = parseReview(res.text, job, manifest);
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.findings[0].detail, 'Detailed trace of missing origin check');
  assert.equal(parsed.findings[0].category, 'security');
  assert.deepEqual(
    parsed.contractVerdicts.map(v => v.status),
    ['met', 'not_met', 'unverified', 'not_applicable'],
  );
  const direct = parseContractVerdicts(JSON.parse(res.text).contractVerdicts, job, manifest, ['server/auth.mjs'], {
    reviewedCriteria: ['ACCEPTANCE.md'],
  });
  assert.equal(direct.length, 4);

  // Stub-recovery: structured_output may have reviewedFiles non-empty while contractVerdicts is [] if assistant JSON holds the full contractVerdicts.
  const stubFixture = fakeProvider(
    jsonl(
      { type: 'system', subtype: 'init', session_id: sid },
      { type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(report) }] } },
      {
        type: 'result',
        subtype: 'success',
        session_id: sid,
        result: 'ignored prose',
        structured_output: { ...report, contractVerdicts: [] },
        modelUsage: { m: { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
      },
    ),
  );
  const recovered = await runAgent(
    { adapter: 'claude', root, prompt: 'Review contract.', readOnly: true, hasContract: true },
    stubFixture,
  );
  assert.equal(recovered.status, 'completed');
  const recoveredParsed = parseReview(recovered.text, job, manifest);
  assert.deepEqual(
    recoveredParsed.contractVerdicts.map(v => v.status),
    ['met', 'not_met', 'unverified', 'not_applicable'],
  );
});

test('harness forwards hasContract to invokeAgent only for jobs carrying contractItems (tools and combined-inline)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-claude-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(dir, 'app.mjs'), 'export const ok = true;\n');
  await writeFile(join(dir, 'helper.mjs'), 'export const n = 1;\n');
  await writeFile(join(dir, 'ACCEPTANCE.md'), '# Rules\n\n- `app.mjs` must export ok.\n');
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false, criteriaFiles: ['ACCEPTANCE.md'] }));

  const executeCheck = async check => ({
    command: check.command,
    status: 'passed',
    exitCode: 0,
    output: 'ok',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  });
  const observedCalls = [];
  const fakeInvoke = async opts => {
    observedCalls.push({ hasContract: opts.hasContract, purpose: opts.purpose });
    const paths = JSON.parse(opts.prompt.split('Assigned paths: ')[1].split('\n')[0]);
    const contractLine = opts.prompt.split('Contract checklist: ')[1]?.split('\n')[0];
    const items = contractLine ? JSON.parse(contractLine) : null;
    assert.equal(opts.hasContract === true, Boolean(items?.length));
    // Also confirm buildAgentCommand accepts the exact options harness passes without throwing.
    buildAgentCommand({ ...opts, sessionId: undefined });
    return {
      status: 'completed',
      usage: { inputTokens: 1, outputTokens: 1 },
      text: JSON.stringify({
        reviewedFiles: paths,
        reviewedCriteria: ['ACCEPTANCE.md'],
        ...(opts.reviewObjectives ? { reviewedObjectives: opts.reviewObjectives } : {}),
        findings: [],
        priorFindings: [],
        summary: 'ok',
        unreviewed: [],
        coverageLimits: [],
        ...(items
          ? {
              contractVerdicts: items.map(i => ({
                id: i.id,
                status: 'met',
                evidence: { path: paths[0], line: 1, reason: 'Verified.' },
              })),
            }
          : {}),
      }),
    };
  };

  // Independent tools mode with ~second twin: primary architecture job gets contract, ~second twin strips contractItems so hasContract is omitted.
  const toolsTask = await createTask(dir, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    reviewStrategy: 'independent',
    reviewContext: 'tools',
    secondReview: true,
    secondReviewAdapter: 'codex',
  });
  await runTask(toolsTask, { executeCheck, invokeAgent: fakeInvoke });
  assert.equal(toolsTask.status, 'verified', toolsTask.stopReason);
  assert.ok(observedCalls.some(c => c.hasContract === true));
  assert.ok(observedCalls.some(c => c.hasContract === undefined));
  assert.equal(observedCalls.filter(c => c.hasContract === true).length, 1);

  // Combined-inline mode: comprehensive job passes purpose:'inline-review' + hasContract:true without throwing.
  observedCalls.length = 0;
  const inlineTask = await createTask(dir, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    reviewStrategy: 'combined-inline',
    reviewContext: 'inline-small',
  });
  await runTask(inlineTask, { executeCheck, invokeAgent: fakeInvoke });
  assert.equal(inlineTask.status, 'verified', inlineTask.stopReason);
  assert.deepEqual(observedCalls, [{ hasContract: true, purpose: 'inline-review' }]);
});
