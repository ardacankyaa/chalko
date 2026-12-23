// The four security rules, as pure functions over one file's text. The key and token patterns are assembled from pieces so that
// this file, and the tests that build their fixtures the same way, do not match themselves.

export const RULES = Object.freeze({
  'secret.private-key': {
    severity: 'critical',
    fix: 'Remove the key from the repository, rotate it, and load it from a secret store at runtime',
  },
  'secret.token': {
    severity: 'critical',
    fix: 'Revoke and rotate the credential, then read it from the environment or a secret store',
  },
  'agent.hidden-text': {
    severity: 'high',
    fix: 'Remove the character: it makes the text read differently from what a program or a terminal does with it. If the file is test data that has to hold it, a person can add its path to security.exempt in chalko.config.json',
  },
  'agent.mcp-unpinned': {
    severity: 'high',
    fix: 'Pin the package to an exact version, or run a script from the repository, without a shell pipe or an encoded command',
  },
});

export const PEM_HEADER = new RegExp('-----BEGIN ' + '(?:[A-Z0-9 ]{1,40} )?PRIVATE ' + 'KEY-----');

const TOKENS = [
  ['an AWS access key', 'AK' + 'IA[0-9A-Z]{16}'],
  ['a GitHub token', 'gh' + '[pousr]_[A-Za-z0-9_]{20,}'],
  ['a GitHub token', 'github_' + 'pat_[A-Za-z0-9_]{20,}'],
  ['a GitLab token', 'gl' + 'pat-[A-Za-z0-9_-]{20,}'],
  ['an npm token', 'np' + 'm_[A-Za-z0-9]{36}'],
  ['an Anthropic API key', 'sk-' + 'ant-[A-Za-z0-9_-]{16,}'],
  ['an OpenAI API key', 'sk-' + 'proj-[A-Za-z0-9_-]{16,}'],
  ['a Google API key', 'AI' + 'za[0-9A-Za-z_-]{35}'],
  ['a Slack token', 'xo' + 'x[baprs]-[0-9A-Za-z-]{10,}'],
  ['a Stripe live key', 'sk_' + 'live_[0-9A-Za-z]{16,}'],
].map(([what, source]) => ({ what, pattern: new RegExp('(?<![A-Za-z0-9_-])' + source + '(?![A-Za-z0-9_-])', 'g') }));
// Documentation keys and obvious fill-ins are not credentials.
const PLACEHOLDER = /example|placeholder|dummy|sample|your|redacted|(.)\1{7,}/i;

/** The provider tokens on a line: [{ what, value }]. */
export function tokensIn(line) {
  const found = [];
  for (const { what, pattern } of TOKENS)
    for (const match of line.matchAll(pattern)) if (!PLACEHOLDER.test(match[0])) found.push({ what, value: match[0] });
  return found;
}

// Characters that change how text reads or what a terminal shows: C0 and C1 controls (ESC, a lone carriage return) other than tab
// and form feed, BiDi embeddings, overrides and isolates (Trojan Source), and Unicode tag characters, which hide ASCII text. The
// marks real-language text uses (ZWJ, ZWNJ, LRM, RLM) are not among them.
const BIDI = {
  0x202a: 'LRE',
  0x202b: 'RLE',
  0x202c: 'PDF',
  0x202d: 'LRO',
  0x202e: 'RLO',
  0x2066: 'LRI',
  0x2067: 'RLI',
  0x2068: 'FSI',
  0x2069: 'PDI',
};
const hex = cp => 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
const isHidden = cp =>
  !!BIDI[cp] ||
  (cp >= 0xe0000 && cp <= 0xe007f) ||
  (cp <= 0x1f && cp !== 0x09 && cp !== 0x0c) ||
  (cp >= 0x7f && cp <= 0x9f);

/** Text from the project (a file or server name) made safe to show an agent or print to a terminal, and at most max characters. */
export function shown(text, max = 120) {
  const safe = [...String(text)]
    .map(char =>
      isHidden(char.codePointAt(0)) || char === '\u2028' || char === '\u2029'
        ? '\\u{' + char.codePointAt(0).toString(16) + '}'
        : char,
    )
    .join('');
  return safe.length > max ? safe.slice(0, max - 1) + '…' : safe;
}

/** The first hidden character on a line, named, or null. */
export function hiddenCharacterIn(line) {
  for (const char of line) {
    const cp = char.codePointAt(0);
    if (BIDI[cp]) return 'a BiDi control (' + hex(cp) + ' ' + BIDI[cp] + ')';
    if (cp >= 0xe0000 && cp <= 0xe007f) return 'a Unicode tag character (' + hex(cp) + ')';
    if (cp === 0x1b) return 'an ANSI escape (' + hex(cp) + ')';
    if (isHidden(cp)) return 'a control character (' + hex(cp) + ')';
  }
  return null;
}

const EXACT = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const LOCAL = /^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/;

/** Whether a package spec fetches one exact version: name@1.2.3, @scope/name@1.2.3, or name==1.2.3 for uvx. A local path fetches nothing. */
export function exactSpec(spec) {
  if (LOCAL.test(spec)) return true;
  if (/:\/\/|^(?:git\+\w+|git|ssh|https?|file|github|npm):/i.test(spec)) return false;
  const pinnedAt =
    spec.indexOf('==') > 0 ? spec.indexOf('==') + 2 : spec.indexOf('@', spec.startsWith('@') ? 1 : 0) + 1;
  return pinnedAt > 1 && EXACT.test(spec.slice(pinnedAt));
}

// What each package runner takes as packages: the options naming one, then the first argument that is not an option. Valued options
// that name no package are skipped with their value.
const RUNNERS = {
  npx: { packages: ['-p', '--package'], valued: ['-c', '--call', '--cache', '--userconfig', '--registry'] },
  bunx: { packages: ['-p', '--package'], valued: [] },
  uvx: {
    packages: ['--from', '--with'],
    valued: ['-p', '--python', '--index', '--index-url', '--default-index', '--extra-index-url'],
  },
};
const SHELL =
  /(?:\bcurl\b|\bwget\b)[^|]{0,200}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b|(?:^|\s)(?:bash|sh|zsh)(?:\.exe)?\s+-c\b|(?:^|\s)(?:powershell|pwsh)(?:\.exe)?\s.*?-(?:e|ec|enc|encodedcommand)\b/i;
const base = program =>
  program
    .replaceAll('\\', '/')
    .split('/')
    .pop()
    .toLowerCase()
    .replace(/\.(?:cmd|exe|ps1)$/, '');

function runnerPackages(runner, args) {
  const { packages, valued } = RUNNERS[runner];
  const named = [];
  for (let i = 0; i < args.length; i++) {
    const [option, inline] = args[i].split(/=(.*)/s);
    if (packages.includes(option)) named.push(inline ?? args[++i] ?? '');
    else if (valued.includes(option) && inline === undefined) i++;
    else if (option === '--') return [...named, ...(named.length ? [] : args.slice(i + 1, i + 2))];
    else if (!args[i].startsWith('-')) return named.length ? named : [args[i]];
  }
  return named;
}

/** The MCP servers in a parsed config that fetch an unpinned package or run a shell pipeline: [{ server, why }]. */
export function unpinnedServers(document) {
  const found = [];
  const groups = [document?.mcpServers, document?.servers].filter(
    group => group && typeof group === 'object' && !Array.isArray(group),
  );
  for (const [server, entry] of groups.flatMap(group => Object.entries(group))) {
    if (!entry || typeof entry !== 'object' || typeof entry.command !== 'string') continue;
    const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
    // "npx -y pkg" written as one command string is split the way a shell would; a program path with spaces is not.
    const argv = /^(?:npx|bunx|uvx|pnpm|yarn|bash|sh|zsh|powershell|pwsh)(?:\.(?:cmd|exe))?\s/i.test(
      entry.command.trim(),
    )
      ? [...entry.command.trim().split(/\s+/), ...args]
      : [entry.command, ...args];
    const line = argv.join(' ');
    if (SHELL.test(line)) {
      found.push({ server, why: 'runs a shell pipeline or an inline script', line });
      continue;
    }
    let runner = base(argv[0]);
    let rest = argv.slice(1);
    if ((runner === 'pnpm' || runner === 'yarn') && rest[0] === 'dlx') [runner, rest] = ['npx', rest.slice(1)];
    if (!RUNNERS[runner]) continue;
    const loose = runnerPackages(runner, rest).filter(spec => !exactSpec(spec));
    if (loose.length)
      found.push({
        server,
        why: 'fetches ' + loose.map(spec => spec || 'a package').join(', ') + ' without an exact version',
        line,
      });
  }
  return found;
}

/** JSON with the comments and trailing commas that editors' MCP files allow. Text inside strings is kept as it is. */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const string = text.slice(i).match(/^"(?:\\[\s\S]|[^"\\])*"/)?.[0] ?? text.slice(i);
      out += string;
      i += string.length - 1;
    } else if (char === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end - 1;
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      // Strings are copied whole, so a comma that is the last thing before a closing bracket is a trailing comma.
      if (char === '}' || char === ']') out = out.replace(/,\s*$/, '');
      out += char;
    }
  }
  return JSON.parse(out);
}
