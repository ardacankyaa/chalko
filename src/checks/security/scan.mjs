// The static security check: four rules over the files the project would commit, and the MCP servers its agent configuration
// starts. It runs no project code, so it needs no --trust-checks. Findings carry file and line, never the secret itself.
import { createHash } from 'node:crypto';
import { readProjectFile } from '../../platform/files.mjs';
import { git } from '../../platform/git.mjs';
import { findingKey } from '../../evaluate/finding-key.mjs';
import { exemptPaths } from '../../project/exempt-paths.mjs';
import { hiddenCharacterIn, parseJsonc, PEM_HEADER, RULES, shown, tokensIn, unpinnedServers } from './rules.mjs';

const MAX_FILE_BYTES = 512 * 1024;
// The files past this many are read only when the session changed them: a large repository's unchanged files, scanned when the
// baseline was taken, are not read again on every stop.
const MAX_FILES = 5000;
// Files the repository inventory leaves out because they hold credentials. When Git would commit one, it is scanned.
const SECRET_PATH =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]+)?|service[-_]account[^/]*\.json|secrets?\.[^/]+|credentials\.[^/]+|[^/]*private[-_]?key[^/]*)$|(?:^|\/)(?:\.?secrets|credentials|\.aws|\.ssh)\/|\.(?:pem|key|p12|pfx)$/i;
const KEY_STORE = /\.(?:p12|pfx)$/i;
const KEY_FILE = /\.key$/i;
// Where agents and editors read MCP servers from. Only the MCP rule reads these unless Git would commit them: a person's local
// settings may hold their own credentials.
const MCP_FILES = [
  '.mcp.json',
  '.cursor/mcp.json',
  '.vscode/mcp.json',
  '.agents/mcp_config.json',
  '.gemini/settings.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
];
const MCP_NAME = /(?:^|\/)[^/]*mcp[^/]*\.json$/i;
const OUTSIDE = /(?:^|\/)(?:node_modules|\.git|\.chalko)\//;

/**
 * chalko.config.json security: absent or true runs the check, false turns it off, and { exempt: [globs] } runs it on every other
 * path. A parser's test data holds the control characters it must reject, and a server's a key made for its tests.
 * @returns {boolean | { exempt: RegExp[] }}
 */
export function parseSecurityConfig(raw) {
  if (raw === undefined || raw === true) return true;
  if (raw === false) return false;
  if (typeof raw !== 'object')
    throw Error('security in chalko.config.json must be true, false or an object whose only key is exempt');
  return { exempt: exemptPaths(raw, 'security', 'chalko.config.json') };
}

/** Paths Git would commit that hold credentials, or none outside a repository. */
async function committedSecretFiles(root, run) {
  try {
    const listed = await run(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    return listed
      .split('\0')
      .map(path => path.replaceAll('\\', '/'))
      .filter(path => path && SECRET_PATH.test(path) && !OUTSIDE.test(path));
  } catch {
    return [];
  }
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

/**
 * Scans the project the manifest describes. Files the session changed, credential files and MCP settings are always read; the
 * others up to MAX_FILES in all.
 * @param {Record<string, any>} manifest
 * @param {{ run?: Function, changed?: Set<string> | null }} [options] changed is the set of files the session changed, when it
 *   is known. Without it, every file could be the session's, so files past the limit are reported as skipped.
 * @returns {Promise<{ findings: Record<string, any>[], skipped: string[] }>} skipped names files that could not be read whole
 */
export async function scanSecurity(manifest, { run = git, changed = null } = {}) {
  const root = manifest.root;
  const secretFiles = await committedSecretFiles(root, run);
  // Data files too large to review are still read when the session changed them, or when what it changed is not known: a token
  // in a fixture is in the repository all the same. One past the size limit is named as not read.
  const data = Object.keys(manifest.dataHashes ?? {}).filter(path => !changed || changed.has(path));
  // Agent settings are read whatever is exempt, in any folder: an MCP server there is started, not test data.
  const settings = path => MCP_FILES.some(name => path === name || path.endsWith('/' + name));
  const exempt = manifest.security?.exempt ?? [];
  const committed = [...new Set([...(manifest.files ?? []), ...secretFiles, ...data])]
    .filter(path => settings(path) || !exempt.some(pattern => pattern.test(path)))
    .sort();
  const mcpOnly = MCP_FILES.filter(path => !committed.includes(path));
  const findings = [];
  const skipped = [];
  const seen = new Set();
  const add = (rule, path, line, what, fingerprint) => {
    const key = findingKey('security', rule + '|' + path + '|' + sha256(fingerprint));
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      key,
      kind: 'security',
      rule,
      severity: RULES[rule].severity,
      file: path,
      line,
      title: rule + ': ' + what + ' in ' + shown(path) + ':' + line,
      detail: RULES[rule].fix,
    });
  };
  const scanMcp = (path, text) => {
    let document;
    try {
      document = parseJsonc(text.replace(/^\uFEFF/, ''));
    } catch {
      return path === '.mcp.json' || MCP_NAME.test(path) ? skipped.push(path + ' (not valid JSON)') : undefined;
    }
    const lines = text.split(/\r?\n/);
    for (const { server, why, line } of unpinnedServers(document)) {
      const at = lines.findIndex(text => text.includes('"' + server + '"'));
      add(
        'agent.mcp-unpinned',
        path,
        at + 1 || 1,
        'the MCP server "' + shown(server, 60) + '" ' + shown(why),
        server + '\0' + line,
      );
    }
  };
  const always = new Set([...secretFiles, ...MCP_FILES, ...committed.filter(path => MCP_NAME.test(path))]);
  if (changed) for (const path of changed) always.add(path);
  let room = MAX_FILES - committed.filter(path => always.has(path)).length;
  const read = changed ? committed.filter(path => always.has(path) || room-- > 0) : committed.slice(0, MAX_FILES);
  const unread = committed.length - read.length;
  if (unread && !changed) skipped.push(unread + ' files past the first ' + MAX_FILES);
  for (const path of read) {
    const { bytes, skip } = await readProjectFile(root, path, { maxBytes: MAX_FILE_BYTES });
    if (!bytes) {
      if (skip) skipped.push(path + ' (' + skip + ')');
      continue;
    }
    if (bytes.includes(0) || KEY_STORE.test(path)) {
      // A binary key file (DER or PKCS#12) is a private key whatever it holds; other binary files are not read.
      if (bytes.length && (KEY_STORE.test(path) || KEY_FILE.test(path)))
        add('secret.private-key', path, 1, 'a binary key file', sha256(bytes));
      continue;
    }
    const text = bytes.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (PEM_HEADER.test(line))
        add(
          'secret.private-key',
          path,
          index + 1,
          'a PEM private key',
          line.trim() + '\0' + (lines[index + 1] ?? '').trim(),
        );
      for (const { what, value } of tokensIn(line)) add('secret.token', path, index + 1, what, value);
      const hidden = hiddenCharacterIn(line);
      if (hidden) add('agent.hidden-text', path, index + 1, hidden, line);
    }
    if (MCP_FILES.includes(path) || MCP_NAME.test(path)) scanMcp(path, text);
  }
  for (const path of mcpOnly) {
    const { bytes, skip } = await readProjectFile(root, path, { maxBytes: MAX_FILE_BYTES });
    if (bytes) scanMcp(path, bytes.toString('utf8'));
    else if (skip) skipped.push(path + ' (' + skip + ')');
  }
  return { findings, skipped };
}
