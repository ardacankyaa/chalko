import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildReviewPrompt,
  AGENT_SECURITY_CHECKLIST,
  FRONTEND_SECURITY_CHECKLIST,
} from '../scripts/chalko/prompts.mjs';
import {
  reviewPromptHashes,
  securityPromptHashes,
  promptVariantKey,
  reviewPromptTemplate,
} from '../scripts/chalko/review-context.mjs';
import { buildReviewJobs } from '../scripts/chalko/review-planner.mjs';

const LEGACY_PROMPT_HASHES = Object.freeze({
  source: '8a51700076dcab2f426ac58dec80569a7e007746d47b1b7e1650c77f9152fc83',
  architecture: 'f31f457c65bbca19beb6a8b4f741806e914d7c9892f57e87610892e88d0ca6ab',
  comprehensive: '7775bc57dc60acf9fc4b4505ecb33e13361903390c94b6c1604871b9e406136e',
});

const sha = s => createHash('sha256').update(s).digest('hex');
async function mk(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-prompts-sec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function put(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), body);
  }
}
const manifestFor = (root, files, stack = ['JavaScript']) => ({
  root,
  revision: 'rev-1',
  files: Object.keys(files).sort(),
  fileHashes: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)])),
  fileSizes: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.byteLength(v)])),
  fileContextBytes: Object.fromEntries(Object.keys(files).map(k => [k, 250])),
  stack,
  checks: [{ id: 'test', command: ['node', '-e', '0'] }],
  criteriaFiles: [],
  policyHash: 'policy-1',
  digest: 'Repository details\n' + Object.keys(files).sort().join('\n'),
});

test('security checklists stay compact, generic, and preserve base 6-key prompt hashes', () => {
  assert.ok(
    Buffer.byteLength(AGENT_SECURITY_CHECKLIST) <= 650,
    'agent bytes: ' + Buffer.byteLength(AGENT_SECURITY_CHECKLIST),
  );
  assert.ok(
    Buffer.byteLength(FRONTEND_SECURITY_CHECKLIST) <= 650,
    'frontend bytes: ' + Buffer.byteLength(FRONTEND_SECURITY_CHECKLIST),
  );
  const base = reviewPromptHashes();
  assert.equal(Object.keys(base).length, 6);
  assert.equal(new Set(Object.values(base)).size, 6);

  // Confirm template with explicit false security flags keeps exact legacy hash alignment helper working
  for (const kind of ['source', 'architecture', 'comprehensive']) {
    assert.ok(!reviewPromptTemplate(kind).includes(AGENT_SECURITY_CHECKLIST));
    assert.ok(!reviewPromptTemplate(kind).includes(FRONTEND_SECURITY_CHECKLIST));
    assert.ok(reviewPromptTemplate(kind, false, { agentSecurityReview: true }).includes(AGENT_SECURITY_CHECKLIST));
    assert.ok(
      reviewPromptTemplate(kind, false, { frontendSecurityReview: true }).includes(FRONTEND_SECURITY_CHECKLIST),
    );
  }
  const sec = securityPromptHashes();
  assert.equal(Object.keys(sec).length, 24);
  assert.equal(new Set(Object.values(sec)).size, 24);
  assert.equal(sec[promptVariantKey('source')], base.source);
  assert.equal(sec[promptVariantKey('architecture', { backend: true })], base['architecture+backend']);
  assert.equal(Object.keys(LEGACY_PROMPT_HASHES).length, 3);
});

test('agent/MCP surfaces trigger AGENT_SECURITY_CHECKLIST and re-key only affected scopes', async t => {
  const dir = await mk(t);
  const files = {
    '.mcp.json': JSON.stringify({ mcpServers: { local: { command: 'node', args: ['src/mcp.js'] } } }),
    'src/mcp.js': 'import {Server} from "@modelcontextprotocol/sdk/server";\nexport const s=Server;\n',
    'src/util.js': 'export const add=(a,b)=>a+b;\n',
  };
  await put(dir, files);
  const manifest = manifestFor(dir, files);
  const jobs = buildReviewJobs(manifest, 'skill-1', { strategy: 'independent', reviewContext: 'tools' });
  assert.ok(jobs[0].agentSecurityReview === true);
  const prompt = buildReviewPrompt(
    { root: dir, manifest, revision: 'rev-1' },
    { kind: 'source', files: ['src/mcp.js'] },
    '',
    { files: [], omitted: [] },
    { body: '[]' },
  );
  assert.ok(prompt.includes(AGENT_SECURITY_CHECKLIST));
  assert.ok(!prompt.includes(FRONTEND_SECURITY_CHECKLIST));

  const plainPrompt = buildReviewPrompt(
    { root: dir, manifest, revision: 'rev-1' },
    { kind: 'source', files: ['src/util.js'] },
    '',
    { files: [], omitted: [] },
    { body: '[]' },
  );
  assert.ok(!plainPrompt.includes(AGENT_SECURITY_CHECKLIST));
  assert.ok(!plainPrompt.includes(FRONTEND_SECURITY_CHECKLIST));

  // Combined job gets legacyScopeHashes ONLY when no domain checklist is active.
  const plainFiles = { 'src/a.js': 'export const a=1;\n', 'src/b.js': 'export const b=2;\n' };
  await put(dir, plainFiles);
  const plainManifest = manifestFor(dir, plainFiles);
  const plainJobs = buildReviewJobs(plainManifest, 'skill-1', {
    strategy: 'combined-small',
    promptHashes: LEGACY_PROMPT_HASHES,
  });
  assert.ok(plainJobs[0].legacyScopeHashes?.length >= 1);
  assert.equal(plainJobs[0].agentSecurityReview, undefined);

  const agentFiles = { ...plainFiles, '.github/workflows/ci.yml': 'on: push\njobs:\n  t:\n    steps: []\n' };
  await put(dir, agentFiles);
  const agentJobs = buildReviewJobs(manifestFor(dir, agentFiles), 'skill-1', {
    strategy: 'combined-small',
    promptHashes: { ...reviewPromptHashes(), ...LEGACY_PROMPT_HASHES },
  });
  assert.equal(agentJobs[0].agentSecurityReview, true);
  assert.equal(agentJobs[0].legacyScopeHashes, undefined);
  assert.notEqual(agentJobs[0].scopeHash, plainJobs[0].scopeHash);
});

test('frontend security sinks trigger FRONTEND_SECURITY_CHECKLIST without matching plain React modules', async t => {
  const dir = await mk(t);
  const files = {
    'web/plain.jsx': 'import {useState} from "react";\nexport function Plain(){return useState(0);}\n',
    'web/view.js': 'export function draw(el,msg){el.inner' + 'HTML=msg;window.post' + 'Message(msg,"*");}\n',
  };
  await put(dir, files);
  const manifest = manifestFor(dir, files, ['JavaScript', 'Web frontend']);
  const state = { root: dir, manifest, revision: 'rev-1' };
  assert.ok(
    !buildReviewPrompt(
      state,
      { kind: 'source', files: ['web/plain.jsx'] },
      '',
      { files: [], omitted: [] },
      { body: '[]' },
    ).includes(FRONTEND_SECURITY_CHECKLIST),
  );
  assert.ok(
    buildReviewPrompt(
      state,
      { kind: 'source', files: ['web/view.js'] },
      '',
      { files: [], omitted: [] },
      { body: '[]' },
    ).includes(FRONTEND_SECURITY_CHECKLIST),
  );

  const plainJob = buildReviewJobs(manifestFor(dir, { 'web/plain.jsx': files['web/plain.jsx'] }), 'skill-1')[0];
  const sinkJob = buildReviewJobs(manifest, 'skill-1')[0];
  assert.equal(plainJob.frontendSecurityReview, undefined);
  assert.equal(sinkJob.frontendSecurityReview, true);
  assert.notEqual(sinkJob.scopeHash, plainJob.scopeHash);
});

test('security content scans refuse symlink/junction paths escaping root', async t => {
  const base = await mk(t);
  const inner = join(base, 'repo'),
    outside = join(base, 'outside');
  await mkdir(inner, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'evil.js'), 'el.inner' + 'HTML=x; local' + 'Storage.getItem("k");\n');
  await writeFile(join(inner, 'ok.js'), 'export const ok=1;\n');
  try {
    await symlink(outside, join(inner, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    t.skip('Symlink/junction unavailable: ' + e.code);
    return;
  }
  const state = { root: inner, manifest: manifestFor(inner, { 'ok.js': 'export const ok=1;\n' }) };
  const prompt = buildReviewPrompt(
    state,
    { kind: 'source', files: ['linked/evil.js', 'ok.js'] },
    '',
    { files: [], omitted: [] },
    { body: '[]' },
  );
  assert.ok(!prompt.includes(FRONTEND_SECURITY_CHECKLIST));
  assert.ok(!prompt.includes(AGENT_SECURITY_CHECKLIST));
});

test('agent path matches nested .agents/.claude/.codex files without false-triggering src/hooks.mjs, and postMessage/document.write match object/string calls', async t => {
  const dir = await mk(t);
  const files = {
    'src/hooks.mjs': 'export const useX=()=>1;\n',
    '.agents/hooks.json': '{}\n',
    '.claude/commands/deploy.md': '# Deploy\n',
    '.codex/rules/r.rules': 'prefix_rule()\n',
    'web/msg.js': 'window.post' + 'Message({type:"x"},"*"); document.write("<b>hi</b>");\n',
  };
  await put(dir, files);
  const state = { root: dir, manifest: manifestFor(dir, files), revision: 'rev-1' };
  const hookPrompt = buildReviewPrompt(
    state,
    { kind: 'source', files: ['src/hooks.mjs'] },
    '',
    { files: [], omitted: [] },
    { body: '[]' },
  );
  assert.ok(
    !hookPrompt.includes(AGENT_SECURITY_CHECKLIST),
    'plain src/hooks.mjs must not trigger AGENT_SECURITY_CHECKLIST',
  );
  for (const p of ['.agents/hooks.json', '.claude/commands/deploy.md', '.codex/rules/r.rules']) {
    const pPrompt = buildReviewPrompt(
      state,
      { kind: 'source', files: [p] },
      '',
      { files: [], omitted: [] },
      { body: '[]' },
    );
    assert.ok(pPrompt.includes(AGENT_SECURITY_CHECKLIST), 'expected AGENT_SECURITY_CHECKLIST for ' + p);
  }
  const msgPrompt = buildReviewPrompt(
    state,
    { kind: 'source', files: ['web/msg.js'] },
    '',
    { files: [], omitted: [] },
    { body: '[]' },
  );
  assert.ok(msgPrompt.includes(FRONTEND_SECURITY_CHECKLIST));
});
