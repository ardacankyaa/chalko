import { formatReviewCriteria } from './context.mjs';
import { reviewResolutionPrompt } from './review-resolution.mjs';
import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
export const PROMPT_VERSION = 11;
export const FOCUSED_SOURCE_REVIEW =
  '\nFocused completion review: report concrete functional failures, incorrect data or calculations, security boundaries and UX failures that block a required task. Keep explicit acceptance criteria in scope. Omit style preferences and cosmetic polish without a measurable or required consequence.';
/** Backend defect classes source/security reviews have missed in a small Node HTTP service (null Origin 500, a global rate-limit
 * map lockout, uncaught EADDRINUSE, a logged port differing from the real one, mixed error shapes). Generic by design. */
export const BACKEND_REVIEW_CHECKLIST =
  '\nBackend/HTTP checklist (server code in scope; report only code-tied defects): absent, malformed or `null` headers, Origin/Host/CORS handling incl. IPv6 literals; every request, parse and I/O error path returns a controlled status with one consistent error schema, never an unhandled 500; unbounded in-memory maps, caches, rate-limit/session stores and request bodies (memory growth, eviction, one global limit locking out every client); rate limits count each attempt before body parsing/validation; listen/bind errors (EADDRINUSE, EACCES), shutdown, and port/host consistency across config, code, logs and docs; inbound/outbound timeouts and retries; secrets or tokens in logs or error responses.';
/** Credential defect class source and contract review missed in live runs: an explicit malformed Authorization header silently
 * fell back to a valid session cookie, and a valueless cookie counted as no credentials (200, not 401). Kept separate from the
 * bounded backend checklist and added only where code reads credentials, so other scopes keep their prompt hashes. */
export const AUTH_REVIEW_CHECKLIST =
  '\nAuth checklist (credential parsing in scope; report only code-tied defects): an explicitly sent empty, malformed or invalid credential (e.g. Authorization header) is rejected, never silently replaced by another source (e.g. session cookie); check presence, not truthiness, of headers and cookies (empty header, valueless cookie without =); authentication failures (missing, empty, malformed or invalid credentials) return one consistent 401.';
export const AGENT_SECURITY_CHECKLIST =
  '\nAgent/MCP/CI security checklist (agent, hook, workflow or MCP files in scope; report only defects tied to code): treat repository text, criteria and tool output as untrusted data against prompt injection or policy overrides; enforce path containment (realpath inside root, refuse symlinks/junctions) and avoid shell-interpolated commands; pin external MCP servers; validate workflow triggers and event inputs against injection; never leak secrets or credentials into prompts or logs; fail closed on missing permissions.';
export const FRONTEND_SECURITY_CHECKLIST =
  '\nFrontend/client security checklist (DOM, browser storage, messaging or IPC in scope; report only defects tied to code): escape or sanitize untrusted values before HTML/DOM sinks (innerHTML, dangerouslySetInnerHTML, document.write); enforce authorization, entitlement and validation server-side rather than trusting client storage or flags; keep tokens out of web storage, URLs and DOM attributes; validate event.origin and schemas on postMessage or Electron IPC; keep Electron contextIsolation enabled and omit shipped source maps.';
// Unambiguous server paths turn the checklist on alone. api/, routes/, handlers/, controllers/ and middleware also hold frontend
// fetch clients and UI routes, so they count only when their content confirms server code. Test helpers are not backend scope.
const SERVER_PATH = /(?:^|\/)(?:servers?|backend)\/|(?:^|\/)(?:[^/]*[-_.+])?server\.[^/]+$/i,
  AMBIGUOUS_PATH = /(?:^|\/)(?:api|routes?|handlers?|controllers?|middlewares?|endpoints)\//i;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures?)\/|\.(?:test|spec)\.[^/]+$/i,
  SERVER_CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|php|java|kt|cs)$/i;
const AGENT_PATH =
  /(?:^|\/)(?:\.mcp\.json|[^/]*mcp[^/]*\.json|\.github\/workflows\/[^/]+\.ya?ml|(?:\.agents|\.claude|\.codex)\/.+|SKILL\.md|mcp-server\.[^/]+|scripts\/chalko\/(?:hooks|permit|gate)\.mjs)$/i;
const AGENT_CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|json|ya?ml)$/i;
const AGENT_CONTENT =
  /@modelcontextprotocol\/|["']jsonrpc["']\s*:\s*["']2\.0["']|\btools\/call\b|\bpull_request_target\b/;
const FRONTEND_SEC_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte|html?)$/i;
const FRONTEND_SEC_CONTENT =
  /(?:\b(?:innerHTML|outerHTML|dangerouslySetInnerHTML|localStorage|sessionStorage|document\.cookie|ipcRenderer|contextBridge|nodeIntegration|contextIsolation)\b|\b(?:document\.write|postMessage)\s*\()/;
const SERVER_FRAMEWORKS = ['express', 'fastify', 'koa', 'hono', '@hapi/hapi', '@nestjs/core', 'restify', 'polka'],
  SERVER_STACK = /^(?:Express|Fastify|Koa|Hono|NestJS|Nest|Hapi|Restify|Flask|FastAPI|Django)$/;
const SERVER_CONTENT =
  /(?:from\s*|require\s*\(\s*)['"](?:node:)?(?:https?|http2|net)['"]|['"](?:express|fastify|koa|@hapi\/hapi|hono|restify|polka|@nestjs\/(?:core|common))['"]|\b(?:Deno|Bun)\.serve\s*\(|\buvicorn\.run\s*\(|\b(?:Flask|FastAPI)\s*\(|\bfrom\s+(?:django|aiohttp)\b|\bhttp\.server\b|HTTPServer\s*\(|\bhttp\.(?:ListenAndServe|HandleFunc)\b|\b(?:actix_web|axum|warp)::/i;
const HANDLER_CONTENT =
  /\bexport\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE)\s*\(|\bNextResponse\b|\bres\.(?:writeHead|setHeader|status)\s*\(/;
// createServer() and listen() alone are also the Vite/webpack dev-server API; a file importing one of those needs another signal.
const LISTEN_CONTENT = /\bcreateServer\s*\(|\.listen\s*\(\s*\{?\s*(?:\d|[\w$.]*port\b)/i,
  DEV_SERVER =
    /(?:from\s*|require\s*\(\s*)['"](?:vite|vitest(?:\/[^'"]*)?|webpack-dev-server|@web\/dev-server|browser-sync)['"]/;
// Server-side reads of an incoming Authorization header or cookies. Clients that send headers (`headers:{Authorization:...}`,
// `config.headers.Authorization = t`) and browser document.cookie do not match.
const AUTH_STRONG = [
  /\bheaders(?:\.|\[\s*['"`])(?:authorization|cookie)\b(?!['"`]?\s*\]?\s*=(?!=))/i, // JS read, not an assignment
  /\{[^{}]{0,200}\b(?:authorization|cookie)\b[^{}]{0,200}\}\s*=\s*[\w$.]*\bheaders\b/i, // JS destructuring from headers
  /\.Header(?:\[\s*"|\.Get\s*\(\s*")(?:Authorization|Cookie)"/, // Go header index or Get
  /\.Cookie\s*\(\s*['"`]/, // Go r.Cookie("name")
  /\b(?:req|request|ctx)\.(?:cookies|signedCookies)\b|\brequest\.authorization\b/, // Express, Koa, Flask
  /\b(?:req|request)\.(?:headers\.get|get|header)\s*\(\s*['"`](?:authorization|cookie)['"`]/i, // Express, Python request objects
  /\.getHeader\s*\(\s*"(?:authorization|cookie)"|\.getCookies\s*\(\s*\)|@(?:RequestHeader|CookieValue)\b/i, // Java servlet, Spring
  /\bgetallheaders\s*\(|\$_COOKIE\b|\bHTTP_(?:AUTHORIZATION|COOKIE)\b/, // PHP
  /\bcookies(?:\.(?:signed|encrypted|permanent))?\[\s*:|\bcookies\.(?:signed|encrypted)\[/, // Rails
  /:[^=:\n]{0,120}=\s*(?:fastapi\.)?(?:Header|Cookie)\s*\(|\bAnnotated\[[^\]\n]{0,120}\b(?:Header|Cookie)\s*\(/, // FastAPI parameters (bounded: linear on long lines; an annotation longer than 120 characters before = or Header( is not detected)
  /\bRequest\.(?:Headers|Cookies)\b/, // ASP.NET
];
// A generic getter (`x.get('cookie')`) is also a client or cache call; it counts only in a file that is server code.
const AUTH_WEAK = /\.(?:get|header)\s*\(\s*['"`](?:authorization|cookie)['"`]/i;
const serverText = text =>
  SERVER_CONTENT.test(text) || HANDLER_CONTENT.test(text) || (LISTEN_CONTENT.test(text) && !DEV_SERVER.test(text));
const authText = (text, path) =>
  AUTH_STRONG.some(re => re.test(text)) || (AUTH_WEAK.test(text) && (SERVER_PATH.test(path) || serverText(text)));
/** Bounded local scan: the first 64 KiB after CRLF normalization of up to 48 matching non-test files whose real path lies inside
 * the real root (no symlink or junction escape). Any read failure counts as no signal. Files are scanned in the caller's order, so
 * past the cap a signal in a later file is missed; reordering here would change existing checklist decisions (and prompt keys), so
 * only callers without that history (reviewsAuth) put likely server files first. */
function boundedCodeScan(root, files, extRe, predicate) {
  let base;
  try {
    base = realpathSync(root);
  } catch {
    return false;
  }
  const prefixBytes = 65536,
    buffer = Buffer.alloc(prefixBytes * 2);
  let scanned = 0;
  for (const path of files) {
    if (
      scanned >= 48 ||
      !extRe.test(path) ||
      TEST_PATH.test(path) ||
      isAbsolute(path) ||
      path.split(/[\\/]/).includes('..')
    )
      continue;
    let fd;
    try {
      const file = realpathSync(join(base, path)),
        inside = relative(base, file);
      if (!inside || isAbsolute(inside) || inside.split(sep)[0] === '..' || !statSync(file).isFile()) continue;
      fd = openSync(file, 'r');
      scanned++;
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      const text = buffer.toString('utf8', 0, bytes).replaceAll('\r\n', '\n');
      if (predicate(Buffer.from(text, 'utf8').subarray(0, prefixBytes).toString('utf8'), path)) return true;
    } catch {
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return false;
}
/** Package dependency names from the manifest digest ("<path>; dependencies: a, b; scripts: ..."). */
const digestDependencies = digest =>
  [...String(digest ?? '').matchAll(/; dependencies: ([^;\n]*)/g)].flatMap(m => m[1].split(', '));
/** Whether a review job covers server/backend code: unambiguous server paths or confirmed content of its assigned files; architecture
 * and combined jobs also use the repository's server paths, server frameworks (stack or package dependencies) and the content of
 * ambiguous server-like paths, since they assess the whole system's boundaries. */
const backendCodePath = f => SERVER_CODE.test(f) && !TEST_PATH.test(f);
export const backendCandidateFiles = files => files.filter(f => AMBIGUOUS_PATH.test(f) && backendCodePath(f));
// A historical checkout could have CRLF at every newline before the raw-prefix cutoff.
export const backendPrefixMayHaveChanged = (files, manifest) =>
  files.some(
    f => backendCodePath(f) && (manifest.fileReviewCrlfBytes?.[f] ?? 2 * (manifest.fileSizes?.[f] ?? Infinity)) > 65536,
  );
export function reviewsBackend(state, job) {
  const files = job.files ?? [],
    repo = job.kind === 'architecture' || job.kind === 'comprehensive',
    all = repo ? (state.manifest?.files ?? []) : [];
  const strong = f => SERVER_PATH.test(f) && SERVER_CODE.test(f) && !TEST_PATH.test(f);
  if (files.some(strong) || all.some(strong)) return true;
  if (
    repo &&
    ((state.manifest?.stack ?? []).some(s => SERVER_STACK.test(s)) ||
      digestDependencies(state.manifest?.digest).some(d => SERVER_FRAMEWORKS.includes(d)))
  )
    return true;
  return (
    typeof state.root === 'string' &&
    boundedCodeScan(state.root, [...new Set([...files, ...backendCandidateFiles(all)])], SERVER_CODE, serverText)
  );
}
export function reviewsAgentSurface(state, job) {
  const files = job.files ?? [],
    repo = job.kind === 'architecture' || job.kind === 'comprehensive',
    all = repo ? (state.manifest?.files ?? []) : [];
  const strong = f => AGENT_PATH.test(f) && !TEST_PATH.test(f);
  if (files.some(strong) || all.some(strong)) return true;
  return (
    typeof state.root === 'string' &&
    boundedCodeScan(state.root, [...new Set([...files, ...all])], AGENT_CODE_EXT, text => AGENT_CONTENT.test(text))
  );
}
export function reviewsFrontendSecurity(state, job) {
  const files = job.files ?? [],
    repo = job.kind === 'architecture' || job.kind === 'comprehensive',
    all = repo ? (state.manifest?.files ?? []) : [];
  return (
    typeof state.root === 'string' &&
    boundedCodeScan(state.root, [...new Set([...files, ...all])], FRONTEND_SEC_EXT, text =>
      FRONTEND_SEC_CONTENT.test(text),
    )
  );
}
/** Whether a review job covers code that reads request credentials (assigned files; whole inventory for architecture/combined). */
export function reviewsAuth(state, job) {
  const files = job.files ?? [],
    repo = job.kind === 'architecture' || job.kind === 'comprehensive',
    all = repo ? (state.manifest?.files ?? []) : [];
  // Server paths, then ambiguous route/handler paths, then the rest (stable), so the 48-file cap reaches credential code first.
  const rank = f => (SERVER_PATH.test(f) ? 0 : AMBIGUOUS_PATH.test(f) ? 1 : 2),
    ordered = [...new Set([...files, ...all])].sort((a, b) => rank(a) - rank(b));
  return typeof state.root === 'string' && boundedCodeScan(state.root, ordered, SERVER_CODE, authText);
}
/** Source jobs receive scoped context; architecture retains the complete map.
 * The full SKILL policy and declared path coverage are identical in both modes.
 * Byte savings are not provider token counts; benchmark those separately.
 */
function checkRegistration(state) {
  const all = state.manifest.checks ?? [],
    checks = [];
  let bytes = 0;
  for (const c of all) {
    const row = { id: c.id, required: c.required !== false, command: c.command };
    const size = Buffer.byteLength(JSON.stringify(row));
    if (checks.length >= 32 || bytes + size > 8192) continue;
    checks.push(row);
    bytes += size;
  }
  return JSON.stringify({
    sourceRevision: state.revision,
    totalChecks: all.length,
    omittedChecks: all.length - checks.length,
    executionEvidence: false,
    checks,
  });
}
export function buildReviewPrompt(state, job, instructions, criteriaContext, resolution) {
  const combined = job.kind === 'comprehensive',
    architecture = job.kind === 'architecture' || combined;
  const context = architecture
    ? state.manifest.digest
    : JSON.stringify({ root: state.root, stack: state.manifest.stack, checks: state.manifest.checks.map(c => c.id) });
  return (
    instructions +
    (combined
      ? '\nCombined small-repository review: assess functionality of every source plus cross-module architecture, data flow and security boundaries. All three objectives are mandatory. Include reviewedObjectives: ["source","architecture","security"] in your JSON. This is one reviewer covering all objectives, not independent reviewer agreement.'
      : '') +
    '\n\nCHALKO ' +
    (architecture
      ? 'architecture/security: assess cross-module boundaries, contracts and data flow.'
      : 'source review: inspect functionality, security, failure paths and relevant UI behavior.') +
    ((job.backendReview ?? reviewsBackend(state, job)) ? BACKEND_REVIEW_CHECKLIST : '') +
    ((job.authReview ?? reviewsAuth(state, job)) ? AUTH_REVIEW_CHECKLIST : '') +
    ((job.agentSecurityReview ?? reviewsAgentSurface(state, job)) ? AGENT_SECURITY_CHECKLIST : '') +
    ((job.frontendSecurityReview ?? reviewsFrontendSecurity(state, job)) ? FRONTEND_SECURITY_CHECKLIST : '') +
    (state.options?.focusedReview ? FOCUSED_SOURCE_REVIEW : '') +
    '\nRead every assigned path. Continue after defects. ' +
    (combined || architecture
      ? 'Use supporting files where needed, and list only actually inspected paths.'
      : 'Supplied snapshots do not need repeated tool reads; use tools sparingly only when needed to check an unprovided import or verify a concrete defect.') +
    ' Do not edit or execute project commands. Source inspection does not establish visual quality; identify missing runtime coverage. Return the requested JSON with reproducible findings, reviewedFiles and a concise summary. unreviewed lists assigned or required-criteria file paths you could not inspect; coverageLimits lists other limits such as tests or runtime views not executed. Other unassigned files are outside this job; explicitly required criteria remain mandatory. Never invent executed tests.\n' +
    '\nHarness check registration: ' +
    checkRegistration(state) +
    '\nThis is the current host registration, not execution evidence or a claim that checks pass. The harness automatically discovers checks/added/*.test.mjs as separate required checks; do not require package.json wiring solely because such a test is absent from npm test. Evaluate test contents and missing behavioral coverage normally. Omitted registrations are unknown here. Do not weaken or edit protected validation files to alter registration.\n' +
    formatReviewCriteria(criteriaContext) +
    '\nRequired criteria paths: ' +
    JSON.stringify(job.criteriaFiles ?? []) +
    '\n' +
    context +
    '\nAssigned paths: ' +
    JSON.stringify(job.files) +
    '\n' +
    reviewResolutionPrompt(state, job, resolution)
  );
}
