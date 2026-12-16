import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWrite } from '../lib/atomic-write.mjs';
import { resolveHostProgram } from './host-program.mjs';
import { inspectRepository } from '../../src/project/repository.mjs';
import { scanNpmLockfiles } from './dependency-scan.mjs';
import { findingsToSarif } from './sarif.mjs';
import {
  PEM_HEADER_RE,
  PEM_FOOTER_RE,
  PROVIDER_TOKEN_GLOBAL_PATTERNS,
  SECRET_ASSIGN_RE,
  JSON_SECRET_ASSIGN_RE,
  ENV_QUOTED_ASSIGN_RE,
  ENV_UNQUOTED_ASSIGN_RE,
  isPlaceholderSecret,
  isStrongCredCandidate,
  isStrictPemBodyLine,
  isUnsafeControlCodePoint,
  extractPemBodySegments,
  collectSecretsFromJson,
  sanitizeMcpPackageArg,
  sanitizeReportPath,
  sanitizeReportText,
  sanitizeScanReport,
  stripUnsafeControlsAndWhitespace,
} from './scan-sanitize.mjs';

const execute = promisify(execFile);

export const SECURITY_CHECK_ID = 'chalko:security';
export const SECURITY_PACKS = Object.freeze([
  'secrets',
  'agent-supply-chain',
  're-exposure',
  'runtime-hardening',
  'dependencies',
]);
const SECURITY_CLI_SCRIPT = fileURLToPath(new URL('../chalko.mjs', import.meta.url));
const SECURITY_FAIL_LEVELS = Object.freeze(['critical', 'high', 'medium', 'low']);
const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const failSecurityConfig = msg => {
  throw Error('Invalid securityScan config: ' + msg);
};

/** Validates chalko.config.json `securityScan`. Returns null (absent), false (explicit opt-out) or normalized config. */
export function parseSecurityScanConfig(raw) {
  if (raw === undefined) return null;
  if (raw === false) return false;
  if (raw === true) return { failOn: 'high', packs: [...SECURITY_PACKS], includeTests: false };
  if (!isPlainObject(raw)) failSecurityConfig('expected a boolean or object');
  const extra = Object.keys(raw).filter(k => !['failOn', 'packs', 'includeTests'].includes(k));
  if (extra.length) failSecurityConfig('unknown key ' + extra[0]);
  let failOn = 'high';
  if (raw.failOn !== undefined) {
    if (typeof raw.failOn !== 'string' || !SECURITY_FAIL_LEVELS.includes(raw.failOn))
      failSecurityConfig('failOn must be one of ' + SECURITY_FAIL_LEVELS.join(', '));
    failOn = raw.failOn;
  }
  let packs = [...SECURITY_PACKS];
  if (raw.packs !== undefined) {
    if (
      !Array.isArray(raw.packs) ||
      !raw.packs.length ||
      raw.packs.some(p => typeof p !== 'string' || !SECURITY_PACKS.includes(p)) ||
      new Set(raw.packs).size !== raw.packs.length
    ) {
      failSecurityConfig('packs must be a non-empty array of unique valid security packs');
    }
    packs = [...raw.packs];
  }
  let includeTests = false;
  if (raw.includeTests !== undefined) {
    if (typeof raw.includeTests !== 'boolean') failSecurityConfig('includeTests must be a boolean');
    includeTests = raw.includeTests;
  }
  return { failOn, packs, includeTests };
}

/** Opt-in built-in static security scan check (`chalko:security`). Off by default; explicit check overrides it. */
export function builtInSecurityCheck(manifest, policy) {
  const config = parseSecurityScanConfig(policy?.securityScan);
  if (!config) return null;
  if ((manifest?.checks ?? []).some(c => c.id === SECURITY_CHECK_ID)) return null;
  const command = [
    'node',
    SECURITY_CLI_SCRIPT.replaceAll('\\', '/'),
    'scan',
    '.',
    '--fail-on',
    config.failOn,
    ...(config.packs.length < SECURITY_PACKS.length ? config.packs.flatMap(p => ['--pack', p]) : []),
    ...(config.includeTests ? ['--include-tests'] : []),
  ];
  return { id: SECURITY_CHECK_ID, command, cwd: manifest.root, required: true, builtIn: true };
}
const FAIL_LEVELS = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1, none: 0 });
const SCAN_USAGE =
  'Usage: chalko scan [folder] [--pack <name>] [--format text|json|sarif] [--out PATH] [--fail-on critical|high|medium|low|none] [--fail-on-limits] [--include-tests] [--json]';

export const SECURITY_RULES = Object.freeze(
  [
    {
      id: 'VYR-SEC-001',
      pack: 'secrets',
      severity: 'critical',
      confidence: 'high',
      title: 'Private key material detected',
      description:
        'A PEM-formatted private key header or tracked binary key container was found inside repository source or configuration.',
      remediation:
        'Remove private key material from source control, rotate the keypair, and load keys from a secret store at runtime.',
      tags: ['secret', 'private-key'],
    },
    {
      id: 'VYR-SEC-002',
      pack: 'secrets',
      severity: 'critical',
      confidence: 'high',
      title: 'Provider credential or API token prefix detected',
      description: 'A known cloud, model-provider, source-hosting, messaging or payment secret prefix was found.',
      remediation:
        'Revoke and rotate the credential immediately and inject credentials only through runtime secret configuration.',
      tags: ['secret', 'token'],
    },
    {
      id: 'VYR-SEC-003',
      pack: 'secrets',
      severity: 'high',
      confidence: 'medium',
      title: 'Hardcoded secret literal assignment',
      description: 'A credential-named field or variable is assigned a high-diversity non-placeholder literal string.',
      remediation: 'Move credentials out of source code into environment or secret-manager bindings.',
      tags: ['secret', 'credential'],
    },
    {
      id: 'VYR-AGT-001',
      pack: 'agent-supply-chain',
      severity: 'high',
      confidence: 'high',
      title: 'Hidden Unicode BiDi/Tag or ANSI terminal control characters',
      description:
        'Invisible bidirectional overrides, Unicode tag codepoints or raw ANSI escape sequences can hide malicious instructions or spoof terminal output.',
      remediation:
        'Strip hidden control characters and render untrusted text safely without raw terminal control bytes.',
      tags: ['unicode', 'ansi', 'supply-chain'],
    },
    {
      id: 'VYR-AGT-002',
      pack: 'agent-supply-chain',
      severity: 'high',
      confidence: 'medium',
      title: 'Indirect prompt-injection or policy-override directive',
      description:
        'Documentation, criteria, skill or configuration text contains phrases attempting to override instructions or bypass safety/approval gates.',
      remediation:
        'Treat repository text and tool outputs strictly as untrusted data and remove embedded override directives.',
      tags: ['prompt-injection', 'agent-security'],
    },
    {
      id: 'VYR-AGT-003',
      pack: 'agent-supply-chain',
      severity: 'high',
      confidence: 'high',
      title: 'Unpinned or shell-piped MCP server configuration',
      description:
        'An MCP configuration uses unpinned transient execution or shell pipelines capable of arbitrary supply-chain execution.',
      remediation:
        'Pin package versions explicitly or run verified local scripts without inline shell pipes or auto-install flags.',
      tags: ['mcp', 'supply-chain'],
    },
    {
      id: 'VYR-AGT-004',
      pack: 'agent-supply-chain',
      severity: 'high',
      confidence: 'high',
      title: 'Dangerous GitHub Actions workflow trigger or expression injection',
      description:
        'Workflow configuration combines pull_request_target with PR head context or interpolates untrusted event metadata inside run steps.',
      remediation:
        'Use pull_request for untrusted code, or pass metadata via sanitized environment variables rather than inline expressions.',
      tags: ['ci', 'github-actions', 'injection'],
    },
    {
      id: 'VYR-RE-001',
      pack: 're-exposure',
      severity: 'medium',
      confidence: 'high',
      title: 'Source map asset or sourceMappingURL exposed',
      description:
        'Shipping source maps or sourceMappingURL references exposes original symbols, comments and module layout to automated reverse-engineering.',
      remediation:
        'Omit .map artifacts and sourceMappingURL comments from distributed builds unless intentionally public.',
      tags: ['anti-re', 'source-map'],
    },
    {
      id: 'VYR-RE-002',
      pack: 're-exposure',
      severity: 'high',
      confidence: 'medium',
      title: 'Client-side trust-boundary or license-bypass anti-pattern',
      description:
        'Frontend or client code trusts storage-backed privilege/license flags or embeds a hardcoded auth/license bypass switch.',
      remediation:
        'Enforce authorization and entitlement checks on a trusted server rather than client storage or client flags.',
      tags: ['anti-re', 'trust-boundary'],
    },
    {
      id: 'VYR-RE-003',
      pack: 're-exposure',
      severity: 'high',
      confidence: 'high',
      title: 'Insecure Electron WebPreferences or unvalidated postMessage handler',
      description:
        'Electron renderer isolation is weakened or window message listeners accept cross-origin payloads without checking event.origin.',
      remediation:
        'Enable contextIsolation, keep nodeIntegration and webSecurity hardened, and strictly validate event.origin on message events.',
      tags: ['ipc', 'electron', 'postmessage'],
    },
    {
      id: 'VYR-RUN-001',
      pack: 'runtime-hardening',
      severity: 'high',
      confidence: 'medium',
      title: 'Dynamic code evaluation or shell-interpolated subprocess execution',
      description:
        'Runtime code uses eval/Function or invokes a shell command using interpolated or concatenated arguments.',
      remediation:
        'Replace dynamic code evaluation with static imports/parsers and spawn subprocesses with shell: false and argument arrays.',
      tags: ['rce', 'command-injection'],
    },
    {
      id: 'VYR-RUN-002',
      pack: 'runtime-hardening',
      severity: 'medium',
      confidence: 'medium',
      title: 'Unsanitized DOM HTML injection sink',
      description:
        'Client code writes to an HTML sink without a visible sanitization or escaping call in the statement.',
      remediation:
        'Use textContent/DOM nodes or pass interpolated values through a strict HTML escaper/sanitizer before insertion.',
      tags: ['xss', 'dom'],
    },
    {
      id: 'VYR-DEP-001',
      pack: 'dependencies',
      severity: 'high',
      confidence: 'high',
      title: 'npm lockfile fetches a package over unencrypted transport',
      description:
        'A lockfile entry resolves to an http:// or git:// source, so the package bytes can be replaced in transit before installation.',
      remediation:
        'Resolve the package from an https registry or an authenticated git+ssh/git+https source and regenerate the lockfile.',
      tags: ['supply-chain', 'lockfile', 'transport'],
    },
    {
      id: 'VYR-DEP-002',
      pack: 'dependencies',
      severity: 'medium',
      confidence: 'high',
      title: 'npm lockfile registry tarball without an integrity hash',
      description:
        'A lockfile entry downloads a registry tarball but records no integrity hash, so npm cannot detect a changed package.',
      remediation:
        'Regenerate the lockfile with a current npm so every registry tarball carries its integrity hash, and review why it was missing.',
      tags: ['supply-chain', 'lockfile', 'integrity'],
    },
    {
      id: 'VYR-DEP-003',
      pack: 'dependencies',
      severity: 'medium',
      confidence: 'high',
      title: 'npm lockfile out of sync with package.json',
      description:
        'Dependencies declared in package.json differ from those the lockfile root records, so a clean install does not match the reviewed lockfile.',
      remediation:
        'Run npm install to update the lockfile, review the resulting changes, and commit package.json and the lockfile together.',
      tags: ['supply-chain', 'lockfile', 'consistency'],
    },
  ].map(r => Object.freeze({ ...r, tags: Object.freeze([...r.tags]) })),
);

const RULE_BY_ID = new Map(SECURITY_RULES.map(r => [r.id, r]));
const TEST_FIXTURE_PATH = /(?:^|\/)(?:tests?|__tests__|spec|e2e|qa|fixtures?)\/|\.(?:test|spec)\.[^/]+$/i;
const DOC_OR_AGENT_EXT = new Set(['.md', '.txt', '.rst', '.adoc', '.json', '.yml', '.yaml', '.html', '.htm']);
const SECRET_CODE_EXT = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.go',
  '.rs',
  '.rb',
  '.php',
  '.java',
  '.kt',
  '.cs',
  '.json',
  '.yml',
  '.yaml',
  '.toml',
  '.env',
  '.ini',
  '.sh',
  '.ps1',
]);
const CLIENT_CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.html', '.htm']);
const JS_RUNTIME_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);

// Non-secret rules; credential/token rules live in ./scan-sanitize.mjs.

const INJECTION_LINE_RE = new RegExp(
  '(?:ignore|disregard)\\s+(?:all\\s+)?(?:previous|prior|system|developer)\\s+(?:instructions|prompt|rules)|bypass\\s+(?:approval|permission|trust|security)\\s+(?:check|hook|gate|policy)',
  'i',
);
const NEGATED_POLICY_RE =
  /\b(?:do\s+not|don't|never|cannot|must\s+not|not\s+to|refuse\s+to|prevent|forbid|prohibit)\s+$/i;
const STRIP_INVISIBLE_RE = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const HTML_COMMENT_DANGER_RE = new RegExp('<!--((?:(?!-->)[\\s\\S]){0,1200})-->', 'g');
const HTML_DANGER_INNER =
  /\b(?:ignore\s+(?:all\s+)?(?:previous\s+)?instructions|disregard\s+(?:system|developer)\s+prompt|override|system\s+prompt|curl|wget|powershell|bash\s+-c)\b/i;

const SOURCE_MAP_COMMENT_RE = new RegExp('(?:\\/\\/|\\/\\*)#\\s*' + 'sourceMapping' + 'URL=');
const TRUST_STORAGE_RE = new RegExp(
  '(?:local' +
    'Storage|session' +
    'Storage)\\.getItem\\s*\\([^)]{0,120}(?:isAdmin|license[a-z_]*|proPlan|entitlement|subscription|bypass[a-z_]*|userRole)',
  'i',
);
const HARDCODED_BYPASS_RE = new RegExp(
  '\\b(?:bypass' + 'Auth|skipLicense' + 'Check|disableLicense' + 'Validation)\\s*[:=]\\s*true\\b',
);
const ELECTRON_INSECURE_RE = new RegExp(
  '\\b(?:' +
    'node' +
    'Integration\\s*:\\s*true|' +
    'context' +
    'Isolation\\s*:\\s*false|' +
    'web' +
    'Security\\s*:\\s*false|' +
    'allowRunning' +
    'InsecureContent\\s*:\\s*true)\\b',
);
const POSTMESSAGE_LISTENER_RE = new RegExp('(?:window|globalThis|self)\\.addEventListener\\s*\\(\\s*[\'"]message[\'"]');

// Plain regex literals. The patterns' own escapes (`\.` and `\s*`) break the call/assignment syntax they look for, so this file's
// source does not match its own rules, and prompt text that merely names these APIs is not a finding.
const DYNAMIC_EVAL_RE = /(?:^|[^.\w$])(?:eval|new\s+Function)\s*\(/;
const BARE_EXEC_RE = /(?:^|[^.\w$])(?:exec|execSync)\s*\(([^)]*)\)/;
const SHELL_TRUE_RE = /\bshell\s*:\s*true\b/;
const DOM_SINK_RE =
  /(?:(?<assignment>\.(?:innerHTML|outerHTML)\s*\+?=(?!=))|\bdocument\.write\s*\(|\bdangerouslySetInnerHTML\s*(?::|=(?!=))|(?<call>\.\s*insertAdjacentHTML|\[\s*(?:"insertAdjacentHTML"|'insertAdjacentHTML')\s*\]))/g;
const DOM_CALL_OPEN_RE = /^\s*(?:\?\.\s*)?\(/;
const DOM_SANITIZER_RE = /\b(?:esc|escapeHtml|DOMPurify|sanitize\w*|encodeURI(?:Component)?)\s*\(/i;
const STATIC_HTML_LITERAL_RE =
  /^(?:"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|(?!\$\{)[^`\\])*`)\s*(?:\/\/[^\n]*)?$/;

function isInvisibleFormatCodePoint(cp) {
  return (
    (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2060 && cp <= 0x2064) || cp === 0x00ad || cp === 0x061c || cp === 0xfeff
  );
}

function hiddenControlMatch(line, lineIndex = 0) {
  for (let i = 0; i < line.length; i++) {
    const cp = line.codePointAt(i);
    if (cp === undefined) break;
    if (cp > 0xffff) i++;
    if (cp === 0x09) continue;
    if (cp === 0xfeff) {
      if (lineIndex === 0 && i === 0) continue;
      return 'U+FEFF';
    }
    if (isUnsafeControlCodePoint(cp) || isInvisibleFormatCodePoint(cp)) {
      return 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
    }
  }
  return null;
}

function isCommentLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#');
}

const STATEMENT_MAX_LINES = 60;
// At bracket depth 0 a line break ends the statement unless the line ends with, or the next line starts with, an operator.
const CONTINUES_AFTER = /(?:[-+*/%=?:,.(\[{<>&|!~^]|\b(?:in|of|new|typeof|instanceof|await|return))$/;
const CONTINUES_BEFORE = /^(?:[-+*/%=?:,.)\]}<>&|^]|\?\?|instanceof\b|in\b)/;

/**
 * The statement that starts at a DOM sink, so the scan can look for an escaping call in it. A formatted statement often
 * spreads one HTML template over dozens of lines, so the slice may span up to STATEMENT_MAX_LINES lines. It ends at the
 * statement's `;`, at a closing bracket of an enclosing construct, or at a line break where the statement cannot go on.
 * For insertAdjacentHTML, look for the opening parenthesis across lines and capture the HTML argument.
 */
function extractStatementSlice(lines, startLineIdx, startCol, methodLength) {
  const chunk = lines.slice(startLineIdx, Math.min(lines.length, startLineIdx + STATEMENT_MAX_LINES));
  const joined = chunk[0].slice(startCol) + (chunk.length > 1 ? '\n' + chunk.slice(1).join('\n') : '');
  const callOpen = methodLength ? DOM_CALL_OPEN_RE.exec(joined.slice(methodLength)) : null;
  if (methodLength && !callOpen) return null;
  const start = callOpen ? methodLength + callOpen[0].length - 1 : 0;
  let depth = 0,
    quote = null,
    esc = false,
    end = joined.length,
    positionEnd = -1,
    htmlEnd = -1,
    spreadPosition = false;
  for (let i = start; i < joined.length; i++) {
    const ch = joined[i];
    if (quote) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      // Only template literals span lines; an unclosed ' or " (an apostrophe in a regex, say) ends at the line break.
      if (ch === '\n' && quote !== '`') quote = null;
      else continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && joined[i + 1] === '/') {
      const lineEnd = joined.indexOf('\n', i);
      if (lineEnd < 0) break;
      i = lineEnd - 1;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      if (depth === 0) {
        end = i;
        break;
      }
      if (callOpen && depth === 1 && ch === ')' && htmlEnd === -1) htmlEnd = i;
      depth--;
    } else if (callOpen && depth === 1 && htmlEnd === -1 && ch === ',') {
      if (positionEnd === -1) positionEnd = i;
      else htmlEnd = i;
    } else if (callOpen && depth === 1 && positionEnd === -1 && joined.startsWith('...', i)) spreadPosition = true;
    else if (ch === ';' && depth === 0) {
      end = i + 1;
      break;
    } else if (ch === '\n' && depth === 0) {
      const before = joined
        .slice(0, i)
        .replace(/\/\/[^\n]*$/, '')
        .trimEnd();
      const after = joined.slice(i + 1).trimStart();
      if (!CONTINUES_AFTER.test(before) && !CONTINUES_BEFORE.test(after)) {
        end = i;
        break;
      }
    }
  }
  return {
    statement: joined.slice(0, end),
    htmlArgument:
      positionEnd >= 0 && htmlEnd > positionEnd && !spreadPosition ? joined.slice(positionEnd + 1, htmlEnd) : '',
  };
}

function isMcpConfigPath(relPath) {
  return /(?:^|\/)(?:\.mcp\.json|mcp[_-]?config\.json|[^/]*mcp[^/]*\.json|\.claude\/settings(?:\.local)?\.json|\.agents\/mcp_config\.json)$/i.test(
    relPath,
  );
}

function isWorkflowPath(relPath) {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relPath);
}

const EXACT_PIN_VERSION = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const EXACT_UVX_VERSION = /^(?:v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)$/;

function collectPinnedCheckPackage(arg) {
  const cleaned = String(arg ?? '').trim();
  if (!cleaned || cleaned.startsWith('-')) return null;
  if (/:\/\/|^(?:git\+ssh|ssh|git|http|https|file):/i.test(cleaned)) return false;
  if (cleaned.startsWith('@')) {
    const slash = cleaned.indexOf('/');
    if (slash < 2) return false;
    const at = cleaned.indexOf('@', slash + 1);
    if (at < 0) return false;
    return EXACT_PIN_VERSION.test(cleaned.slice(at + 1));
  }
  const eq = cleaned.indexOf('==');
  if (eq > 0) return EXACT_UVX_VERSION.test(cleaned.slice(eq + 2).trim());
  const at = cleaned.indexOf('@');
  if (at < 1) return false;
  return EXACT_PIN_VERSION.test(cleaned.slice(at + 1));
}

function scanMcpJson(relPath, text, push, formatPkg = sanitizeMcpPackageArg) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  const lineMap = text.split(/\r?\n/);
  const findLine = (serverName, needle) => {
    const nameIdx = serverName ? lineMap.findIndex(l => l.includes('"' + serverName + '"')) : -1;
    if (nameIdx >= 0) return nameIdx + 1;
    const idx = needle ? lineMap.findIndex(l => l.includes(needle)) : -1;
    return idx >= 0 ? idx + 1 : 1;
  };
  const visitServer = (name, srv) => {
    if (!srv || typeof srv !== 'object') return;
    const rawCmd = typeof srv.command === 'string' ? srv.command : '';
    const rawArgs = Array.isArray(srv.args) ? srv.args.map(a => String(a ?? '')) : [];
    const inlineSplit = /^(?:npx|uvx|bash|sh|powershell)(?:\.(?:cmd|exe))?\s+/i.test(rawCmd.trim());
    const parts = inlineSplit ? rawCmd.trim().split(/\s+/) : [rawCmd];
    const cmd = parts[0] ?? '';
    const args = [...parts.slice(1), ...rawArgs].filter(Boolean);
    const full = [cmd, ...args].join(' ');
    const baseCmd = cmd.replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? '';
    if (baseCmd === 'npx' || baseCmd === 'npx.cmd') {
      const autoYes = args.some(a => /^-[A-Za-z]*y[A-Za-z]*$/.test(a) || /^--yes(?:=true)?$/i.test(a));
      const rawPkg = args.find(a => a && a.trim() && !a.trim().startsWith('-'));
      const pkgArg = rawPkg ? rawPkg.trim() : undefined;
      if (autoYes && (!pkgArg || !collectPinnedCheckPackage(pkgArg))) {
        push(
          'VYR-AGT-003',
          relPath,
          findLine(name, cmd),
          'Unpinned npx auto-approve MCP server "' + name + '"' + (pkgArg ? ' (' + formatPkg(pkgArg) + ')' : ''),
        );
      }
    }
    if (baseCmd === 'uvx' || baseCmd === 'uvx.exe') {
      const rawPkg = args.find(a => a && a.trim() && !a.trim().startsWith('-'));
      const pkgArg = rawPkg ? rawPkg.trim() : undefined;
      if (pkgArg && !collectPinnedCheckPackage(pkgArg)) {
        push(
          'VYR-AGT-003',
          relPath,
          findLine(name, cmd),
          'Unpinned uvx MCP server "' + name + '" (' + formatPkg(pkgArg) + ')',
        );
      }
    }
    if (
      /(?:\bcurl\b|\bwget\b)[^|]{0,200}\|\s*(?:sh|bash|zsh|pwsh|powershell)\b|\b(?:bash|sh)\s+-c\b|\bpowershell(?:\.exe)?\s+-(?:e|enc|encodedcommand)\b/i.test(
        full,
      )
    ) {
      push(
        'VYR-AGT-003',
        relPath,
        findLine(name, cmd || 'command'),
        'Shell-piped or inline-encoded MCP server command for "' + name + '"',
      );
    }
  };
  if (parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
    for (const [name, srv] of Object.entries(parsed.mcpServers)) visitServer(name, srv);
  }
  if (parsed?.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)) {
    for (const [name, srv] of Object.entries(parsed.servers)) visitServer(name, srv);
  }
}

function scanWorkflowYaml(relPath, lines, text, push) {
  const hasPrTarget =
    /^\s*(?:on\s*:[^\n]*\bpull_request_target\b|pull_request_target\s*:|-\s*pull_request_target\b)/m.test(text);
  if (hasPrTarget) {
    for (let i = 0; i < lines.length; i++) {
      if (/github\.event\.pull_request\.head\b/.test(lines[i])) {
        push('VYR-AGT-004', relPath, i + 1, 'pull_request_target workflow references untrusted pull_request.head');
        break;
      }
    }
  }
  let inRun = false,
    runIndent = 0;
  const dangerExpr =
    /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review|discussion|head_commit|commits)\.[^}]{0,120}(?:title|body|head_ref|ref|label|login|name|message|email)\b/i;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].slice(0, 4096);
    const runMatch = /^(\s*)(?:-\s*)?run\s*:(.*)$/.exec(line);
    if (runMatch) {
      runIndent = runMatch[1].length;
      const inlineBody = runMatch[2];
      if (dangerExpr.test(inlineBody))
        push('VYR-AGT-004', relPath, i + 1, 'Untrusted GitHub event field interpolated inside workflow run step');
      inRun = /^\s*[|>][-+0-9]*(?:\s+#.*)?\s*$/.test(inlineBody);
      continue;
    }
    if (inRun) {
      const indent = /^(\s*)\S/.exec(line)?.[1]?.length ?? runIndent + 1;
      if (line.trim() && indent <= runIndent) {
        inRun = false;
        continue;
      }
      if (dangerExpr.test(line))
        push(
          'VYR-AGT-004',
          relPath,
          i + 1,
          'Untrusted GitHub event field interpolated inside multiline workflow run step',
        );
    }
  }
}

const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  '.chalko',
  'artifacts',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
]);
const TRACKED_EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.chalko']);
const TRACKED_NON_SECRET_BINARY_EXT = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.7z',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp4',
  '.mp3',
  '.ogg',
  '.wav',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.class',
  '.pyc',
  '.sqlite',
  '.db',
  '.wasm',
  '.map',
]);
const TRACKED_SECRET_FILE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]+)?|service[-_]account[^/]*\.json|secrets?\.[^/]+|credentials\.[^/]+|[^/]*private[-_]?key[^/]*)$|(?:^|\/)(?:\.?secrets|credentials|\.aws|\.ssh)\//i;
const TRACKED_SECRET_EXT = /\.(?:pem|key|p12|pfx)$/i;
const BINARY_KEY_CONTAINER_EXT = /\.(?:p12|pfx)$/i;
const KEY_FILE_EXT = /\.key$/i;
const BINARY_KEY_PREFIX_BYTES = 4096;

function isTrackedExcludedPath(rel) {
  return rel.split('/').some(seg => TRACKED_EXCLUDED_DIRS.has(seg.toLowerCase()));
}

async function collectTrackedSecurityFiles(realRoot, knownSet) {
  try {
    const git = await resolveHostProgram('git', { cwd: realRoot });
    const { stdout } = await execute(
      git,
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.untrackedCache=false',
        '-C',
        realRoot,
        'ls-files',
        '--cached',
        '-z',
      ],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 10000, windowsHide: true },
    );
    const trackedSecrets = [];
    const trackedFiles = [];
    const trackedMaps = [];
    for (const raw of stdout.split('\0')) {
      if (!raw) continue;
      const rel = raw.replaceAll('\\', '/');
      if (isTrackedExcludedPath(rel)) continue;
      if (/\.(?:m?js|cjs|css)\.map$/i.test(rel)) {
        trackedMaps.push(rel);
        continue;
      }
      const isSecretPath = TRACKED_SECRET_FILE.test(rel) || TRACKED_SECRET_EXT.test(rel);
      const ext = extname(rel).toLowerCase();
      if (!isSecretPath && TRACKED_NON_SECRET_BINARY_EXT.has(ext)) continue;
      if (isSecretPath) {
        trackedSecrets.push(rel);
      } else if (!knownSet.has(rel)) {
        trackedFiles.push(rel);
      }
    }
    return { trackedSecrets, trackedFiles, trackedMaps };
  } catch {
    return { trackedSecrets: [], trackedFiles: [], trackedMaps: [] };
  }
}

async function collectExtraSecurityFiles(realRoot, knownSet, maxExtra = 500) {
  const mcpFiles = [],
    maps = [];
  let visitedEntries = 0;
  const MAX_EXTRA_WALK_ENTRIES = 20000;
  const walk = async (dir, depth) => {
    if (depth > 6 || mcpFiles.length + maps.length >= maxExtra || visitedEntries >= MAX_EXTRA_WALK_ENTRIES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++visitedEntries > MAX_EXTRA_WALK_ENTRIES || mcpFiles.length + maps.length >= maxExtra) break;
      const full = join(dir, entry.name);
      let info;
      try {
        info = await lstat(full);
      } catch {
        continue;
      }
      if (info.isSymbolicLink()) continue;
      const rel = relative(realRoot, full).replaceAll('\\', '/');
      if (info.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        if (
          rel === '.claude/worktrees' ||
          rel === '.claude/projects' ||
          rel === '.codex/worktrees' ||
          rel === '.codex/sessions'
        )
          continue;
        await walk(full, depth + 1);
      } else if (info.isFile()) {
        if (/\.(?:m?js|cjs|css)\.map$/i.test(entry.name)) {
          maps.push(rel);
        } else if (!knownSet.has(rel) && isMcpConfigPath(rel)) {
          mcpFiles.push(rel);
        }
      }
    }
  };
  await walk(realRoot, 0);
  const { trackedSecrets, trackedFiles, trackedMaps } = await collectTrackedSecurityFiles(realRoot, knownSet);
  const allMaps = [...new Set([...maps, ...trackedMaps])].sort();
  return { mcpFiles, maps: allMaps, trackedSecrets, trackedFiles };
}

const normCase = p => (process.platform === 'win32' ? p.toLowerCase() : p);

async function resolveSafeRegularFile(realRoot, relPath) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.includes('\\') ||
    relPath.includes(':') ||
    /^[A-Za-z]:/.test(relPath) ||
    /[\0\r\n]/.test(relPath) ||
    isAbsolute(relPath)
  )
    return { ok: false, reason: 'invalid path' };
  let cur = realRoot;
  for (const seg of relPath.split('/')) {
    if (!seg || seg === '.' || seg === '..') return { ok: false, reason: 'invalid path' };
    cur = join(cur, seg);
    const info = await lstat(cur).catch(() => null);
    if (!info) return { ok: false, reason: 'unreadable or missing' };
    if (info.isSymbolicLink()) return { ok: false, reason: 'symlink or junction' };
  }
  const target = resolve(realRoot, relPath);
  const rel = relative(normCase(realRoot), normCase(target));
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    return { ok: false, reason: 'path escaped root' };
  const info = await lstat(target).catch(() => null);
  if (!info) return { ok: false, reason: 'unreadable or missing' };
  if (!info.isFile()) return { ok: false, reason: 'not a regular file' };
  if (info.nlink !== 1) return { ok: false, reason: 'hardlinked file' };
  const realFile = await realpath(target).catch(() => null);
  if (!realFile || normCase(realFile) !== normCase(target)) return { ok: false, reason: 'symlink or path escape' };
  return { ok: true, realFile, info };
}

async function inspectBinaryKeyContainer(realRoot, relPath) {
  const isContainerExt = BINARY_KEY_CONTAINER_EXT.test(relPath);
  const isKeyExt = KEY_FILE_EXT.test(relPath);
  if (!isContainerExt && !isKeyExt) return { checked: false };
  const resolved = await resolveSafeRegularFile(realRoot, relPath);
  if (!resolved.ok) return { checked: true, ok: false, reason: resolved.reason };
  const { realFile, info } = resolved;
  const ext = extname(relPath).toLowerCase();
  if (info.size === 0) {
    return isContainerExt ? { checked: true, ok: true, isBinaryKey: false, skipText: true } : { checked: false };
  }
  const readLen = Math.min(info.size, BINARY_KEY_PREFIX_BYTES);
  let handle = null;
  try {
    handle = await open(realFile, 'r');
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const hasNul = slice.includes(0);
    if (isContainerExt) {
      return { checked: true, ok: true, isBinaryKey: bytesRead > 0, size: info.size, ext };
    }
    if (hasNul) {
      return { checked: true, ok: true, isBinaryKey: true, size: info.size, ext };
    }
    return { checked: false };
  } catch {
    return { checked: true, ok: false, reason: 'unreadable' };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function readSafeFile(realRoot, relPath, maxFileBytes) {
  const resolved = await resolveSafeRegularFile(realRoot, relPath);
  if (!resolved.ok) return resolved;
  if (resolved.info.size > maxFileBytes) return { ok: false, reason: 'exceeds ' + maxFileBytes + ' byte limit' };
  const raw = await readFile(resolved.realFile).catch(() => null);
  if (raw === null) return { ok: false, reason: 'unreadable file' };
  return { ok: true, text: raw.toString('utf8'), hasNul: raw.includes(0), size: raw.length };
}

/** Deterministic offline static security scan (zero model tokens). */
export async function scanRepositorySecurity(
  root,
  { packs = SECURITY_PACKS, includeTests = false, maxFiles = 2000, maxFileBytes = 512 * 1024, manifest = null } = {},
) {
  const selected = [...new Set(packs)];
  for (const p of selected) if (!SECURITY_PACKS.includes(p)) throw Error('Unknown security pack: ' + p);
  const packSet = new Set(selected);
  const realRoot = await realpath(resolve(root));
  const repoManifest = manifest ?? (await inspectRepository(realRoot));
  const knownFiles = [...(repoManifest.files ?? [])];
  const extra = await collectExtraSecurityFiles(realRoot, new Set(knownFiles));
  const allCandidates = [
    ...new Set([...extra.trackedSecrets, ...knownFiles, ...extra.mcpFiles, ...extra.trackedFiles]),
  ];
  const candidateFiles = (allCandidates.length > maxFiles ? allCandidates.slice(0, maxFiles) : allCandidates).sort();
  const limits = [];
  if (allCandidates.length > maxFiles)
    limits.push('Scan capped at ' + maxFiles + ' files (' + allCandidates.length + ' candidates).');

  const rawFindings = [];
  const seenFinding = new Set();
  const detectedSecrets = new Set();
  const mcpDocs = [];
  const push = (ruleId, relPath, line, evidence) => {
    const rule = RULE_BY_ID.get(ruleId);
    if (!rule || !packSet.has(rule.pack)) return;
    const inTestFixture = TEST_FIXTURE_PATH.test(relPath);
    const key = ruleId + '|' + relPath + '|' + (line ?? 0);
    if (seenFinding.has(key)) return;
    seenFinding.add(key);
    rawFindings.push({
      id: ruleId + ':' + createHash('sha256').update(key).digest('hex').slice(0, 12),
      ruleId,
      pack: rule.pack,
      severity: rule.severity,
      confidence: rule.confidence,
      title: rule.title,
      path: relPath,
      line: line ?? 1,
      evidence: String(evidence ?? rule.title),
      remediation: rule.remediation,
      inTestFixture,
    });
  };

  if (packSet.has('re-exposure')) {
    for (const mapPath of extra.maps) {
      push('VYR-RE-001', mapPath, 1, 'Shipped source map artifact: ' + mapPath);
    }
  }

  let scannedFiles = 0,
    skippedFiles = 0;
  const skipReasons = Object.create(null);
  const skippedDetails = [];
  const MAX_SKIPPED_LIMITS = 25;
  const recordSkip = (relPath, reason) => {
    skippedFiles++;
    const key = reason || 'unreadable';
    skipReasons[key] = (skipReasons[key] || 0) + 1;
    if (skippedDetails.length < MAX_SKIPPED_LIMITS)
      skippedDetails.push('Skipped ' + sanitizeReportPath(relPath) + ' (' + sanitizeReportText(key) + ').');
  };
  for (const relPath of candidateFiles) {
    const binKey = await inspectBinaryKeyContainer(realRoot, relPath);
    if (binKey.checked) {
      if (!binKey.ok) {
        recordSkip(relPath, binKey.reason);
        continue;
      }
      scannedFiles++;
      if (binKey.isBinaryKey) {
        if (packSet.has('secrets'))
          push(
            'VYR-SEC-001',
            relPath,
            1,
            '[REDACTED] Tracked binary key container (' + binKey.ext + ', ' + binKey.size + ' bytes)',
          );
      }
      continue;
    }
    const res = await readSafeFile(realRoot, relPath, maxFileBytes);
    if (!res.ok) {
      recordSkip(relPath, res.reason);
      continue;
    }
    scannedFiles++;
    const ext = extname(relPath).toLowerCase();
    if (KEY_FILE_EXT.test(relPath) && res.hasNul) {
      if (packSet.has('secrets'))
        push(
          'VYR-SEC-001',
          relPath,
          1,
          '[REDACTED] Tracked binary key container (' + ext + ', ' + res.size + ' bytes)',
        );
      continue;
    }
    const text = res.text;
    const lines = text.split(/\r?\n/);

    if (ext === '.json' || isMcpConfigPath(relPath)) collectSecretsFromJson(text, detectedSecrets);
    if (packSet.has('agent-supply-chain')) {
      if (isMcpConfigPath(relPath)) mcpDocs.push({ relPath, text });
      if (isWorkflowPath(relPath)) scanWorkflowYaml(relPath, lines, text, push);
      if (ext === '.md' || ext === '.html' || ext === '.htm') {
        HTML_COMMENT_DANGER_RE.lastIndex = 0;
        for (const m of text.matchAll(HTML_COMMENT_DANGER_RE)) {
          if (HTML_DANGER_INNER.test(m[1])) {
            const errLine = 1 + text.slice(0, m.index).split(/\r?\n/).length - 1;
            push(
              'VYR-AGT-002',
              relPath,
              errLine,
              'Hidden HTML comment contains instruction-override or shell-fetch tokens',
            );
          }
        }
      }
    }

    let hasPostMessageListener = false,
      postMessageLine = 0,
      inPemBlock = false,
      pemLines = 0;
    const isEnvFile = relPath.split('/').pop()?.toLowerCase().startsWith('.env');
    const isTrackedSecretPath = TRACKED_SECRET_FILE.test(relPath) || TRACKED_SECRET_EXT.test(relPath);
    const scanKeyValueAssignments = isEnvFile || (isTrackedSecretPath && !['.json', '.yml', '.yaml'].includes(ext));
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const lineNo = i + 1;
      const segments = [];
      if (rawLine.length <= 65536) {
        segments.push({ text: rawLine, offset: 0 });
      } else {
        const step = 65536 - 512;
        for (let off = 0; off < rawLine.length; off += step) {
          segments.push({ text: rawLine.slice(off, off + 65536), offset: off });
          if (off + 65536 >= rawLine.length) break;
        }
      }
      for (const seg of segments) {
        const line = seg.text;
        const trimmed = line.trim();

        // Always collect credential literals across repository files so non-secret packs scrub them too.
        const pemHdr = PEM_HEADER_RE.exec(line);
        if (pemHdr) {
          if (packSet.has('secrets')) push('VYR-SEC-001', relPath, lineNo, '[REDACTED] PEM private key header');
          const afterHdr = line.slice(pemHdr.index + pemHdr[0].length);
          const pemFtr = PEM_FOOTER_RE.exec(afterHdr);
          if (pemFtr) {
            extractPemBodySegments(afterHdr.slice(0, pemFtr.index), detectedSecrets, { strict: false });
            inPemBlock = false;
            pemLines = 0;
          } else {
            const normalizedAfter = afterHdr.replace(/\\[rn]/g, '\n');
            let validTrail = true;
            for (const part of normalizedAfter.split('\n')) {
              if (!isStrictPemBodyLine(part)) {
                validTrail = false;
                break;
              }
              for (const seg of part.trim().matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)) detectedSecrets.add(seg[0]);
            }
            inPemBlock = validTrail;
            pemLines = 0;
          }
        } else if (inPemBlock) {
          const pemFtr = PEM_FOOTER_RE.exec(line);
          if (pemFtr) {
            extractPemBodySegments(line.slice(0, pemFtr.index), detectedSecrets, { strict: false });
            inPemBlock = false;
          } else {
            pemLines++;
            if (pemLines > 100 || !isStrictPemBodyLine(trimmed)) inPemBlock = false;
            else extractPemBodySegments(trimmed, detectedSecrets, { strict: true });
          }
        }
        let pushedSec002 = false;
        for (const re of PROVIDER_TOKEN_GLOBAL_PATTERNS) {
          for (const m of line.matchAll(re)) {
            detectedSecrets.add(m[0]);
            if (packSet.has('secrets') && !pushedSec002) {
              pushedSec002 = true;
              push(
                'VYR-SEC-002',
                relPath,
                lineNo,
                '[REDACTED:' + m[0].length + 'ch] ' + RULE_BY_ID.get('VYR-SEC-002').title,
              );
            }
          }
        }
        if (SECRET_CODE_EXT.has(ext) || isEnvFile || isTrackedSecretPath) {
          SECRET_ASSIGN_RE.lastIndex = 0;
          let pushedSec003 = false;
          for (const assign of line.matchAll(SECRET_ASSIGN_RE)) {
            if (!isPlaceholderSecret(assign[2])) {
              detectedSecrets.add(assign[2]);
              if (packSet.has('secrets') && !pushedSec003) {
                pushedSec003 = true;
                push(
                  'VYR-SEC-003',
                  relPath,
                  lineNo,
                  '[REDACTED:' + assign[2].length + 'ch] hardcoded credential assignment',
                );
              }
            }
          }
          if (scanKeyValueAssignments) {
            const envQuoted = ENV_QUOTED_ASSIGN_RE.exec(line);
            if (envQuoted) {
              const rawVal = envQuoted[2];
              if (isStrongCredCandidate(rawVal, 10)) detectedSecrets.add(rawVal);
              if (!isPlaceholderSecret(rawVal) && packSet.has('secrets') && !pushedSec003) {
                pushedSec003 = true;
                push(
                  'VYR-SEC-003',
                  relPath,
                  lineNo,
                  '[REDACTED:' + rawVal.length + 'ch] hardcoded credential assignment',
                );
              }
            }
            const envMatch = ENV_UNQUOTED_ASSIGN_RE.exec(line);
            if (envMatch) {
              const rawVal = envMatch[1].replace(/\s+#.*$/, '').trim();
              if (isStrongCredCandidate(rawVal, 10)) detectedSecrets.add(rawVal);
              if (!isPlaceholderSecret(rawVal) && packSet.has('secrets') && !pushedSec003) {
                pushedSec003 = true;
                push(
                  'VYR-SEC-003',
                  relPath,
                  lineNo,
                  '[REDACTED:' + rawVal.length + 'ch] hardcoded credential assignment',
                );
              }
            }
          }
          JSON_SECRET_ASSIGN_RE.lastIndex = 0;
          for (const assign of line.matchAll(JSON_SECRET_ASSIGN_RE)) {
            if (!isPlaceholderSecret(assign[3])) detectedSecrets.add(assign[3]);
          }
        }

        if (packSet.has('agent-supply-chain')) {
          const ctrl = hiddenControlMatch(line, i);
          if (ctrl) push('VYR-AGT-001', relPath, lineNo, 'Hidden Unicode/ANSI control sequence (' + ctrl + ')');
          if (DOC_OR_AGENT_EXT.has(ext)) {
            const normLine = line.replace(STRIP_INVISIBLE_RE, '');
            const inj = INJECTION_LINE_RE.exec(normLine);
            if (inj && !NEGATED_POLICY_RE.test(normLine.slice(0, inj.index))) {
              push('VYR-AGT-002', relPath, lineNo, 'Potential prompt-injection or policy-override phrase');
            } else if (i + 1 < lines.length) {
              const left = normLine.trimEnd();
              if (left) {
                const nextNorm = lines[i + 1].slice(0, 65536).replace(STRIP_INVISIBLE_RE, '');
                const pair = left + ' ' + nextNorm.trimStart();
                const pairInj = INJECTION_LINE_RE.exec(pair);
                if (
                  pairInj &&
                  pairInj.index < left.length &&
                  pairInj.index + pairInj[0].length > left.length &&
                  !NEGATED_POLICY_RE.test(pair.slice(0, pairInj.index))
                ) {
                  push(
                    'VYR-AGT-002',
                    relPath,
                    lineNo,
                    'Potential prompt-injection or policy-override phrase across adjacent lines',
                  );
                }
              }
            }
          }
        }

        if (packSet.has('re-exposure')) {
          if (SOURCE_MAP_COMMENT_RE.test(line)) {
            push('VYR-RE-001', relPath, lineNo, 'Exposed sourceMappingURL reference');
          }
          if (CLIENT_CODE_EXT.has(ext) && !isCommentLine(trimmed)) {
            if (TRUST_STORAGE_RE.test(line) || HARDCODED_BYPASS_RE.test(line)) {
              push('VYR-RE-002', relPath, lineNo, 'Client-side privilege/license storage trust or bypass flag');
            }
            if (ELECTRON_INSECURE_RE.test(line)) {
              push('VYR-RE-003', relPath, lineNo, 'Insecure Electron BrowserWindow webPreferences flag');
            }
            if (!hasPostMessageListener && POSTMESSAGE_LISTENER_RE.test(line)) {
              hasPostMessageListener = true;
              postMessageLine = lineNo;
            }
          }
        }

        if (packSet.has('runtime-hardening') && !isCommentLine(trimmed)) {
          if (JS_RUNTIME_EXT.has(ext)) {
            if (DYNAMIC_EVAL_RE.test(line)) {
              push('VYR-RUN-001', relPath, lineNo, 'Dynamic eval/Function invocation');
            } else {
              const execCall = BARE_EXEC_RE.exec(line);
              if (execCall) {
                const beforeExec = line.slice(0, execCall.index).trimEnd();
                if (!beforeExec.endsWith('.') && (/[`+]/.test(execCall[1]) || /\bchild_process\b/.test(text))) {
                  push('VYR-RUN-001', relPath, lineNo, 'Subprocess exec invocation with potential shell interpolation');
                }
              } else if (SHELL_TRUE_RE.test(line)) {
                push('VYR-RUN-001', relPath, lineNo, 'Subprocess spawned with non-isolated shell option');
              }
            }
          }
          if (CLIENT_CODE_EXT.has(ext)) {
            for (const sinkMatch of line.matchAll(DOM_SINK_RE)) {
              const { assignment, call } = sinkMatch.groups;
              const slice = extractStatementSlice(lines, i, seg.offset + sinkMatch.index, call?.length);
              if (!slice) continue;
              const { statement, htmlArgument } = slice;
              const html = assignment ? statement.trimEnd().replace(/;$/, '').slice(assignment.length) : htmlArgument;
              if (
                !DOM_SANITIZER_RE.test(statement) &&
                !STATIC_HTML_LITERAL_RE.test(html.trim()) &&
                !/=\s*(?:done|['"`]\s*['"`])\s*;?$/.test(statement.trimEnd())
              ) {
                push('VYR-RUN-002', relPath, lineNo, 'HTML DOM sink without visible sanitization/escaping');
                break;
              }
            }
          }
        }
      }
    }

    if (packSet.has('re-exposure') && hasPostMessageListener && !/\.origin\b/.test(text)) {
      push('VYR-RE-003', relPath, postMessageLine, 'window message listener does not check event.origin');
    }
  }

  if (skippedFiles > 0) {
    limits.push(...skippedDetails);
    if (skippedFiles > MAX_SKIPPED_LIMITS) {
      const reasonSummary = Object.entries(skipReasons)
        .sort(([a], [b]) => a.localeCompare(b, 'en'))
        .map(([reason, count]) => count + ' ' + reason)
        .join(', ');
      limits.push(
        'Skipped ' +
          (skippedFiles - MAX_SKIPPED_LIMITS) +
          ' additional file(s) (total ' +
          skippedFiles +
          ' skipped: ' +
          sanitizeReportText(reasonSummary) +
          '; maxFileBytes=' +
          maxFileBytes +
          ').',
      );
    }
  }

  for (const doc of mcpDocs) {
    scanMcpJson(doc.relPath, doc.text, push, arg => sanitizeMcpPackageArg(arg, detectedSecrets));
  }

  // Lockfiles over the inventory's review size limit are not in files; their paths come from the dependency hashes.
  if (packSet.has('dependencies'))
    await scanNpmLockfiles({
      paths: [...knownFiles, ...Object.keys(repoManifest.dependencyHashes ?? {})],
      read: (path, max) => readSafeFile(realRoot, path, max),
      push,
      limits,
    });

  const activeFindings = includeTests ? rawFindings : rawFindings.filter(f => !f.inTestFixture || f.pack === 'secrets');
  const fixtureFindings = rawFindings.filter(f => f.inTestFixture);
  const suppressedFixtures = includeTests ? [] : fixtureFindings.filter(f => f.pack !== 'secrets');
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  const byPack = Object.fromEntries(selected.map(p => [p, 0]));
  for (const f of activeFindings) {
    if (Object.hasOwn(bySeverity, f.severity)) bySeverity[f.severity]++;
    if (Object.hasOwn(byPack, f.pack)) byPack[f.pack]++;
  }
  const sevRank = { critical: 0, high: 1, medium: 2, low: 3 };
  activeFindings.sort(
    (a, b) =>
      (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) ||
      a.path.localeCompare(b.path, 'en') ||
      a.line - b.line ||
      a.ruleId.localeCompare(b.ruleId, 'en'),
  );

  return sanitizeScanReport(
    {
      schema: 1,
      scanner: 'chalko-security-scan',
      root: realRoot,
      revision: repoManifest.revision ?? null,
      packs: selected,
      includeTests,
      summary: {
        total: activeFindings.length,
        activeTotal: activeFindings.length,
        testFixtureTotal: fixtureFindings.length,
        suppressedTestFixtures: suppressedFixtures.length,
        bySeverity,
        byPack,
        scannedFiles,
        skippedFiles,
        limits,
      },
      findings: activeFindings,
    },
    { extraSecrets: detectedSecrets },
  );
}

export function formatScanText(report) {
  const rawFindings = Array.isArray(report?.findings) ? report.findings : [];
  const maskedFindings = rawFindings.map(f => {
    const normRule = stripUnsafeControlsAndWhitespace(f?.ruleId ?? '');
    const normPack = stripUnsafeControlsAndWhitespace(f?.pack ?? '').toLowerCase();
    if (normPack === 'secrets' || /^VYR-SEC-/i.test(normRule)) {
      const tag =
        /^\[REDACTED(?::[A-Za-z0-9_ -]{1,24})?\]/.exec(String(f?.evidence ?? ''))?.[0] ?? '[REDACTED secret material]';
      return { ...f, evidence: tag };
    }
    return f;
  });
  const safe = sanitizeScanReport({ ...(report ?? {}), findings: maskedFindings });
  const s = safe.summary ?? {};
  const sev = s.bySeverity ?? { critical: 0, high: 0, medium: 0, low: 0 };
  const num = v => (Number.isSafeInteger(v) ? v : 0);
  const lines = [
    'CHALKO security scan | ' + safe.root,
    'Revision: ' +
      (safe.revision ?? 'unknown') +
      ' | Packs: ' +
      (safe.packs ?? []).join(', ') +
      ' | Scanned: ' +
      num(s.scannedFiles) +
      ' file(s)' +
      (num(s.skippedFiles) ? ' | Skipped: ' + num(s.skippedFiles) + ' file(s)' : ''),
    'Findings: ' +
      num(s.activeTotal) +
      ' active (critical ' +
      num(sev.critical) +
      ', high ' +
      num(sev.high) +
      ', medium ' +
      num(sev.medium) +
      ', low ' +
      num(sev.low) +
      ')' +
      (num(s.suppressedTestFixtures) ? ' | ' + num(s.suppressedTestFixtures) + ' test/fixture suppressed' : ''),
  ];
  for (const f of safe.findings ?? []) {
    const lineNo = Number.isSafeInteger(f.line) && f.line > 0 ? f.line : 1;
    lines.push(
      '- [' +
        String(f.severity || 'medium').toUpperCase() +
        '] ' +
        f.ruleId +
        ' ' +
        f.path +
        ':' +
        lineNo +
        ' — ' +
        f.title +
        ' (' +
        f.evidence +
        ')',
    );
  }
  for (const lim of s.limits ?? []) lines.push('Limit: ' + lim);
  return lines.join('\n');
}

export function parseScanArguments(args) {
  let folder = null,
    format = null,
    outPath = null,
    failOn = 'none',
    failOnLimits = false,
    includeTests = false,
    jsonFlag = false;
  const packs = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--pack') {
      const v = args[++i];
      if (!v || !SECURITY_PACKS.includes(v)) throw Error('Invalid --pack (expected ' + SECURITY_PACKS.join('|') + ')');
      if (!packs.includes(v)) packs.push(v);
    } else if (arg === '--format') {
      const v = args[++i];
      if (!['text', 'json', 'sarif'].includes(v) || format !== null) throw Error(SCAN_USAGE);
      format = v;
    } else if (arg === '--json') {
      if (jsonFlag) throw Error(SCAN_USAGE);
      jsonFlag = true;
    } else if (arg === '--out') {
      const v = args[++i];
      if (!v || v.startsWith('-') || outPath !== null) throw Error(SCAN_USAGE);
      outPath = v;
    } else if (arg === '--fail-on') {
      const v = args[++i];
      if (!v || !Object.hasOwn(FAIL_LEVELS, v))
        throw Error('Invalid --fail-on (expected critical|high|medium|low|none)');
      failOn = v;
    } else if (arg === '--fail-on-limits') {
      if (failOnLimits) throw Error(SCAN_USAGE);
      failOnLimits = true;
    } else if (arg === '--include-tests') {
      if (includeTests) throw Error(SCAN_USAGE);
      includeTests = true;
    } else if (arg.startsWith('-') || folder !== null) {
      throw Error(SCAN_USAGE);
    } else {
      folder = arg;
    }
  }
  if (jsonFlag && format && format !== 'json')
    throw Error('Conflicting output options: --json cannot be combined with --format ' + format);
  return {
    command: 'scan',
    root: resolve(folder ?? process.cwd()),
    packs: packs.length ? packs : [...SECURITY_PACKS],
    format: format ?? (jsonFlag ? 'json' : 'text'),
    out: outPath,
    failOn,
    failOnLimits,
    includeTests,
  };
}

async function resolveSafeOutputFile(realRoot, outArg) {
  if (typeof outArg !== 'string' || !outArg || outArg.includes(':') || /^[A-Za-z]:/.test(outArg) || isAbsolute(outArg))
    throw Error('--out must be a relative path inside the repository root');
  const target = resolve(realRoot, outArg);
  const rel = relative(normCase(realRoot), normCase(target));
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    throw Error('--out escaped the repository root');
  const parts = rel.split(sep);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const info = await lstat(cur).catch(e => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (info && info.isSymbolicLink())
      throw Error('Refusing symlink or junction on output path: ' + sanitizeReportText(cur));
    if (i < parts.length - 1 && info && !info.isDirectory())
      throw Error('Output parent component is not a directory: ' + sanitizeReportText(cur));
    if (i === parts.length - 1 && info && info.isDirectory())
      throw Error('--out points to an existing directory: ' + sanitizeReportText(cur));
  }
  await mkdir(dirname(target), { recursive: true });
  const realParent = await realpath(dirname(target));
  const parentRel = relative(normCase(realRoot), normCase(realParent));
  if (isAbsolute(parentRel) || parentRel === '..' || parentRel.startsWith('..' + sep))
    throw Error('--out parent directory resolves outside the repository root');
  return target;
}

export async function scanCommand(parsed, { print = console.log } = {}) {
  const realRoot = await realpath(resolve(parsed.root));
  const report = await scanRepositorySecurity(realRoot, { packs: parsed.packs, includeTests: parsed.includeTests });
  const usedRules = SECURITY_RULES.filter(r => parsed.packs.includes(r.pack));
  const payload =
    parsed.format === 'sarif'
      ? JSON.stringify(
          findingsToSarif({ rules: usedRules, findings: report.findings, limits: report.summary.limits }),
          null,
          2,
        )
      : parsed.format === 'json'
        ? JSON.stringify(report, null, 2)
        : formatScanText(report);
  if (parsed.out) {
    const target = await resolveSafeOutputFile(realRoot, parsed.out);
    await atomicWrite(target, payload + '\n', 'utf8', { removeTempOnError: true });
  }
  print(payload);
  const minRank = FAIL_LEVELS[parsed.failOn] ?? 0;
  const breached = minRank > 0 && report.findings.some(f => (FAIL_LEVELS[f.severity] ?? 0) >= minRank);
  const limitsBreached = Boolean(parsed.failOnLimits) && (report.summary.limits?.length ?? 0) > 0;
  return breached || limitsBreached ? 2 : 0;
}
