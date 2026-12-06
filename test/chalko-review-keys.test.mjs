import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createTask,
  runTask,
  buildReviewJobs,
  adoptLegacyKeys,
  saveTask,
  loadTask,
} from '../scripts/chalko/harness.mjs';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { reviewPromptHashes, reviewPromptTemplate } from '../scripts/chalko/review-context.mjs';
// Review scope keys (docs/COMPLETION-GATE.md, Reviewer efficiency): what a key holds, and which earlier checkpoint keys remain
// reusable. A formula-only migration may preserve a review when its original prompt hash still matches; changed wording must re-review.
// Live, 3fecb32 changed every key of a CRLF worktree without source edits and the next stop re-reviewed 21 scopes (22 calls).
const sha = s => createHash('sha256').update(s).digest('hex');
const dir = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko-keys-'));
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
  dispatched.push({ paths, architecture: o.prompt.includes('architecture/security:') });
  return {
    status: 'completed',
    text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'fixture' }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
};

// A fixed manifest with CRLF files. The expected legacy keys were produced by buildReviewJobs at 9a12c74 (normalized hashes) and
// at 218801e (raw hashes, before 3fecb32) for exactly this manifest.
const text = {
  'AGENTS.md': '# Rules\r\nKeep it small.\r\n',
  'package.json': '{"name":"x"}\r\n',
  'src/a.js': "import {b} from './b.js';\r\nexport const a=b+1;\r\n",
  'src/b.js': 'export const b=1;\r\n',
  'src/c.js': 'export const c=2;\n',
};
const files = Object.keys(text).sort();
const golden = {
  root: '/r',
  revision: 'rev-1',
  files,
  fileHashes: Object.fromEntries(files.map(f => [f, sha(text[f])])),
  fileReviewHashes: Object.fromEntries(files.map(f => [f, sha(text[f].replace(/\r\n/g, '\n'))])),
  fileImports: { 'src/a.js': ['src/b.js'] },
  fileSizes: Object.fromEntries(files.map(f => [f, text[f].length])),
  fileContextBytes: Object.fromEntries(files.map(f => [f, 200])),
  stack: ['JavaScript'],
  checks: [],
  criteriaFiles: [],
  policyHash: 'policy-1',
};
const LEGACY_PROMPT_HASHES = Object.freeze({
  source: '8a51700076dcab2f426ac58dec80569a7e007746d47b1b7e1650c77f9152fc83',
  architecture: 'f31f457c65bbca19beb6a8b4f741806e914d7c9892f57e87610892e88d0ca6ab',
  comprehensive: '7775bc57dc60acf9fc4b4505ecb33e13361903390c94b6c1604871b9e406136e',
});

test('historical key formulas match only when their original prompt hashes are supplied', () => {
  const options = { strategy: 'independent', reviewContext: 'tools', promptHashes: LEGACY_PROMPT_HASHES };
  const split = buildReviewJobs(structuredClone(golden), 'skill-1', options);
  const source = split.find(j => j.id === 'source-0'),
    architecture = split.find(j => j.kind === 'architecture');
  assert.notEqual(
    source.scopeHash,
    'a70d11e192da465088618240c013399a4d95148e8cc60037685c27f3e47b6938',
    'the key formula changed',
  );
  assert.ok(
    source.legacyScopeHashes.includes('a70d11e192da465088618240c013399a4d95148e8cc60037685c27f3e47b6938'),
    '9a12c74 key (normalized hashes)',
  );
  assert.ok(
    source.legacyScopeHashes.includes('008a40ba9bf9c2427184f0a0f9a62b8ac396c58bb9036d98f6dea96d082e8f85'),
    '218801e key (raw hashes)',
  );
  assert.deepEqual(architecture.legacyScopeHashes, [
    '08e0238b1701772dc34511b1a6e45d2d9770f9384aa0fe6c5f1e5b29033145cb',
  ]);
  const [small] = buildReviewJobs(structuredClone(golden), 'skill-1', { ...options, strategy: 'combined-small' });
  assert.deepEqual(small.legacyScopeHashes.sort(), [
    '2b29f898e0626af1992115c1be7dbe66759ec34c13e3fcdaf7df2d8dca242f20',
    '5411e6bc47c3c6f0f7e081ec2d44d99f21ed96207cf4a3b3d6cb2dca76fe8fce',
  ]);
  const [inline] = buildReviewJobs(structuredClone(golden), 'skill-1', {
    ...options,
    strategy: 'combined-inline',
    reviewContext: 'inline-small',
  });
  assert.deepEqual(inline.legacyScopeHashes.sort(), [
    '83f98b1d9164702e1e1f758e18f0882ef034c97ef5e9ca3ff1325945c9507e91',
    'ed5cccc1462e42773c0fdd7a28ad3099fb7fff9cab203ee724ac0e0b091eee1e',
  ]);
  assert.deepEqual(inline.legacyDeltaContexts.sort(), [
    '44b80b3e9c53d25cce1d2bb9715f7a0b65962c0a30698e9c4f0fb8661200e89a',
    'ffec3db1ee9115e5d2a8884f8fd9302370d10ccaeaf604c76355326432b57fa2',
  ]);
  const current = buildReviewJobs(structuredClone(golden), 'skill-1', {
      strategy: 'independent',
      reviewContext: 'tools',
    }),
    currentSource = current.find(j => j.id === 'source-0');
  assert.equal(currentSource.legacyScopeHashes, undefined, 'current wording must not claim the historical prompt hash');
  assert.notEqual(
    currentSource.scopeHash,
    source.scopeHash,
    'the changed inline-review note changes the current source key',
  );
  const stale = { reviews: [{ jobId: source.id, scopeHash: source.legacyScopeHashes.at(-1) }] };
  adoptLegacyKeys(stale, [currentSource]);
  assert.deepEqual(
    stale.reviews,
    [{ jobId: source.id, scopeHash: source.legacyScopeHashes.at(-1) }],
    'current wording must not adopt an old review',
  );
  const reworded = { ...reviewPromptHashes(), source: '0'.repeat(64) },
    after = buildReviewJobs(structuredClone(golden), 'skill-1', {
      strategy: 'independent',
      reviewContext: 'tools',
      promptHashes: reworded,
    });
  assert.equal(
    after.find(j => j.id === 'source-0').legacyScopeHashes,
    undefined,
    'a changed source prompt cannot adopt earlier reviews',
  );
  assert.notEqual(after.find(j => j.id === 'source-0').scopeHash, currentSource.scopeHash);
  assert.equal(
    after.find(j => j.kind === 'architecture').scopeHash,
    current.find(j => j.kind === 'architecture').scopeHash,
    'a source wording change leaves the architecture pass current',
  );
});

test('the reviewer wording that keys a scope includes the adapter preamble, prompt, criteria and snapshot framing', () => {
  const template = reviewPromptTemplate('source');
  for (const part of [
    'You are a scoped repository reviewer',
    'source review: inspect functionality',
    'Hash-checked project criteria',
    'Prior source findings',
    'Hash-checked source snapshots',
    'Inline review: every file and required criterion assigned to this review',
    'Tools are disabled for this inline review',
  ])
    assert.ok(template.includes(part), part);
  assert.ok(!template.includes('/r') && template.includes('<root>'), 'repository data are placeholders');
  const hashes = reviewPromptHashes();
  assert.equal(new Set(Object.values(hashes)).size, 6, 'three job kinds, each with and without the backend checklist');
  assert.deepEqual(reviewPromptHashes(), hashes);
});

test('a key ignores the project folder, the CHALKO checkout path and line endings', () => {
  const a = buildReviewJobs(structuredClone(golden), 'skill-1'),
    moved = {
      ...structuredClone(golden),
      root: '/elsewhere/.claude/worktrees/w',
      checks: [{ id: 'chalko:ui', command: ['node', '/other/chalko/scripts/chalko/ui-check.mjs', '--root', '.'] }],
      fileHashes: Object.fromEntries(files.map(f => [f, sha(text[f].replace(/\r\n/g, '\n'))])),
    };
  assert.deepEqual(
    buildReviewJobs(moved, 'skill-1').map(j => j.scopeHash),
    a.map(j => j.scopeHash),
  );
});

test('saved reviews with earlier wording re-review once, then current wording is reusable', async t => {
  const root = await dir(t);
  await put(root, {
    'package.json': JSON.stringify({ name: 'keys', scripts: { test: 'node -e 0' } }) + '\r\n',
    'src/core.js': 'export const core=1;\r\n',
    ...Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => [
        'src/m' + String(i).padStart(2, '0') + '.js',
        "import {core} from './core.js';\r\nexport const v" + i + '=core;\r\n',
      ]),
    ),
    'docs/a.md': 'a\r\n',
    'docs/b.md': 'b\r\n',
    'docs/c.md': 'c\r\n',
  });
  const s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    dispatched = [];
  await runTask(s, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.ok(s.reviewJobs.length >= 4);
  const historical = buildReviewJobs(s.manifest, s.skillHash, {
    strategy: s.options.reviewStrategy,
    reviewContext: s.options.reviewContext,
    promptHashes: LEGACY_PROMPT_HASHES,
  });
  for (const job of s.reviewJobs) {
    const oldJob = historical.find(candidate => candidate.id === job.id);
    assert.ok(oldJob?.legacyScopeHashes?.length, job.id + ' must have historical golden keys');
    const old = oldJob.legacyScopeHashes.at(-1);
    for (const review of s.reviews.filter(r => r.jobId === job.id)) review.scopeHash = old;
    job.scopeHash = old;
    delete job.legacyScopeHashes;
  }
  await saveTask(s);
  const restored = await loadTask(root);
  dispatched.length = 0;
  await runTask(restored, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.ok(dispatched.length > 0, 'saved reviews made with older wording are not current');
  assert.equal(restored.status, 'verified', restored.stopReason);
  assert.ok(
    restored.reviewJobs.every(job =>
      restored.reviews.some(review => review.jobId === job.id && review.scopeHash === job.scopeHash),
    ),
    'the refreshed evidence uses current scope keys',
  );
  dispatched.length = 0;
  await runTask(restored, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.equal(dispatched.length, 0, 'a fresh checkpoint with unchanged wording is reused');
  assert.equal(restored.status, 'verified', restored.stopReason);
  // A real content change still re-reviews the scopes it reaches.
  await writeFile(join(root, 'src/core.js'), 'export const core=2;\r\n');
  dispatched.length = 0;
  await runTask(restored, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.ok(dispatched.length >= 2, 'the edited scope, its importers and the architecture pass run again');
  assert.ok(!dispatched.some(d => d.paths.includes('docs/a.md')), 'the docs scope keeps its review');
});

test('adoptLegacyKeys rebinds only reviews whose recorded key is a legacy key of the same job', () => {
  const state = {
    reviews: [
      { jobId: 'a', scopeHash: 'old' },
      { jobId: 'b', scopeHash: 'other' },
      { jobId: 'c', scopeHash: 'old' },
    ],
    reviewDeltaBase: { jobId: 'a', deltaContext: 'd-old', backendReview: false },
  };
  adoptLegacyKeys(state, [
    {
      id: 'a',
      scopeHash: 'new',
      legacyScopeHashes: ['old'],
      backendReview: false,
      deltaContext: 'd-new',
      legacyDeltaContexts: ['d-old'],
    },
    { id: 'b', scopeHash: 'new-b', legacyScopeHashes: ['old'] },
  ]);
  assert.deepEqual(state.reviews, [
    { jobId: 'a', scopeHash: 'new', legacyScopeHash: 'old' },
    { jobId: 'b', scopeHash: 'other' },
    { jobId: 'c', scopeHash: 'old' },
  ]);
  assert.equal(state.reviewDeltaBase.deltaContext, 'd-new');
});

const archFixture = async t => {
  const root = await dir(t),
    modules = Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => [
        'src/screens/s' + String(i).padStart(2, '0') + '.js',
        "import {theme} from '../theme.js';\nexport const s" + i + '=theme;\n',
      ]),
    );
  await put(root, {
    'package.json': JSON.stringify({ name: 'arch', scripts: { test: 'node -e 0' } }) + '\n',
    'src/theme.js': 'export const theme=1;\n',
    'src/app.js':
      "import {s0} from './screens/s00.js';\nimport {theme} from './theme.js';\nexport const app=s0+theme;\n",
    ...modules,
  });
  return root;
};
test('the architecture pass re-runs when its files, an import edge or the file list change, not on any edit', async t => {
  const root = await archFixture(t),
    key = async () => buildReviewJobs(await inspectRepository(root), 'skill').find(j => j.kind === 'architecture');
  const before = await key();
  assert.ok(before.files.includes('src/theme.js'));
  assert.ok(!before.files.includes('src/screens/s07.js'));
  await writeFile(join(root, 'src/screens/s07.js'), "import {theme} from '../theme.js';\nexport const s7=theme+1;\n");
  assert.equal(
    (await key()).scopeHash,
    before.scopeHash,
    'a content edit to a screen outside the core files and their imports',
  );
  await writeFile(join(root, 'src/screens/s07.js'), "import {s0} from './s00.js';\nexport const s7=s0;\n");
  const edge = await key();
  assert.notEqual(edge.scopeHash, before.scopeHash, 'a changed import edge');
  await writeFile(join(root, 'src/theme.js'), 'export const theme=2;\n');
  const core = await key();
  assert.notEqual(core.scopeHash, edge.scopeHash, 'a core file edit');
  await put(root, { 'src/new.js': 'export const n=1;\n' });
  assert.notEqual((await key()).scopeHash, core.scopeHash, 'an added file');
  const flat = await dir(t);
  await put(flat, { 'a.py': 'x=1\n', 'b.py': 'y=2\n' });
  const m = await inspectRepository(flat),
    k = buildReviewJobs(m, 's').find(j => j.kind === 'architecture').scopeHash;
  await writeFile(join(flat, 'b.py'), 'y=3\n');
  assert.notEqual(
    buildReviewJobs(await inspectRepository(flat), 's').find(j => j.kind === 'architecture').scopeHash,
    k,
    'without an import graph it re-runs on every revision',
  );
});
test('a screen edit re-reviews its own scope and importers, not the architecture pass', async t => {
  const root = await archFixture(t),
    s = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true }),
    dispatched = [];
  await runTask(s, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.ok(dispatched.some(d => d.architecture));
  dispatched.length = 0;
  await writeFile(join(root, 'src/screens/s07.js'), "import {theme} from '../theme.js';\nexport const s7=theme+1;\n");
  await runTask(s, { executeCheck: success, invokeAgent: counting(dispatched) });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.ok(dispatched.some(d => d.paths.includes('src/screens/s07.js')));
  assert.ok(!dispatched.some(d => d.architecture), 'the architecture pass keeps its review');
});

test('turning on the visual review re-reviews only the scope that holds chalko.config.json', async t => {
  const root = await archFixture(t);
  await put(root, {
    'index.html': '<!doctype html><title>x</title><p>Hi</p>\n',
    'chalko.config.json': JSON.stringify({ checks: [{ id: 'test', command: ['node', '-e', '0'] }] }),
  });
  const keys = async () =>
    Object.fromEntries(
      (await createTask(root, 'audit', {})).reviewJobs.map(j => [
        j.id,
        { hash: j.scopeHash, config: j.files.includes('chalko.config.json') },
      ]),
    );
  const before = await keys();
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'test', command: ['node', '-e', '0'] }], visualReview: true }),
  );
  const after = await keys(),
    changed = Object.keys(after).filter(id => after[id].hash !== before[id]?.hash);
  assert.deepEqual(
    changed,
    Object.keys(after).filter(id => after[id].config),
    'only the scope reviewing the config file itself',
  );
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'test', command: ['node', '-e', '1'] }], visualReview: true }),
  );
  const checks = await keys();
  assert.ok(
    Object.keys(checks).filter(id => checks[id].hash !== after[id].hash).length > 1,
    'a check change still re-keys every scope: the reviewer sees the registration',
  );
});
