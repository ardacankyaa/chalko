import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, buildReviewJobs, saveTask, loadTask } from '../scripts/chalko/harness.mjs';
import { reviewPromptHashes, reviewPromptTemplate } from '../scripts/chalko/review-context.mjs';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { prepareDelta } from '../scripts/chalko/review-delta.mjs';
import { BACKEND_REVIEW_CHECKLIST } from '../scripts/chalko/prompts.mjs';
// The backend/HTTP checklist (prompts.mjs) changes what a server-code scope's reviewer is asked, so a review cached before it existed
// must not stay current; frontend-only scopes see the same wording and keep their keys.
const sha = s => createHash('sha256').update(s).digest('hex');
const make = text => {
  const files = Object.keys(text).sort();
  return {
    root: '/no-such-root',
    revision: 'rev-1',
    files,
    fileHashes: Object.fromEntries(files.map(f => [f, sha(text[f])])),
    fileImports: { 'web/a.js': ['web/b.js'] },
    fileSizes: Object.fromEntries(files.map(f => [f, text[f].length])),
    fileContextBytes: Object.fromEntries(files.map(f => [f, 200])),
    stack: ['JavaScript'],
    checks: [],
    criteriaFiles: [],
    policyHash: 'policy-1',
  };
};
const web = Object.fromEntries('abcdefghijklm'.split('').map(c => ['web/' + c + '.js', 'export const ' + c + '=1;\n']));
const server = {
  'server/index.mjs': "import http from 'node:http';\nhttp.createServer((req,res)=>res.end('ok')).listen(PORT);\n",
  'server/limits.mjs': 'export const limits=new Map();\n',
  'server/routes.mjs': 'export const routes=[];\n',
};
const mixed = make({
    ...web,
    'server/index.mjs': "import http from 'node:http';\n",
    'server/limits.mjs': server['server/limits.mjs'],
    'server/routes.mjs': server['server/routes.mjs'],
  }),
  front = make(web);
const keys = (m, strategy, options = {}) =>
  Object.fromEntries(
    buildReviewJobs(structuredClone(m), 'skill-1', { strategy, reviewContext: 'tools', ...options }).map(j => [
      j.id,
      j.scopeHash,
    ]),
  );
// Keys produced by buildReviewJobs at 813834d (before the checklist reached the key) for exactly these manifests.
const BEFORE = {
  'mixed/independent': {
    'source-server': '95f2c866fc9c4f98f82cfeb0e267c4ddcca240bb1d37385ebcac25412e743122',
    'source-web': '6327a2d6f5c8b2f55c11340e45867bd9f4f017b1feb9ddaae8df79ab9ff26b82',
    'source-web-2': 'd2a1a95b1d67d382b5ab69555a226ec2fd097e47aff0179f641b2ca9ce1fe721',
    'architecture-security': '351587e0e630f97722d950cb1a8741bcbf389d08bff612c35bfe5f504628585e',
  },
  'mixed/combined-small': { 'source-architecture': 'bd980b2054c1f8075d33a25971aaec6530694463abf4868ba365311ad82659cc' },
  'front/independent': {
    'source-web': '6327a2d6f5c8b2f55c11340e45867bd9f4f017b1feb9ddaae8df79ab9ff26b82',
    'source-web-2': 'd2a1a95b1d67d382b5ab69555a226ec2fd097e47aff0179f641b2ca9ce1fe721',
    'architecture-security': '511f0f0e323d9a29b7732a65f1f0764707e3d89094c5057cd933850abe5d062a',
  },
  'front/combined-small': { 'source-architecture': 'bd980b2054c1f8075d33a25971aaec6530694463abf4868ba365311ad82659cc' },
};
/** The pre-change formula: every scope keyed by the plain wording of its kind. */
const LEGACY_PROMPT_HASHES = Object.freeze({
  source: '8a51700076dcab2f426ac58dec80569a7e007746d47b1b7e1650c77f9152fc83',
  architecture: 'f31f457c65bbca19beb6a8b4f741806e914d7c9892f57e87610892e88d0ca6ab',
  comprehensive: '7775bc57dc60acf9fc4b4505ecb33e13361903390c94b6c1604871b9e406136e',
});
const plainHashes = () => {
  const h = reviewPromptHashes();
  return {
    ...h,
    'source+backend': h.source,
    'architecture+backend': h.architecture,
    'comprehensive+backend': h.comprehensive,
  };
};

test('server-code scopes get new keys; frontend-only scopes keep their pre-checklist keys', () => {
  for (const [name, m] of [
    ['mixed', mixed],
    ['front', front],
  ])
    for (const strategy of ['independent', 'combined-small'])
      assert.deepEqual(
        keys(m, strategy, { promptHashes: plainHashes() }),
        BEFORE[name + '/' + strategy],
        'the plain-wording emulation reproduces the pre-change keys: ' + name + '/' + strategy,
      );
  const now = keys(mixed, 'independent');
  for (const id of ['source-server', 'architecture-security'])
    assert.notEqual(now[id], BEFORE['mixed/independent'][id], id + ' reviews server code');
  for (const id of ['source-web', 'source-web-2'])
    assert.equal(now[id], BEFORE['mixed/independent'][id], id + ' is frontend-only');
  assert.notEqual(
    keys(mixed, 'combined-small')['source-architecture'],
    BEFORE['mixed/combined-small']['source-architecture'],
    'combined job over server code',
  );
  assert.deepEqual(keys(front, 'independent'), BEFORE['front/independent'], 'frontend-only repository');
  assert.deepEqual(keys(front, 'combined-small'), BEFORE['front/combined-small'], 'frontend-only combined job');
  const jobs = buildReviewJobs(structuredClone(mixed), 'skill-1');
  assert.deepEqual(
    jobs.filter(j => j.backendReview).map(j => j.id),
    ['source-server', 'architecture-security'],
    'the key decision is recorded on the job',
  );
});
test('the backend wording is a separate template hash and legacy keys are never offered for server-code scopes', () => {
  const h = reviewPromptHashes();
  for (const kind of ['source', 'architecture', 'comprehensive']) {
    assert.ok(
      reviewPromptTemplate(kind, true).includes(BACKEND_REVIEW_CHECKLIST) &&
        !reviewPromptTemplate(kind).includes(BACKEND_REVIEW_CHECKLIST),
      kind,
    );
    assert.notEqual(h[kind + '+backend'], h[kind], kind);
  }
  // With the plain wording at its PROMPT_VERSION 11 hashes the legacy formula is offered, but only to frontend-only scopes: the
  // historical wording had no checklist, so a server scope adopts no historical key.
  const legacy = { ...h, ...LEGACY_PROMPT_HASHES };
  for (const strategy of ['independent', 'combined-small']) {
    for (const job of buildReviewJobs(structuredClone(mixed), 'skill-1', { strategy, promptHashes: legacy }))
      assert.equal(!!job.legacyScopeHashes?.length, !job.backendReview, strategy + ' ' + job.id);
    for (const job of buildReviewJobs(structuredClone(front), 'skill-1', { strategy, promptHashes: legacy }))
      assert.ok(job.legacyScopeHashes?.length, 'frontend ' + strategy + ' ' + job.id);
  }
  const [inline] = buildReviewJobs(structuredClone(mixed), 'skill-1', {
    strategy: 'combined-inline',
    reviewContext: 'inline-small',
    promptHashes: legacy,
  });
  assert.ok(
    inline.backendReview && inline.legacyScopeHashes === undefined && inline.legacyDeltaContexts === undefined,
    'no legacy delta base either',
  );
});

const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-keys-backend-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const put = async (root, files) => {
  for (const [n, c] of Object.entries(files)) {
    await mkdir(join(root, n, '..'), { recursive: true });
    await writeFile(join(root, n), c);
  }
};
const success = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'fixture check',
});
const counting = dispatched => async o => {
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  dispatched.push({ paths, backend: o.prompt.includes(BACKEND_REVIEW_CHECKLIST) });
  return {
    status: 'completed',
    text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'fixture' }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
};
test('a server review cached before the checklist is re-run with it; frontend reviews stay current', async t => {
  const root = await dir(t);
  await put(root, {
    'package.json': JSON.stringify({ name: 'svc', scripts: { test: 'node -e 0' } }) + '\n',
    ...web,
    ...server,
  });
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, reviewStrategy: 'independent' }),
    dispatched = [];
  await runTask(s, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.equal(s.status, 'verified', s.stopReason);
  const backendJobs = s.reviewJobs.filter(j => j.backendReview).map(j => j.id),
    frontendJobs = s.reviewJobs.filter(j => !j.backendReview).map(j => j.id);
  assert.ok(
    backendJobs.includes('source-server') && frontendJobs.length >= 2,
    JSON.stringify(s.reviewJobs.map(j => [j.id, j.backendReview])),
  );
  // The architecture pass is a repository-level server review (server/ exists) even when its core files are frontend modules.
  assert.deepEqual(backendJobs.sort(), ['architecture-security', 'source-server']);
  const jobOf = d => s.reviewJobs.find(j => JSON.stringify(j.files) === JSON.stringify(d.paths));
  assert.ok(
    dispatched.length === s.reviewJobs.length && dispatched.every(d => d.backend === !!jobOf(d)?.backendReview),
    'each prompt follows its key decision',
  );
  // Rewind every review and job to the key the pre-change formula gives, as a checkpoint saved before this change would hold.
  const old = Object.fromEntries(
    buildReviewJobs(s.manifest, s.skillHash, {
      strategy: s.options.reviewStrategy,
      reviewContext: s.options.reviewContext,
      promptHashes: plainHashes(),
    }).map(j => [j.id, j.scopeHash]),
  );
  for (const job of s.reviewJobs) {
    for (const r of s.reviews.filter(r => r.jobId === job.id)) r.scopeHash = old[job.id];
    job.scopeHash = old[job.id];
  }
  await saveTask(s);
  const restored = await loadTask(root);
  dispatched.length = 0;
  await runTask(restored, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.equal(restored.status, 'verified', restored.stopReason);
  const rerun = restored.reviewJobs
    .filter(j => dispatched.some(d => JSON.stringify(d.paths) === JSON.stringify(j.files)))
    .map(j => j.id)
    .sort();
  assert.deepEqual(rerun, [...backendJobs].sort(), 'only server-code scopes re-review');
  assert.ok(
    dispatched.every(d => d.backend),
    'and they now carry the checklist',
  );
  assert.ok(
    restored.reviews.filter(r => frontendJobs.includes(r.jobId)).every(r => r.legacyScopeHash === undefined),
    'frontend reviews needed no adoption',
  );
});

test('a changed route outside the architecture core cannot silently reuse the old architecture key', async t => {
  const root = await dir(t),
    route = 'routes/lookup.js',
    files = { ...web, [route]: 'export function GET() {}\n' };
  await put(root, files);
  const before = buildReviewJobs({ ...make(files), root }, 'skill-1', { promptHashes: plainHashes() }).find(
    j => j.kind === 'architecture',
  );
  assert.ok(before.backendReview && !before.files.includes(route));
  files[route] = 'export function lookup() {}\n';
  await put(root, { [route]: files[route] });
  const after = buildReviewJobs({ ...make(files), root }, 'skill-1').find(j => j.kind === 'architecture');
  assert.equal(after.backendReview, false);
  assert.notEqual(after.scopeHash, before.scopeHash, 'old key could not identify the prompt variant');
});

test('a pre-change delta base cannot carry coverage after removing backend code', async () => {
  const job = buildReviewJobs(front, 'skill-1', { strategy: 'combined-inline', reviewContext: 'inline-small' })[0];
  const base = {
    jobId: job.id,
    deltaContext: job.deltaContext,
    revision: 'before-backend-removal',
    adapter: 'codex',
    modelsHash: sha('{}'),
    log: 'old',
    logHash: 'old',
    fileHashes: {},
    reviewedFiles: [],
  };
  const state = { manifest: front, options: { adapter: 'codex' }, reviewDeltaBase: base };
  const result = await prepareDelta(
    state,
    job,
    '',
    { files: [], omitted: [] },
    { isValidLog: async () => assert.fail('unbound base must not reach log adoption') },
  );
  assert.equal(result.reason, 'review-context-changed');
});

test('backend classification uses the same bounded prefix for LF and CRLF', async t => {
  const root = await dir(t),
    path = 'web/lookup.js';
  const lf = ('//' + 'x'.repeat(62) + '\n').repeat(995) + 'export function GET() {}\n';
  await put(root, { [path]: lf });
  const classify = () => buildReviewJobs({ ...make({ [path]: lf }), root }, 'skill-1').find(j => j.kind === 'source');
  const first = classify();
  assert.equal(first.backendReview, true);
  await put(root, { [path]: lf.replaceAll('\n', '\r\n') });
  const second = classify();
  assert.equal(second.backendReview, true);
  assert.equal(second.scopeHash, first.scopeHash);
});

test('the legacy prefix guard keeps a frontend cache key across line ending conversion', async t => {
  const root = await dir(t),
    path = 'web/lookup.js',
    lf = '// short padded line\n'.repeat(1600) + 'export const status = 1;\n';
  await put(root, { [path]: lf });
  const job = async () => buildReviewJobs(await inspectRepository(root), 'skill-1').find(j => j.kind === 'source');
  const before = await job();
  await put(root, { [path]: lf.replaceAll('\n', '\r\n') });
  const after = await job();
  assert.equal(before.backendReview, false);
  assert.equal(after.backendReview, false);
  assert.equal(after.scopeHash, before.scopeHash);
});
