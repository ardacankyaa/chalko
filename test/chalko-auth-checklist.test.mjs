import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as prompts from '../scripts/chalko/prompts.mjs';
import {
  reviewPromptHashes,
  securityPromptHashes,
  promptVariantKey,
  reviewPromptTemplate,
} from '../scripts/chalko/review-context.mjs';
import { buildReviewJobs } from '../scripts/chalko/review-planner.mjs';
import { prepareDelta } from '../scripts/chalko/review-delta.mjs';

const { buildReviewPrompt, BACKEND_REVIEW_CHECKLIST } = prompts;
const AUTH = () => {
  assert.equal(typeof prompts.AUTH_REVIEW_CHECKLIST, 'string', 'AUTH_REVIEW_CHECKLIST is exported');
  return prompts.AUTH_REVIEW_CHECKLIST;
};
// Recorded at eb5c1fb: adding the auth checklist must keep every existing variant's template hash (review cache keys).
// An intentional wording change elsewhere updates these records in the same commit.
const BASE_HASHES = Object.freeze({
  source: '8cca631f1fd7b0a2974965b60f07137280bdc855ea2633e7289bbc8c7bc2459e',
  'source+backend': '194e3c40916fce4c5edfdcdd41b13668f38976cf0ffeec6da40df925f391e1e2',
  architecture: '2464b98ffbe3098b52903683c691d488c4144cf6881afd61fc5f950676e8b4cc',
  'architecture+backend': '464cd198d7b1e4707473d015fba544845ba4cb3437aecd517b624152595993ee',
  comprehensive: '7295779d9e817e54a20b1d93934ee7c4848c57c4a3294c2bab4e402ffd8e8cc0',
  'comprehensive+backend': '1f8dacb8d7e4109c39e5c0a8b8730e2e1f44f68bd84bd8720e05c9e0e3160b1f',
});
const SECURITY_HASHES_DIGEST = '22fd3b33718eea8450c63aa2a9543bca7f8455ad445a5561a3121d619edc44f5';
const sha = s => createHash('sha256').update(s).digest('hex');
async function repo(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  const manifest = {
    root,
    revision: 'rev-1',
    files: Object.keys(files).sort(),
    fileHashes: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)])),
    fileSizes: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.byteLength(v)])),
    fileContextBytes: Object.fromEntries(Object.keys(files).map(k => [k, 250])),
    stack: ['JavaScript'],
    checks: [{ id: 'test', command: ['node', '-e', '0'] }],
    criteriaFiles: [],
    policyHash: 'policy-1',
    digest: 'Repository details\n' + Object.keys(files).sort().join('\n'),
  };
  return { root, manifest, state: { root, manifest, revision: 'rev-1' } };
}
const promptFor = (state, files, kind = 'source') =>
  buildReviewPrompt(state, { kind, files }, '', { files: [], omitted: [] }, { body: '[]' });
const SESSION_SERVER = [
  'import http from "node:http";',
  'export function credentials(req){',
  ' const header=req.headers.authorization;',
  ' const cookie=req.headers.cookie;',
  ' return {header,cookie};',
  '}',
  'http.createServer((req,res)=>{res.end(JSON.stringify(credentials(req)));}).listen(process.env.PORT??3000);',
  '',
].join('\n');

test('auth checklist is compact, generic and names the recurring defect class', () => {
  const text = AUTH();
  assert.ok(Buffer.byteLength(text) <= 450, 'auth checklist bytes: ' + Buffer.byteLength(text));
  assert.match(
    text,
    /authentication failures \(missing, empty, malformed or invalid credentials\) return one consistent 401/,
  );
  assert.ok(text.startsWith('\n'));
  assert.match(text, /malformed/i);
  assert.match(text, /empty/i);
  assert.match(text, /invalid/i);
  assert.match(text, /never (?:silently )?(?:replaced|fall)/i, 'no silent fallback to another credential source');
  assert.match(text, /header/i);
  assert.match(text, /cookie/i);
  assert.match(text, /presence/i);
  assert.match(text, /valueless cookie/i);
  assert.match(text, /401/);
  assert.doesNotMatch(text, /pilot|account-service|chalko/i, 'no project-specific names');
  // The backend checklist keeps its own bound and is not where this lives.
  assert.ok(Buffer.byteLength(BACKEND_REVIEW_CHECKLIST) <= 700);
  assert.ok(!BACKEND_REVIEW_CHECKLIST.includes(text));
});

test('a scope that reads credentials gets the auth checklist; a plain server scope does not', async t => {
  const { state } = await repo(t, {
    'src/server.js': SESSION_SERVER,
    'src/health-server.js': 'import http from "node:http";\nhttp.createServer((q,s)=>s.end("ok")).listen(3000);\n',
    'web/client.js': 'export const load=t=>fetch("/me",{headers:{Authorization:"Bearer "+t}});\n',
    'src/util.js': 'export const add=(a,b)=>a+b;\n',
    'test/auth.test.js': 'const h=req.headers.authorization;\n',
  });
  const auth = promptFor(state, ['src/server.js']);
  assert.ok(auth.includes(AUTH()), 'credential-reading server code gets the checklist');
  assert.ok(auth.includes(BACKEND_REVIEW_CHECKLIST), 'the backend checklist stays');
  for (const files of [['src/health-server.js'], ['web/client.js'], ['src/util.js'], ['test/auth.test.js']])
    assert.ok(!promptFor(state, files).includes(AUTH()), 'no auth checklist for ' + files);
  // Other languages: Python and Go credential reads.
  const other = await repo(t, {
    'app/main.py': 'token = request.headers.get("Authorization")\n',
    'app/h.go': 'c, err := r.Cookie("session")\n',
  });
  assert.ok(promptFor(other.state, ['app/main.py']).includes(AUTH()));
  assert.ok(promptFor(other.state, ['app/h.go']).includes(AUTH()));
  // An explicit job flag wins over detection, like the other checklists.
  assert.ok(
    !buildReviewPrompt(
      state,
      { kind: 'source', files: ['src/server.js'], authReview: false },
      '',
      { files: [], omitted: [] },
      { body: '[]' },
    ).includes(AUTH()),
  );
});

// One fixture per server credential-read pattern, and client or cache code that must not count.
const AUTH_READS = {
  'src/destructure.js':
    'export const f=req=>{const {authorization,cookie}=req.headers;return [authorization,cookie];};\n',
  'svc/index.go': 'func h(w http.ResponseWriter, r *http.Request) { v := r.Header["Authorization"]; _ = v }\n',
  'svc/get.go': 'func h(w http.ResponseWriter, r *http.Request) { v := r.Header.Get("Authorization"); _ = v }\n',
  'web/headers.php': '<?php $h = getallheaders();\n',
  'app/symbol.rb': 'id = cookies[:session_id]\n',
  'app/signed.rb': 'id = cookies.signed[:user_id]\n',
  'app/flask_auth.py': 'auth = request.authorization\n',
  'app/fastapi_param.py': 'def me(authorization: str | None = Header(default=None)):\n    return authorization\n',
  'app/fastapi_annotated.py': 'def me(sid: Annotated[str | None, Cookie()] = None):\n    return sid\n',
  'src/signed.js': 'export const sid=req=>req.signedCookies.sid;\n',
  'src/Me.java': 'public String me(@RequestHeader("Authorization") String auth){return auth;}\n',
  'src/Servlet.java': 'String a = request.getHeader("Authorization");\n',
  'src/Headers.cs': 'var a = Request.Headers["Authorization"];\n',
  'src/Cookies.cs': 'var c = Request.Cookies["sid"];\n',
  'src/getter-express.js': 'import express from "express";\nexport const t=r=>r.get("authorization");\n',
  'server/getter.js': 'export const t=x=>x.header("cookie");\n',
};
const CLIENT_READS = {
  'web/interceptor.js':
    'api.interceptors.request.use(config=>{config.headers.Authorization = token;return config;});\n',
  'web/bracket.js': 'opts.headers["Authorization"] = "Bearer " + t;\n',
  'web/response.js': 'export const c=res=>res.headers.get("cookie");\n',
  'web/cache.js': 'export const v=cache=>cache.get("cookie");\n',
  'web/Header.jsx': 'export function Header(){return null;}\n',
  'src/set-cookie.js': 'export const set=res=>res.cookie("sid","x");\n',
};
test('each server credential-read form triggers the checklist; client, cache and setter code does not', async t => {
  const { state } = await repo(t, { ...AUTH_READS, ...CLIENT_READS });
  for (const path of Object.keys(AUTH_READS))
    assert.ok(promptFor(state, [path]).includes(AUTH()), 'expected auth checklist for ' + path);
  for (const path of Object.keys(CLIENT_READS))
    assert.ok(!promptFor(state, [path]).includes(AUTH()), 'unexpected auth checklist for ' + path);
});

test('a 64 KiB single-line colon-heavy file is scanned in linear time', async t => {
  const line = 'a:b,'.repeat(8192) + 'Annotated[x,'.repeat(2800) + '\n';
  const { state } = await repo(t, { 'web/min.js': line.slice(0, 65536) });
  promptFor(state, ['web/min.js']);
  const start = performance.now();
  assert.ok(!promptFor(state, ['web/min.js']).includes(AUTH()));
  const ms = performance.now() - start;
  // 150 ms, not 50: the unbounded pattern took 285-382 ms here, so the bound still tells them apart, with headroom for a loaded machine.
  assert.ok(ms < 150, 'scan took ' + ms.toFixed(1) + ' ms');
});

test('repository-level detection reaches a server credential file past the 48-file scan cap', async t => {
  const files = {};
  for (let i = 0; i < 60; i++)
    files['lib/m' + String(i).padStart(2, '0') + '.js'] = 'export const v' + i + '=' + i + ';\n';
  files['server/session.js'] = 'export const read=req=>req.headers.authorization;\n';
  const { state, manifest } = await repo(t, files);
  assert.ok(promptFor(state, manifest.files, 'architecture').includes(AUTH()));
});

test('prompt hashes of unaffected variants are unchanged and the auth variant is keyed separately', () => {
  const base = reviewPromptHashes(),
    sec = securityPromptHashes();
  assert.deepEqual({ ...base }, BASE_HASHES);
  assert.equal(sha(JSON.stringify(sec)), SECURITY_HASHES_DIGEST, 'all 24 existing security variants keep their hashes');
  for (const kind of ['source', 'architecture', 'comprehensive']) {
    assert.ok(!reviewPromptTemplate(kind).includes(AUTH()));
    assert.ok(!reviewPromptTemplate(kind, true).includes(AUTH()));
    assert.ok(reviewPromptTemplate(kind, true, { authReview: true }).includes(AUTH()));
  }
  assert.equal(promptVariantKey('source', { backend: true }), 'source+backend');
  assert.equal(promptVariantKey('source', { backend: true, auth: true }), 'source+backend+auth');
});

test('review jobs flag and re-key only scopes with credential code', async t => {
  const plain = await repo(t, {
    'src/health-server.js': 'import http from "node:http";\nhttp.createServer((q,s)=>s.end("ok")).listen(3000);\n',
  });
  const authed = await repo(t, { 'src/health-server.js': SESSION_SERVER });
  const [p] = buildReviewJobs(plain.manifest, 'skill-1').filter(j => j.kind === 'source');
  // Same recorded hashes and sizes, so only the prompt variant can change the key.
  authed.manifest.fileHashes = plain.manifest.fileHashes;
  authed.manifest.fileSizes = plain.manifest.fileSizes;
  const [a] = buildReviewJobs(authed.manifest, 'skill-1').filter(j => j.kind === 'source');
  assert.equal(p.authReview, undefined, 'unaffected jobs keep their exact shape');
  assert.equal(a.authReview, true);
  assert.equal(a.backendReview, true);
  assert.notEqual(a.scopeHash, p.scopeHash);
  // Pre-change keys never adopt a review that ran without the checklist (legacy hashes from chalko-prompts-security.test.mjs).
  const legacyHashes = {
    ...reviewPromptHashes(),
    source: '8a51700076dcab2f426ac58dec80569a7e007746d47b1b7e1650c77f9152fc83',
    architecture: 'f31f457c65bbca19beb6a8b4f741806e914d7c9892f57e87610892e88d0ca6ab',
    comprehensive: '7775bc57dc60acf9fc4b4505ecb33e13361903390c94b6c1604871b9e406136e',
  };
  const plainAuthSource = await repo(t, { 'src/session.js': 'export const read=req=>req.headers.authorization;\n' });
  const [ps] = buildReviewJobs(plainAuthSource.manifest, 'skill-1', {
    strategy: 'combined-small',
    promptHashes: legacyHashes,
  });
  assert.equal(ps.kind, 'comprehensive');
  assert.equal(ps.backendReview, false);
  assert.equal(ps.authReview, true);
  assert.equal(ps.legacyScopeHashes, undefined, 'no legacy key for an auth-checklist scope');
  for (const j of buildReviewJobs(plainAuthSource.manifest, 'skill-1', { promptHashes: legacyHashes }))
    assert.equal(j.legacyScopeHashes, undefined, j.id);
  // A sealed delta base from a review without the checklist cannot carry coverage into an auth-checklist job.
  const [inline] = buildReviewJobs(plainAuthSource.manifest, 'skill-1', {
    strategy: 'combined-inline',
    reviewContext: 'inline-small',
  });
  assert.equal(inline.authReview, true);
  assert.equal(
    buildReviewJobs(plainAuthSource.manifest, 'skill-1', {
      strategy: 'combined-inline',
      reviewContext: 'inline-small',
      promptHashes: legacyHashes,
    })[0].legacyDeltaContexts,
    undefined,
  );
  const base = {
    jobId: inline.id,
    deltaContext: inline.deltaContext,
    backendReview: inline.backendReview,
    revision: 'before',
    adapter: 'codex',
    modelsHash: sha('{}'),
    log: 'old',
    logHash: 'old',
    fileHashes: {},
    reviewedFiles: [],
  };
  const result = await prepareDelta(
    { manifest: plainAuthSource.manifest, options: { adapter: 'codex' }, reviewDeltaBase: base },
    inline,
    '',
    { files: [], omitted: [] },
    { isValidLog: async () => assert.fail('must not reach log adoption') },
  );
  assert.equal(result.reason, 'review-context-changed');
});
