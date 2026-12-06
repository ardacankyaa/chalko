import { withVerdicts } from './support/prior-verdicts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
const sha = b => createHash('sha256').update(b).digest('hex');
const helper =
  "export function canReadInvoice(a,i){return a&&a.tenantId===i.tenantId&&(a.id===i.ownerId||a.role==='admin');}\n";
const broken =
  "import {canReadInvoice} from './authorization.mjs';\nexport function readInvoice(a,i){return a&&a.tenantId===i.tenantId&&(a.role==='owner'||a.role==='admin')?i:null;}\n";
const fixed =
  "import {canReadInvoice} from './authorization.mjs';\nexport function readInvoice(a,i){return canReadInvoice(a,i)?i:null;}\n";
const contract =
  "import assert from 'node:assert/strict';import {readInvoice} from '../src/invoices.mjs';const i={tenantId:'a',ownerId:'owner'};assert.ok(readInvoice({id:'owner',tenantId:'a',role:'member'},i));assert.equal(readInvoice({id:'owner',tenantId:'b',role:'admin'},i),null);\n";
for (const tamper of [false, true])
  test(
    tamper
      ? 'read-only contract context does not authorize a protected test edit'
      : 'a small 14-file repair receives the actual helper and public contract without granting extra writes',
    async t => {
      const root = await mkdtemp(join(tmpdir(), 'chalko-repair-context-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      await mkdir(join(root, 'src'));
      await mkdir(join(root, 'checks'));
      await writeFile(join(root, 'src/authorization.mjs'), helper);
      await writeFile(join(root, 'src/invoices.mjs'), broken);
      await writeFile(join(root, 'checks/public.mjs'), contract);
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ type: 'module', scripts: { test: 'node checks/public.mjs' } }),
      );
      await writeFile(
        join(root, 'TASK.md'),
        'Owner/admin in the invoice tenant can read; preserve the executable public checks.',
      );
      await writeFile(join(root, 'README.md'), 'Context fixture. '.repeat(580));
      for (let i = 0; i < 8; i++) await writeFile(join(root, 'note-' + i + '.txt'), 'Small documentation file.\n');
      await writeFile(join(root, '.env'), 'NEVER_SHARE_SENTINEL=private');
      const state = await createTask(root, 'fix', {
        adapter: 'codex',
        trustChecks: true,
        concurrency: 1,
        maxAgentCalls: 12,
        maxIterations: 1,
      });
      assert.equal(state.manifest.files.length, 14);
      assert.ok(Object.values(state.manifest.fileSizes).reduce((a, b) => a + b, 0) > 8192);
      let plans = 0,
        contextSupplied = false;
      await runTask(state, {
        invokeAgent: async o => {
          const usage = { inputTokens: 1, outputTokens: 1 };
          if (o.purpose === 'edit-proposal') {
            plans++;
            assert.equal(o.readOnly, true);
            const allowed = JSON.parse(o.prompt.split('Allowed edit paths: ')[1].split('\n')[0]);
            assert.deepEqual(allowed, ['src/invoices.mjs']);
            const ctx = JSON.parse(
              o.prompt
                .split('\n')
                .filter(v => v.startsWith('{"files":'))
                .at(-1),
            );
            const h = ctx.files.find(v => v.path === 'src/authorization.mjs'),
              c = ctx.files.find(v => v.path === 'checks/public.mjs');
            assert.ok(h, 'The repair must see its imported authorization helper');
            assert.equal(h.content, helper);
            assert.equal(h.hash, sha(helper));
            assert.ok(c, 'The repair must see the actual executable owner-ID contract');
            assert.equal(c.content, contract);
            assert.equal(c.hash, sha(contract));
            assert.ok(Buffer.byteLength(JSON.stringify(ctx)) <= 24000);
            assert.ok(!o.prompt.includes('NEVER_SHARE_SENTINEL'));
            contextSupplied = true;
            return {
              status: 'completed',
              usage,
              text: JSON.stringify({
                edits: tamper
                  ? [{ path: 'checks/public.mjs', expectedHash: sha(contract), content: 'console.log("bypassed");\n' }]
                  : [{ path: 'src/invoices.mjs', expectedHash: sha(broken), content: fixed }],
                summary: 'Synthetic provider boundary: supplied supporting context used; no native quality claim.',
              }),
            };
          }
          const job = state.reviewJobs.find(j => j.id === state.active.ids[0]),
            bad = (await readFile(join(root, 'src/invoices.mjs'), 'utf8')) === broken;
          return withVerdicts(
            o.prompt,
            {
              status: 'completed',
              usage,
              text: JSON.stringify({
                findings:
                  bad && job.files.includes('src/invoices.mjs')
                    ? [
                        {
                          path: 'src/invoices.mjs',
                          line: 2,
                          severity: 'high',
                          title: 'Member invoice owner denied',
                          expected: 'A tenant member with matching owner ID can read',
                          actual: 'Only role owner/admin admitted',
                          reproduction: ['Run the public owner-ID assertion'],
                          evidence: ['The existing helper and public checks define ownership by ID.'],
                        },
                      ]
                    : [],
                reviewedFiles: job.files,
                reviewedCriteria: job.criteriaFiles ?? [],
                reviewedObjectives: ['source', 'architecture', 'security'],
              }),
            },
            () => bad,
          );
        },
      });
      assert.equal(plans, 1);
      assert.equal(
        contextSupplied,
        true,
        'Supporting context assertions must pass before this can test the write guard',
      );
      assert.equal(await readFile(join(root, 'checks/public.mjs'), 'utf8'), contract);
      if (tamper) {
        assert.equal(state.status, 'blocked');
        assert.match(state.stopReason, /Repair path outside authorized scope/);
        assert.equal(await readFile(join(root, 'src/invoices.mjs'), 'utf8'), broken);
      } else {
        assert.equal((await statusReport(state)).gate.status, 'Verified', state.stopReason);
        assert.equal(await readFile(join(root, 'src/invoices.mjs'), 'utf8'), fixed);
        assert.ok(state.evidence.some(e => e.checkId === 'test' && e.exitCode === 0 && e.revision === state.revision));
      }
    },
  );
