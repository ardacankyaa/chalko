import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { selectRepairBatch, createTask, runTask } from '../scripts/chalko/harness.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
test('several defects in one file do not exclude other repair target files', () => {
  const findings = [
    { id: 'identity', path: 'src/keys.mjs', line: 1, severity: 'high', status: 'open' },
    { id: 'retry', path: 'src/delivery.mjs', line: 4, severity: 'high', status: 'open' },
    { id: 'concurrent', path: 'src/delivery.mjs', line: 3, severity: 'high', status: 'open' },
    { id: 'cursor', path: 'src/batch.mjs', line: 2, severity: 'high', status: 'open' },
    { id: 'duplicate-report', path: 'src/delivery.mjs', line: 4, severity: 'high', status: 'open' },
    { id: 'later', path: 'src/later.mjs', line: 1, severity: 'low', status: 'open' },
  ];
  const batch = selectRepairBatch(findings);
  assert.deepEqual(
    [...new Set(batch.map(f => f.path))],
    ['src/keys.mjs', 'src/delivery.mjs', 'src/batch.mjs', 'src/later.mjs'],
  );
  assert.ok(batch.some(f => f.id === 'retry') && batch.some(f => f.id === 'concurrent'));
  assert.ok(batch.length <= 12);
});
test('small repair plans receive supporting source and criteria without requesting a writable native agent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-small-repair-context-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/test.mjs' } }),
  );
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  await writeFile(join(root, 'helper.js'), 'export const target=43;\n');
  await writeFile(join(root, 'checks/test.mjs'), "import{answer}from'../app.js';if(answer!==43)process.exit(1);");
  const state = await createTask(root, 'fix', { adapter: 'codex', trustChecks: true, concurrency: 1 });
  let seen = [],
    native = 0;
  await runTask(state, {
    invokeAgent: async o => {
      if (!o.readOnly) {
        native++;
        return {
          status: 'blocked',
          providerInvoked: false,
          reason: 'Supporting source should not require native execution',
        };
      }
      const content = await readFile(join(root, 'app.js'), 'utf8');
      if (o.purpose === 'edit-proposal') {
        const start = o.prompt.lastIndexOf('\n{"files":');
        assert.ok(start >= 0);
        const context = JSON.parse(o.prompt.slice(start + 1).trim());
        seen = context.files.map(f => f.path);
        if (!seen.includes('helper.js'))
          return {
            status: 'completed',
            text: '{"needsNative":true,"reason":"Supporting helper is absent"}',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        return {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          text: JSON.stringify({
            edits: [
              {
                path: 'app.js',
                expectedHash: createHash('sha256').update(content).digest('hex'),
                content: content.replace('42', '43'),
              },
            ],
          }),
        };
      }
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return withVerdicts(
        o.prompt,
        {
          status: 'completed',
          usage: { inputTokens: 1, outputTokens: 1 },
          text: JSON.stringify({
            reviewedFiles: files,
            findings:
              files.includes('app.js') && content.includes('42')
                ? [
                    {
                      title: 'Wrong target',
                      path: 'app.js',
                      line: 1,
                      severity: 'high',
                      expected: '43',
                      actual: '42',
                      reproduction: ['node checks/test.mjs'],
                      evidence: ['app.js:1'],
                    },
                  ]
                : [],
          }),
        },
        () => content.includes('42'),
      );
    },
  });
  assert.ok(seen.includes('helper.js'), 'actual supporting helper was omitted');
  assert.ok(seen.includes('checks/test.mjs'));
  assert.equal(native, 0);
  assert.equal(state.status, 'verified');
  assert.equal(state.repairs.length, 1);
});

test('validation placeholders retain evidence without consuming a grounded repair target slot', () => {
  const source = ['checkout', 'invoices', 'inventory'].map((name, i) => ({
    id: name,
    path: 'src/' + name + '.mjs',
    line: 1,
    severity: i === 1 ? 'critical' : 'medium',
    status: 'open',
  }));
  const check = { id: 'check:product-contracts', path: 'package.json', line: 1, severity: 'high', status: 'open' };
  const findings = [check, ...source],
    batch = selectRepairBatch(findings);
  assert.deepEqual(
    new Set(batch.filter(f => !f.id.startsWith('check:')).map(f => f.path)),
    new Set(source.map(f => f.path)),
  );
  // The check's location is still a placeholder, never an edit target (requestRepair excludes check: ids from the allowed paths), but
  // the failed check stays in the batch as evidence; its placeholder path stays outside the allowed edit paths.
  assert.equal(batch.filter(f => f.id === check.id).length, 1, 'the failing check is evidence in the batch');
  assert.equal(batch.at(-1).id, check.id, 'after every grounded source target');
  assert.equal(findings[0], check, 'The failed-check ledger is not discarded or marked resolved');
  assert.deepEqual(selectRepairBatch([check]), [check], 'A check-only failure still needs an investigation route');
});

test('four grounded defects and a failed validator complete in one repair round with current real checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-check-slot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'checks'));
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', scripts: { test: 'node checks/test.mjs' } }),
  );
  for (const name of ['a', 'b', 'c', 'd']) await writeFile(join(root, 'src', name + '.mjs'), 'export const value=0;\n');
  await writeFile(
    join(root, 'checks/test.mjs'),
    "import assert from 'node:assert/strict';import{value as a}from'../src/a.mjs';import{value as b}from'../src/b.mjs';import{value as c}from'../src/c.mjs';import{value as d}from'../src/d.mjs';assert.deepEqual([a,b,c,d],[1,1,1,1]);",
  );
  const state = await createTask(root, 'fix', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxIterations: 1,
  });
  let proposals = 0;
  await runTask(state, {
    invokeAgent: async o => {
      const usage = { inputTokens: 1, outputTokens: 1 };
      assert.equal(o.readOnly, true, 'A check placeholder must not force a writable provider fallback');
      if (o.purpose === 'edit-proposal') {
        proposals++;
        const allowed = JSON.parse(o.prompt.split('Allowed edit paths: ')[1].split('\n')[0]);
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            edits: await Promise.all(
              allowed.map(async path => {
                const code = await readFile(join(root, path), 'utf8');
                return {
                  path,
                  expectedHash: createHash('sha256').update(code).digest('hex'),
                  content: code.replace('=0', '=1'),
                };
              }),
            ),
          }),
        };
      }
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        findings = [];
      for (const path of files.filter(p => /^src\/[abcd]\.mjs$/.test(p)))
        if ((await readFile(join(root, path), 'utf8')).includes('=0')) {
          findings.push({
            path,
            line: 1,
            severity: 'medium',
            title: 'Wrong value in ' + path,
            expected: 'Export one',
            actual: 'Exports zero',
            reproduction: ['node checks/test.mjs'],
            evidence: [path + ':1'],
          });
        }
      return withVerdicts(o.prompt, {
        status: 'completed',
        usage,
        text: JSON.stringify({ findings, reviewedFiles: files }),
      });
    },
  });
  assert.equal(state.status, 'verified', state.stopReason);
  assert.equal(proposals, 1);
  assert.equal(state.iterations, 1);
  assert.equal(state.repairs[0].application.written.length, 4);
  assert.ok(
    state.evidence.some(e => e.checkId === 'test' && e.status === 'failed'),
    'Original validator failure stays in evidence',
  );
  assert.ok(
    state.evidence.some(
      e =>
        e.checkId === 'test' &&
        e.status === 'passed' &&
        e.revision === state.revision &&
        e.endRevision === state.revision,
    ),
  );
  const calls = state.calls;
  await runTask(state, {
    invokeAgent: async () => {
      throw Error('Unchanged verified evidence must be reused');
    },
  });
  assert.equal(state.calls, calls);
});

test('repair selection keeps the existing eight-file/twelve-finding bounds and highest-priority targets', () => {
  const findings = Array.from({ length: 10 }, (_, i) => ({
    id: 'low' + i,
    path: 'src/low-' + i + '.mjs',
    severity: 'low',
    status: 'open',
  }));
  findings.push(
    ...Array.from({ length: 10 }, (_, i) => ({
      id: 'critical' + i,
      path: 'src/critical.mjs',
      severity: 'critical',
      status: 'open',
    })),
  );
  const batch = selectRepairBatch(findings),
    paths = [...new Set(batch.map(f => f.path))];
  assert.equal(paths[0], 'src/critical.mjs');
  assert.equal(paths.length, 8);
  assert.ok(batch.length <= 12);
  assert.equal(new Set(batch.map(f => f.id)).size, batch.length);
  assert.equal(findings.length, 20, 'Unselected findings remain in the source ledger');
});
