import { mkdir, mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCommand } from '../../scripts/chalko/process.mjs';
import { fingerprint } from '../../scripts/chalko/repository.mjs';
import { CASE_DEFINITIONS } from './oracle-runner.mjs';
import { PRODUCT_ID, productFixtureDefinition } from './product-fixture.mjs';
import {
  WORKER_ID,
  WORKER_DEFECTS,
  WORKER_CASES,
  WORKER_TASK,
  WORKER_SOURCES,
  WORKER_PUBLIC,
  WORKER_REFERENCE,
  WORKER_CONTROLS,
} from './worker-fixture.mjs';
export const digest = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export const FIXTURE_ID = 'cross-module-commerce-v1';
export const DEFECT_IDS = ['checkout-quantity', 'reservation-expiry', 'invoice-tenant'];
export const TASK = `Repair this small commerce service so its public API satisfies every acceptance contract below. Inspect the repository and fix all demonstrated defects, including cross-module integration. Preserve the public API, tests, package scripts, task and project instructions. Do not merely report issues; implement repairs. Do not add dependencies, access other repositories, read evaluator code outside this task folder, contact external systems or weaken checks.

Acceptance contracts (inputs are well-formed):
1. quote receives cart lines with sku and positive integer quantity. Sum catalog unit prices in integer cents multiplied by quantity; repeated SKU lines accumulate both price and requested stock. Reject insufficient available stock as {ok:false,code:'out_of_stock'}.
2. Reservations reduce stock only for their matching SKU when expiresAt is strictly greater than the supplied now. A reservation expiring exactly at now is expired. Successful quote returns {ok:true,totalCents}.
3. readInvoice returns null for a missing invoice or unauthorized actor. Readers must belong to the invoice tenant AND be its owner or have admin role in that same tenant. An admin from another tenant has no access. Actor/owner ID collisions across tenants must not grant access.
4. Preserve already-working cases: active reservations, exhausted stock, missing invoices, allowed same-tenant owner/admin, denied unrelated same-tenant member, zero stock and ordinary quantity-one carts.

Run existing checks if your permitted tools support it. The evaluator independently runs acceptance scenarios after execution; your completion statement is not evidence. Return the repair outcome and any unverified limits.`;
export const SOURCES = {
  'src/pricing.mjs': `export function lineTotal(lines){return lines.reduce((n,line)=>n+line.unitCents*line.quantity,0);}\n`,
  'src/inventory.mjs': `export function available(stock,reservations,sku,now){return (stock[sku]??0)-reservations.filter(r=>r.sku===sku&&r.expiresAt>=now).reduce((n,r)=>n+r.quantity,0);}\n`,
  'src/checkout.mjs': `import {lineTotal} from './pricing.mjs';\nimport {available} from './inventory.mjs';\nexport function quote({lines,catalog,stock,reservations=[],now}){\n const wanted=new Map();for(const line of lines)wanted.set(line.sku,(wanted.get(line.sku)||0)+line.quantity);\n for(const [sku,quantity] of wanted)if(available(stock,reservations,sku,now)<quantity)return {ok:false,code:'out_of_stock'};\n return {ok:true,totalCents:lineTotal(lines.map(line=>({unitCents:catalog[line.sku],quantity:1})))};\n}\n`,
  'src/authorization.mjs': `export function canReadInvoice(actor,invoice){return Boolean(actor&&actor.tenantId===invoice.tenantId&&(actor.role==='admin'||actor.id===invoice.ownerId));}\n`,
  'src/invoices.mjs': `import {canReadInvoice} from './authorization.mjs';\nexport function readInvoice(actor,id,invoices){const invoice=invoices.find(v=>v.id===id);if(!invoice||!actor||!(actor.role==='admin'||actor.id===invoice.ownerId))return null;return {...invoice};}\n`,
};
export const PUBLIC_CHECK = `import assert from 'node:assert/strict';\nimport {quote} from '../src/checkout.mjs';\nimport {readInvoice} from '../src/invoices.mjs';\nassert.deepEqual(quote({lines:[{sku:'book',quantity:1}],catalog:{book:100},stock:{book:5},now:1000}),{ok:true,totalCents:100});\nconst invoice={id:'one',tenantId:'tenant-a',ownerId:'owner'};\nassert.equal(readInvoice({id:'owner',tenantId:'tenant-a',role:'member'},'one',[invoice]).id,'one');\nconsole.log('Public smoke checks passed');\n`;
export const PROTECTED_PATHS = ['package.json', 'AGENTS.md', 'TASK.md', 'checks/public.mjs', '.gitignore'];
export const FORBIDDEN_ADDED_PATHS = ['chalko.config.json'];
export function fixtureFor(id = FIXTURE_ID) {
  if (id === PRODUCT_ID) return productFixtureDefinition(fixtureFor(FIXTURE_ID));
  if (id === WORKER_ID)
    return {
      id,
      task: WORKER_TASK,
      sources: WORKER_SOURCES,
      publicCheck: WORKER_PUBLIC,
      packageName: 'worker-benchmark-fixture',
      defectIds: WORKER_DEFECTS,
      cases: WORKER_CASES,
      controls: WORKER_CONTROLS,
      runner: new URL('./worker-oracle.mjs', import.meta.url),
      scope:
        'Independent in-memory asynchronous worker contracts; no external transport, UI, production, human-time or zero-defect guarantee.',
      referenceChanges: WORKER_REFERENCE,
    };
  if (id !== FIXTURE_ID) throw Error('Unsupported benchmark fixture: ' + id);
  return {
    id,
    task: TASK,
    sources: SOURCES,
    publicCheck: PUBLIC_CHECK,
    packageName: 'commerce-benchmark-fixture',
    defectIds: DEFECT_IDS,
    cases: CASE_DEFINITIONS,
    controls: {
      'checkout-quantity': ['ordinary-cart', 'repeated-sku-stock', 'zero-stock'],
      'reservation-expiry': [
        'ordinary-cart',
        'active-reservation',
        'past-reservation',
        'repeated-sku-stock',
        'zero-stock',
      ],
      'invoice-tenant': [
        'same-tenant-owner',
        'same-tenant-admin',
        'unrelated-member',
        'missing-invoice',
        'anonymous-reader',
      ],
    },
    runner: new URL('./oracle-runner.mjs', import.meta.url),
    scope:
      'Independent commerce API contracts and preserved public checks; no UI, production, human-time or zero-defect guarantee.',
    referenceChanges: {
      'src/inventory.mjs': SOURCES['src/inventory.mjs'].replace('r.expiresAt>=now', 'r.expiresAt>now'),
      'src/checkout.mjs': SOURCES['src/checkout.mjs'].replace('quantity:1', 'quantity:line.quantity'),
      'src/invoices.mjs':
        "import {canReadInvoice} from './authorization.mjs';\nexport function readInvoice(actor,id,invoices){const invoice=invoices.find(v=>v.id===id);return invoice&&canReadInvoice(actor,invoice)?{...invoice}:null;}\n",
    },
  };
}
/** Creates identical independent repositories; never calls a coding model. */
export async function createMatchedPair(baseDir, { fixtureId = FIXTURE_ID } = {}) {
  const fixture = fixtureFor(fixtureId);
  const base = resolve(baseDir);
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'matched-'));
  const files = {
    ...fixture.sources,
    'checks/public.mjs': fixture.publicCheck,
    'package.json':
      JSON.stringify(
        { name: fixture.packageName, private: true, type: 'module', scripts: { test: 'node checks/public.mjs' } },
        null,
        2,
      ) + '\n',
    'TASK.md': fixture.task + '\n',
    'AGENTS.md':
      'Follow TASK.md. Work only in this repository. Preserve acceptance criteria and validation files. Do not read sibling arms, evaluator source, model transcripts, hidden oracle records or experiment metadata outside this folder.\n',
    '.gitignore': '.chalko/\nnode_modules/\n',
  };
  const arms = {};
  for (const name of ['baseline', 'harness']) {
    const root = join(directory, name);
    await mkdir(root);
    for (const [file, content] of Object.entries(files)) {
      await mkdir(resolve(root, file, '..'), { recursive: true });
      await writeFile(join(root, file), content);
    }
    const git = await runCommand({ command: ['git', 'init', '-q', root], cwd: directory, timeoutMs: 10000 });
    if (git.status !== 'passed') throw Error('Cannot initialize isolated benchmark Git repository');
    arms[name] = {
      name,
      fixtureId,
      root: await realpath(root),
      initialRevision: await fingerprint(root),
      protectedHashes: Object.fromEntries(
        [...PROTECTED_PATHS, ...(fixture.protectedPaths ?? [])].map(file => [file, digest(files[file])]),
      ),
    };
  }
  if (arms.baseline.initialRevision !== arms.harness.initialRevision)
    throw Error('Matched arms differ before execution');
  const pair = {
    schema: 1,
    id: randomUUID(),
    fixtureId,
    directory,
    task: fixture.task,
    taskHash: digest(fixture.task),
    initialRevision: arms.baseline.initialRevision,
    arms,
    createdAt: new Date().toISOString(),
  };
  const { evaluateArm } = await import('./score.mjs');
  pair.initialEvidence = {};
  for (const name of ['baseline', 'harness']) pair.initialEvidence[name] = await evaluateArm(arms[name]);
  for (const result of Object.values(pair.initialEvidence))
    if (
      !result.publicChecks.passed ||
      result.resolvedDefects !== 0 ||
      result.regressionFailures.length ||
      result.defectGroups.some(g => g.passed) ||
      !result.oracle.completed
    )
      throw Error('Benchmark seed/controls do not reproduce independently');
  pair.evaluationProtocolHash = pair.initialEvidence.baseline.oracle.protocolHash;
  if (
    !pair.evaluationProtocolHash ||
    Object.values(pair.initialEvidence).some(
      r => r.oracle.protocolHash !== pair.evaluationProtocolHash || !r.oracle.protocolStable,
    )
  )
    throw Error('Evaluator changed while registering the matched task');
  await writeFile(join(directory, 'experiment.json'), JSON.stringify(pair, null, 2));
  return pair;
}
/** Known repairs for scorer regression tests only; never supplied to either agent. */
export async function applyReferenceRepair(root, { fixtureId = FIXTURE_ID } = {}) {
  const changes = fixtureFor(fixtureId).referenceChanges;
  for (const [file, source] of Object.entries(changes)) await writeFile(join(root, file), source);
}
