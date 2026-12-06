const PLACEHOLDER_TOKENS = [
  'example',
  'changeme',
  'placeholder',
  'dummy',
  'sample',
  'your_',
  'replace_',
  'insert_',
  '<your',
  'xxxx',
  'test_',
  '_test',
  'fake',
  'mock',
  'redacted',
  'localhost',
  'undefined',
  'null',
];

const REDACTED_TOKEN_RE = /^\[REDACTED(?::[A-Za-z0-9_ -]{1,24})?\]$/;
const EMBEDDED_REDACTED_RE = /\[REDACTED/i;

// Construct credential/rule signatures modularly so scanner source does not self-trigger.
export const PEM_HEADER_RE = new RegExp('-----BEGIN ' + '(?:[A-Z0-9 ]{1,40} )?PRIVATE ' + 'KEY-----');
export const PEM_FOOTER_RE = new RegExp('-----END ' + '(?:[A-Z0-9 ]{1,40} )?PRIVATE ' + 'KEY-----');
const PEM_BLOCK_GLOBAL_RE = new RegExp(
  '-----BEGIN ' +
    '(?:[A-Z0-9 ]{1,40} )?PRIVATE ' +
    'KEY-----[\\s\\S]{0,16384}?-----END ' +
    '(?:[A-Z0-9 ]{1,40} )?PRIVATE ' +
    'KEY-----',
  'g',
);
const PEM_MARKER_GLOBAL_RE = new RegExp('-----(?:BEGIN|END) ' + '(?:[A-Z0-9 ]{1,40} )?PRIVATE ' + 'KEY-----', 'g');

const PROVIDER_PATTERN_SOURCES = [
  'AK' + 'IA[0-9A-Z]{16}\\b',
  '(?:' + 'gh' + 'p_|' + 'gh' + 'o_|' + 'gh' + 'u_|' + 'gh' + 's_|' + 'gh' + 'r_)[A-Za-z0-9_]{20,}\\b',
  'github_' + 'pat_[A-Za-z0-9_]{20,}\\b',
  'sk-' + 'ant-[A-Za-z0-9_-]{16,}\\b',
  'sk-' + 'proj-[A-Za-z0-9_-]{16,}\\b',
  'AI' + 'za[0-9A-Za-z_-]{35}\\b',
  'xox' + '[baprs]-[0-9A-Za-z-]{10,}\\b',
  'sk_' + 'live_[0-9A-Za-z]{16,}\\b',
];

export const PROVIDER_TOKEN_PATTERNS = Object.freeze(PROVIDER_PATTERN_SOURCES.map(src => new RegExp('\\b' + src)));

export const PROVIDER_TOKEN_GLOBAL_PATTERNS = Object.freeze(
  PROVIDER_PATTERN_SOURCES.map(src => new RegExp('\\b' + src, 'g')),
);

const PROVIDER_SCRUB_PATTERNS = PROVIDER_PATTERN_SOURCES.map(src => new RegExp('(?<![A-Za-z0-9])' + src, 'g'));

const CRED_FIELD_CORE =
  'pass' +
  'word|pass' +
  'wd|sec' +
  'ret(?:_?key)?|api_?key|access_?key|access_?tok' +
  'en|auth_?tok' +
  'en|private_?key|client_?sec' +
  'ret|signing_?key';
const CRED_FIELD_GROUP = '(?:' + CRED_FIELD_CORE + ')';
const CRED_WITH_TOKEN_GROUP = '(?:' + CRED_FIELD_CORE + '|creden' + 'tial|bearer|tok' + 'en)';
const CORE_CRED_SUFFIX_RE = new RegExp('(?:' + CRED_FIELD_CORE + ')$', 'i');

export const SECRET_ASSIGN_RE = new RegExp(
  CRED_FIELD_GROUP + '\\s*[:=]\\s*([\'"`])([A-Za-z0-9+/=_.:!$#@%^*~&?\\[\\]-]{16,4096})\\1',
  'gi',
);
export const JSON_SECRET_ASSIGN_RE = new RegExp(
  '([\'"])[A-Za-z0-9_.-]{0,40}' +
    CRED_FIELD_GROUP +
    '\\1\\s*:\\s*([\'"])([A-Za-z0-9+/=_.:!$#@%^*~&?\\[\\]-]{16,4096})\\2',
  'gi',
);
export const ENV_QUOTED_ASSIGN_RE = new RegExp(
  '^\\s*(?:export\\s+)?[A-Za-z0-9_]{0,40}' +
    CRED_WITH_TOKEN_GROUP +
    '\\s*=\\s*([\'"`])([^\\r\\n]{8,4096}?)\\1(?:\\s*(?:#.*)?)?$',
  'i',
);
export const ENV_UNQUOTED_ASSIGN_RE = new RegExp(
  '^\\s*(?:export\\s+)?[A-Za-z0-9_]{0,40}' + CRED_WITH_TOKEN_GROUP + '\\s*=\\s*([^\\s\'"`#][^\\r\\n]{7,4095})',
  'i',
);

const JSON_CRED_KEY_RE = new RegExp('(?:^|[A-Za-z0-9_.-]{0,40})' + CRED_WITH_TOKEN_GROUP + '$', 'i');

const REDACTED_VALUE_ALT = '\\[REDACTED(?::[A-Za-z0-9_ -]{1,24})?\\]';
const REDACTED_SCRUB_ALT = '\\[REDACTED[^\\]\\s\'"`,;()&?#]{0,64}\\]';
const QUOTED_CRED_SCRUB_RE = new RegExp(
  '([A-Za-z0-9_.-]{0,40}' + CRED_FIELD_GROUP + '\\s*[:=]\\s*)([\'"`])([^\'"`\\r\\n]{8,4096})\\2',
  'gi',
);
const JSON_CRED_SCRUB_RE = new RegExp(
  '(([\'"])[A-Za-z0-9_.-]{0,40}' + CRED_FIELD_GROUP + '\\2\\s*:\\s*)([\'"])([^\'"\\r\\n]{8,4096})\\3',
  'gi',
);
const UNQUOTED_CRED_SCRUB_RE = new RegExp(
  '(^|[\\s,;({[?&\'":=]|--)([A-Za-z0-9_.-]{0,40}' +
    CRED_WITH_TOKEN_GROUP +
    ')(\\s*[:=]\\s*)((?:' +
    REDACTED_SCRUB_ALT +
    '|[^\\s\'"`,;()\\[\\]&?#]){1,4096})',
  'gi',
);
const URL_USERINFO_RE = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)([^/\s?#'"`<>]+)(@)/g;
const URL_CRED_PARAM_RE = new RegExp(
  '([?&#](?:tok' +
    'en|access_?key|access_?tok' +
    'en|auth_?tok' +
    'en|api_?key|key|sec' +
    'ret(?:_?key)?|client_?sec' +
    'ret|pass' +
    'word|pass' +
    'wd|pwd|auth|sig|signa' +
    'ture|creden' +
    'tial|private_?key|signing_?key)=)((?:' +
    REDACTED_VALUE_ALT +
    ')[^&#\\s)\'"`<>]*|[^&#\\s)\'"`<>]+)',
  'gi',
);
const BEARER_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi;

function countCharClasses(val) {
  let classes = 0;
  if (/[a-z]/.test(val)) classes++;
  if (/[A-Z]/.test(val)) classes++;
  if (/[0-9]/.test(val)) classes++;
  if (/[+/=_.:!$#@%^*~&?-]/.test(val)) classes++;
  return classes;
}

export function isPlaceholderSecret(val) {
  if (!val || REDACTED_TOKEN_RE.test(val)) return true;
  if (EMBEDDED_REDACTED_RE.test(val)) return false;
  if (val.length < 16) return true;
  if (/^[<$%{]/.test(val) || val.includes('${') || val.includes('process.env')) return true;
  if (/(.)\1{5,}/.test(val)) return true;
  const lower = val.toLowerCase();
  if (PLACEHOLDER_TOKENS.some(t => lower.includes(t))) return true;
  return countCharClasses(val) < 3;
}

function isNonRedactedPlaceholder(val) {
  if (!val || REDACTED_TOKEN_RE.test(val)) return true;
  if (EMBEDDED_REDACTED_RE.test(val)) return false;
  if (/^[<$%{]/.test(val) || val.includes('${') || val.includes('process.env')) return true;
  if (/(.)\1{5,}/.test(val)) return true;
  const lower = val.toLowerCase();
  return PLACEHOLDER_TOKENS.some(t => lower.includes(t));
}

export function isStrongCredCandidate(val, minLen = 10) {
  if (typeof val !== 'string' || val.length < minLen || val.length > 4096) return false;
  if (isNonRedactedPlaceholder(val)) return false;
  return countCharClasses(val) >= 3;
}

export function isUnsafeControlCodePoint(cp) {
  if (cp <= 0x1f || cp === 0x7f) return true;
  if (cp >= 0x80 && cp <= 0x9f) return true;
  if (cp === 0x2028 || cp === 0x2029) return true;
  if (cp === 0x061c || cp === 0x200e || cp === 0x200f) return true;
  if (cp >= 0x202a && cp <= 0x202e) return true;
  if (cp >= 0x2066 && cp <= 0x2069) return true;
  if (cp >= 0xe0000 && cp <= 0xe007f) return true;
  return false;
}

export function stripUnsafeControlsAndWhitespace(value, { edgesOnly = false } = {}) {
  const s = String(value ?? '');
  const cps = [];
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp === undefined) break;
    if (cp > 0xffff) i++;
    cps.push(cp);
  }
  const isInvisibleOrSpace = cp =>
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0x2060 ||
    cp === 0xfeff ||
    isUnsafeControlCodePoint(cp) ||
    /\s/.test(String.fromCodePoint(cp));
  const keep = cp => !isInvisibleOrSpace(cp);
  if (!edgesOnly) {
    return cps
      .filter(keep)
      .map(cp => String.fromCodePoint(cp))
      .join('');
  }
  let start = 0;
  let end = cps.length;
  while (start < end && !keep(cps[start])) start++;
  while (end > start && !keep(cps[end - 1])) end--;
  return cps
    .slice(start, end)
    .map(cp => String.fromCodePoint(cp))
    .join('');
}

export function hasUnsafeControlChars(value) {
  const s = String(value ?? '');
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp === undefined) break;
    if (cp > 0xffff) i++;
    if (isUnsafeControlCodePoint(cp)) return true;
  }
  return false;
}

export function sanitizeReportText(value) {
  const s = String(value ?? '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp === undefined) break;
    if (cp > 0xffff) i++;
    if (!isUnsafeControlCodePoint(cp)) {
      out += String.fromCodePoint(cp);
    } else if (cp === 0x0d) {
      out += '\\r';
    } else if (cp === 0x0a) {
      out += '\\n';
    } else if (cp === 0x09) {
      out += '\\t';
    } else if (cp <= 0x1f || cp === 0x7f) {
      out += '\\x' + cp.toString(16).padStart(2, '0');
    } else if (cp <= 0xffff) {
      out += '\\u' + cp.toString(16).padStart(4, '0');
    } else {
      out += '\\u{' + cp.toString(16) + '}';
    }
  }
  return out;
}

export function sanitizeReportPath(relPath) {
  const s = String(relPath ?? '').replaceAll('\\', '/');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp === undefined) break;
    if (cp > 0xffff) i++;
    if (!isUnsafeControlCodePoint(cp)) {
      out += String.fromCodePoint(cp);
    } else {
      const bytes = Buffer.from(String.fromCodePoint(cp), 'utf8');
      for (const b of bytes) {
        out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
      }
    }
  }
  return out;
}

export function truncateSafe(value, maxLen) {
  const s = String(value ?? '');
  if (maxLen === null || maxLen === undefined || s.length <= maxLen) return s;
  if (maxLen <= 0) return '';
  let cut = maxLen;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return s.slice(0, cut);
}

function strictEncodeUriComponent(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function prepareExtraSecrets(extraSecrets) {
  if (Array.isArray(extraSecrets) && extraSecrets.__chalkoPreparedSecrets === true) {
    return extraSecrets;
  }
  const candidates = new Set();
  const add = c => {
    if (typeof c === 'string' && c.length >= 8 && !REDACTED_TOKEN_RE.test(c) && c !== 'REDACTED') {
      candidates.add(c);
    }
  };
  for (const raw of extraSecrets ?? []) {
    if (typeof raw !== 'string' || raw.length < 8) continue;
    if (REDACTED_TOKEN_RE.test(raw) || raw === 'REDACTED') continue;
    add(raw);
    try {
      const enc = encodeURIComponent(raw);
      add(enc);
      add(enc.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()));
      const strict = strictEncodeUriComponent(raw);
      add(strict);
      add(strict.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()));
    } catch {}
    try {
      const encUri = encodeURI(raw);
      add(encUri);
    } catch {}
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  Object.defineProperty(sorted, '__chalkoPreparedSecrets', { value: true });
  return sorted;
}

export function isStrictPemBodyLine(rawLine, { maxWidth = 80 } = {}) {
  const unwrapped = String(rawLine ?? '')
    .trim()
    .replace(/^(?:\/\/|#|\*)\s*/, '')
    .replace(/^['"`\s]+|['"`,;+\s\\]+$/g, '')
    .replace(/\\[rn]/g, '');
  if (!unwrapped) return true;
  if (/^(?:Proc-Type|DEK-Info):\s*[A-Za-z0-9,._ -]{1,80}$/.test(unwrapped)) return true;
  return unwrapped.length <= maxWidth && /^[A-Za-z0-9+/]+={0,2}$/.test(unwrapped);
}

export function extractPemBodySegments(text, outSet, { strict = true, maxWidth = 80 } = {}) {
  const normalized = String(text ?? '').replace(/\\[rn]/g, '\n');
  for (const segLine of normalized.split(/\r?\n/)) {
    const trimmed = segLine.trim();
    if (!trimmed) continue;
    if (strict && !isStrictPemBodyLine(trimmed, { maxWidth })) continue;
    for (const seg of trimmed.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)) {
      if (!REDACTED_TOKEN_RE.test(seg[0])) outSet.add(seg[0]);
    }
  }
}

export function collectSecretsFromJson(text, outSet) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  let visited = 0;
  const MAX_VISITED = 5000;
  const MAX_DEPTH = 32;
  const inspectString = s => {
    for (const re of PROVIDER_TOKEN_GLOBAL_PATTERNS) {
      for (const m of s.matchAll(re)) outSet.add(m[0]);
    }
    if (PEM_HEADER_RE.test(s)) {
      const normalized = s.replace(/\\[rn]/g, '\n');
      for (const m of normalized.matchAll(PEM_BLOCK_GLOBAL_RE)) {
        const inner = m[0].replace(PEM_HEADER_RE, '').replace(PEM_FOOTER_RE, '');
        extractPemBodySegments(inner, outSet, { strict: false });
      }
    }
    for (const m of s.matchAll(URL_USERINFO_RE)) {
      if (!isNonRedactedPlaceholder(m[2]) && m[2].length >= 8) outSet.add(m[2]);
      const colon = m[2].indexOf(':');
      if (colon >= 0) {
        const pass = m[2].slice(colon + 1);
        if (pass.length >= 8 && !isNonRedactedPlaceholder(pass)) outSet.add(pass);
      }
    }
    for (const m of s.matchAll(URL_CRED_PARAM_RE)) {
      if (isStrongCredCandidate(m[2], 8)) outSet.add(m[2]);
    }
    QUOTED_CRED_SCRUB_RE.lastIndex = 0;
    for (const m of s.matchAll(QUOTED_CRED_SCRUB_RE)) {
      if (isStrongCredCandidate(m[3], 10)) outSet.add(m[3]);
    }
    UNQUOTED_CRED_SCRUB_RE.lastIndex = 0;
    for (const m of s.matchAll(UNQUOTED_CRED_SCRUB_RE)) {
      if (isStrongCredCandidate(m[4], 10)) outSet.add(m[4]);
    }
  };
  const visit = (node, keyName, depth) => {
    if (depth > MAX_DEPTH || ++visited > MAX_VISITED || node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (typeof keyName === 'string' && JSON_CRED_KEY_RE.test(keyName) && isStrongCredCandidate(node, 10)) {
        outSet.add(node);
      }
      inspectString(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (visited > MAX_VISITED) break;
        visit(item, keyName, depth + 1);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (visited > MAX_VISITED) break;
        inspectString(k);
        visit(v, k, depth + 1);
      }
    }
  };
  visit(parsed, null, 0);
}

export function redactSecretText(value, extraSecrets = []) {
  let out = String(value ?? '');
  if (!out) return out;

  // Step 1: exact literal secrets collected across the repository first (longest first)
  // so multi-character secrets containing `#` or `?` are replaced intact before URL splitting.
  for (const secret of prepareExtraSecrets(extraSecrets)) {
    if (out.includes(secret)) out = out.replaceAll(secret, '[REDACTED]');
  }

  // Step 2: PEM private key blocks and standalone markers.
  out = out.replace(PEM_BLOCK_GLOBAL_RE, '[REDACTED]');
  out = out.replace(PEM_MARKER_GLOBAL_RE, '[REDACTED]');

  // Step 3: URL credentials and sensitive query/fragment parameters.
  out = out.replace(URL_USERINFO_RE, (_, scheme, info, at) =>
    REDACTED_TOKEN_RE.test(info) ? `${scheme}${info}${at}` : `${scheme}[REDACTED]${at}`,
  );
  out = out.replace(URL_CRED_PARAM_RE, (full, prefix, val) =>
    REDACTED_TOKEN_RE.test(val) ? full : `${prefix}[REDACTED]`,
  );

  // Step 4: Provider token prefixes.
  for (const re of PROVIDER_SCRUB_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }

  // Step 5: Authorization Bearer/Basic tokens.
  out = out.replace(BEARER_BASIC_RE, '$1 [REDACTED]');

  // Step 6: Quoted, JSON property, and unquoted credential literal assignments.
  out = out.replace(QUOTED_CRED_SCRUB_RE, (full, prefix, quote, val) =>
    isNonRedactedPlaceholder(val) ? full : `${prefix}${quote}[REDACTED]${quote}`,
  );
  out = out.replace(JSON_CRED_SCRUB_RE, (full, prefix, _keyQuote, valQuote, val) =>
    isNonRedactedPlaceholder(val) ? full : `${prefix}${valQuote}[REDACTED]${valQuote}`,
  );
  out = out.replace(UNQUOTED_CRED_SCRUB_RE, (full, sep, name, eq, val) => {
    if (val.length < 8 || isNonRedactedPlaceholder(val)) return full;
    if (!CORE_CRED_SUFFIX_RE.test(name) && countCharClasses(val) < 3) return full;
    return `${sep}${name}${eq}[REDACTED]`;
  });

  return out;
}

export function sanitizeMcpPackageArg(pkgArg, extraSecrets = []) {
  const prepared = prepareExtraSecrets(extraSecrets);
  let out = redactSecretText(String(pkgArg ?? '').trim(), prepared);
  if (/^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/|^(?:git\+ssh|ssh|git|http|https|file):/i.test(out)) {
    out = out.replace(/^([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)([^/\s?#]+)@/, '$1[REDACTED]@');
    const q = out.indexOf('?');
    const h = out.indexOf('#');
    const cut = q >= 0 && h >= 0 ? Math.min(q, h) : Math.max(q, h);
    if (cut >= 0 && out.slice(cut + 1) !== '[REDACTED]') {
      out = out.slice(0, cut + 1) + '[REDACTED]';
    }
  }
  return redactSecretText(out, prepared);
}

export function sanitizeScanReportField(value, { extraSecrets = [], maxLen = null } = {}) {
  const redacted = redactSecretText(value, extraSecrets);
  const safeText = sanitizeReportText(redacted);
  return truncateSafe(safeText, maxLen);
}

export function sanitizeJsonStrings(value, { maxDepth = 32 } = {}) {
  if (maxDepth < 0) return value;
  if (typeof value === 'string') return sanitizeReportText(value);
  if (Array.isArray(value)) return value.map(item => sanitizeJsonStrings(item, { maxDepth: maxDepth - 1 }));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[sanitizeReportText(k)] = sanitizeJsonStrings(v, { maxDepth: maxDepth - 1 });
    }
    return out;
  }
  return value;
}

export function sanitizeScanReport(report, { extraSecrets = [] } = {}) {
  const prepared = prepareExtraSecrets(extraSecrets);
  const summary = report.summary ?? {};
  const findings = (report.findings ?? []).map(f => ({
    ...f,
    id: sanitizeScanReportField(f.id, { extraSecrets: prepared }),
    ruleId: sanitizeScanReportField(f.ruleId, { extraSecrets: prepared }),
    pack: sanitizeScanReportField(f.pack, { extraSecrets: prepared }),
    severity: sanitizeScanReportField(f.severity, { extraSecrets: prepared }),
    confidence: sanitizeScanReportField(f.confidence, { extraSecrets: prepared }),
    title: sanitizeScanReportField(f.title, { extraSecrets: prepared }),
    path: sanitizeReportPath(f.path),
    evidence: sanitizeScanReportField(f.evidence, { extraSecrets: prepared, maxLen: 200 }),
    remediation: sanitizeScanReportField(f.remediation, { extraSecrets: prepared }),
  }));

  return {
    ...report,
    root: sanitizeReportText(report.root),
    revision: report.revision == null ? null : sanitizeReportText(report.revision),
    packs: Array.isArray(report.packs) ? report.packs.map(p => sanitizeReportText(p)) : [],
    summary: {
      ...summary,
      limits: Array.isArray(summary.limits)
        ? summary.limits.map(lim => sanitizeScanReportField(lim, { extraSecrets: prepared }))
        : [],
    },
    findings,
  };
}
