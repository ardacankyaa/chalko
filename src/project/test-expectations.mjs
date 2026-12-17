// What the tests that existed before a session check, so an edit that removes or loosens it is seen. Test files are not
// validators (an agent must add and update tests to meet the regression rule), but turning an existing `20` into `4` makes a
// wrong product pass. The rule is textual and works across languages: an assertion is a statement that starts with a common
// assertion call, read up to its closing bracket, compared with whitespace and trailing commas removed, so reformatting is
// not a change. Comments are removed first, so a note added beside an assertion or about test.skip changes nothing. Skip markers
// are counted too, since skipping a test hides every assertion in it.
import { createHash } from 'node:crypto';
import { readProjectFile } from '../platform/files.mjs';
import { deletedSince, git } from '../platform/git.mjs';
import { TEST_FILE } from './regression.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_STATEMENT_LINES = 30;

// assert(…), assert.equal(…), assertEquals(…), Assert.AreEqual(…), assert_eq!(…), Python's and Ruby's bare assert, expect(…),
// self.assertX(…), $this->assertX(…), ava's t.is(…), testify's require.X(…), chai's .should.
// An import of an assertion library is not an assertion, and one in a comment is not there: commenting it out removes it. A
// line that starts with * is the inside of a block comment whose opening was cut off.
const IMPORT = /^\s*(?:import|export|from|use|using)\b/;
const CONTINUATION = /^\s*\*/;
const ASSERTION =
  /(?<![\w$.])(?:assert\w*(?:!|\s*[(.]|\s+[^\s=:,;)}\]])|expect\s*\(|(?:self|this)\.assert\w*\s*\(|\$this->assert\w*\s*\(|t\.(?:is|not|deepEqual|notDeepEqual|true|false|truthy|falsy|throws|throwsAsync|like|regex)\s*\(|require\.[A-Z]\w*\s*\()|\.should\b/i;
// test.skip, it.todo, describe.only (which skips the others), xit(…), { skip: true }, pytest and unittest skips, JUnit
// @Disabled/@Ignore, Go's t.Skip, Rust's #[ignore].
const SKIP =
  /\b(?:it|test|describe|context|suite)\.(?:skip|todo|only)\b|(?<![\w$.])x(?:it|describe|test)\s*\(|\bskip\s*:\s*(?:true|['"`])|@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip|\bpytest\.skip\s*\(|@(?:Ignore|Disabled)\b|\bt\.Skip(?:Now|f)?\s*\(|#\[ignore\]/g;

const digest = statement => createHash('sha256').update(statement).digest('hex').slice(0, 16);

/** Bracket depth change of one line, ignoring brackets inside quotes. */
function depthOf(line) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
  }
  return depth;
}

// Which comments a file's language has. # starts one in Python, Ruby and shell, and -- in Lua, SQL and Haskell; there // is not
// a comment (it is floor division in Python and Lua). PHP has both // and #. The C family, and any other file, has // and /* */.
// In every language a line that starts with # or -- is a comment, except a #[ or #![ attribute such as Rust's #[ignore].
const HASH_COMMENTS = /\.(?:py|pyi|rb|sh|bash|zsh|ps1|r|pl|pm|ex|exs|jl|nim|cr|coffee|ya?ml|toml|tcl)$/i;
const DASH_COMMENTS = /\.(?:lua|sql|hs|elm|adb|ads)$/i;

function syntaxOf(path) {
  const hashOnly = HASH_COMMENTS.test(path);
  const dash = DASH_COMMENTS.test(path);
  return { slashes: !hashOnly && !dash, hash: hashOnly || /\.php$/i.test(path), hashOnly, dash };
}

const ATTRIBUTE = /^#!?\[/;

// The text without its comments, newlines kept so line numbers stay. Quotes are followed so a comment marker in a string does
// not open one; a single or double quote ends at the line's end, since an apostrophe in an unrecognized comment is not a quote.
// Outside a string a backslash escapes the next character, as in the regular expression /https?:\/\//, which has no comment.
// With strings false, what is inside quotes is blanked too: test.skip written in a test name or a message skips nothing, while
// the quote itself stays, so { skip: 'reason' } is still a skip.
function withoutComments(text, path, { strings = true } = {}) {
  const { slashes, hash, hashOnly, dash } = syntaxOf(path);
  const lineStart = i => /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i));
  const lineComment = i => {
    const ch = text[i];
    if (ch === '/') return slashes && text[i + 1] === '/';
    if (ch === '#') {
      if (hashOnly) return true;
      if (ATTRIBUTE.test(text.slice(i, i + 3))) return false;
      return lineStart(i) || (hash && (i === 0 || /\s/.test(text[i - 1])));
    }
    if (ch === '-') return text[i + 1] === '-' && (dash || lineStart(i));
    return false;
  };
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      const kept = c => (strings || c === '\n' ? c : ' ');
      if (ch === '\\' && i + 1 < text.length) out += kept(ch) + kept(text[++i]);
      else if (ch === quote || (ch === '\n' && quote !== '`')) {
        out += ch;
        quote = null;
      } else out += kept(ch);
    } else if (ch === '\\' && i + 1 < text.length) out += ch + text[++i];
    else if (slashes && ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop - 1;
    } else if (lineComment(i)) {
      const end = text.indexOf('\n', i);
      i = (end < 0 ? text.length : end) - 1;
    } else {
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      out += ch;
    }
  }
  return out;
}

const normalize = statement =>
  statement
    .replace(/\s+/g, '')
    .replace(/,([)\]}])/g, '$1')
    .replace(/;+$/, '');

/**
 * The assertion statements of a test file, normalized, in order and with repeats, and its number of skip markers.
 * @param {string} text
 * @param {string} [path] the file's path, whose extension says which comments its language has
 * @returns {{ assertions: string[], skips: number }}
 */
export function expectationsOf(text, path = '') {
  const lines = withoutComments(text, path).split(/\r?\n/);
  const assertions = [];
  for (let i = 0; i < lines.length; i++) {
    const match = ASSERTION.exec(lines[i]);
    if (!match || IMPORT.test(lines[i]) || CONTINUATION.test(lines[i].slice(0, match.index))) continue;
    const parts = [lines[i].slice(match.index)];
    let depth = depthOf(parts[0]);
    while (depth > 0 && parts.length < MAX_STATEMENT_LINES && i + 1 < lines.length) {
      parts.push(lines[++i]);
      depth += depthOf(lines[i]);
    }
    assertions.push(normalize(parts.join('\n')));
  }
  return { assertions, skips: (withoutComments(text, path, { strings: false }).match(SKIP) ?? []).length };
}

/** What is kept of a test file between evaluations: digests, so the record stays small. */
const recorded = (text, path) => {
  const { assertions, skips } = expectationsOf(text, path);
  return { assertions: assertions.map(digest), skips };
};

/**
 * The expectations of every test file in the inventory, as the baseline a later evaluation compares with. Files past the size
 * limits are left out and listed by count; a later evaluation reads those from Git instead.
 * @param {string} root
 * @param {{ files?: string[] }} manifest
 * @returns {Promise<{ files: Record<string, { assertions: string[], skips: number }>, unrecorded: number }>}
 */
export async function recordTestExpectations(root, manifest) {
  const files = {};
  let unrecorded = 0;
  let budget = MAX_TOTAL_BYTES;
  for (const path of (manifest.files ?? []).filter(path => TEST_FILE.test(path))) {
    const read = budget > 0 ? await readProjectFile(root, path, { maxBytes: Math.min(MAX_FILE_BYTES, budget) }) : null;
    if (!read?.bytes) {
      unrecorded++;
      continue;
    }
    budget -= read.bytes.length;
    files[path] = recorded(read.bytes.toString('utf8'), path);
  }
  return { files, unrecorded };
}

/**
 * Test files that existed before the session and now check less: an assertion removed or changed, a test newly skipped, or the
 * file deleted with its assertions not moved to another test file.
 * @param {string} root
 * @param {{ baseline: Record<string, any> | null, hashes: Record<string, string>, changed: string[] | null }} state hashes are the
 *   current file hashes, changed the paths changed in the session (null when unknown)
 * @param {(cwd: string, args: string[]) => Promise<string>} [run] runs Git
 * @returns {Promise<{ weakened: { file: string, removed: number, skipped: number, deleted: boolean }[], unread: string[] }>}
 *   unread names files whose earlier version could not be read
 */
export async function weakenedTests(root, { baseline, hashes, changed }, run = git) {
  const head = baseline?.head ?? null;
  const record = baseline?.tests?.files ?? null;
  let candidates = [];
  if (baseline?.files)
    candidates = Object.keys(baseline.files).filter(
      path => TEST_FILE.test(path) && baseline.files[path] !== hashes[path],
    );
  else if (head && changed) {
    const deleted = await deletedSince(root, head, run).catch(() => []);
    candidates = [...new Set([...changed, ...deleted])].filter(path => TEST_FILE.test(path));
  }
  if (!candidates.length) return { weakened: [], unread: [] };

  const unread = [];
  const before = new Map();
  for (const path of candidates) {
    if (record?.[path]) before.set(path, record[path]);
    else if (head) {
      // Not in the record (or no record): the version at the session's commit, if the file was there.
      const text = await run(root, ['show', head + ':' + path]).catch(() => null);
      if (text !== null) before.set(path, recorded(text, path));
      else if (record && baseline?.tests?.unrecorded) unread.push(path);
    } else unread.push(path);
  }

  // An assertion moved to another changed or new test file is kept.
  const now = new Map();
  for (const path of new Set([...candidates, ...(changed ?? []).filter(path => TEST_FILE.test(path))])) {
    if (!Object.hasOwn(hashes, path)) continue;
    const read = await readProjectFile(root, path, { maxBytes: MAX_FILE_BYTES });
    if (read.bytes) now.set(path, recorded(read.bytes.toString('utf8'), path));
    else if (before.has(path)) unread.push(path);
  }

  // Assertions are counted, not just told apart: when two tests both assert the same thing, loosening or deleting one of them
  // leaves a copy behind, and that copy must not stand in for both. Each file's earlier assertions are matched against its own
  // copies first; what is left over, and every assertion of a test file not compared here, can stand in for one moved there.
  const compared = [...before].filter(([file]) => !unread.includes(file)).sort(([a], [b]) => a.localeCompare(b));
  const spare = new Map();
  const add = (map, statement, n = 1) => map.set(statement, (map.get(statement) ?? 0) + n);
  const take = (map, statement) => {
    const n = map.get(statement) ?? 0;
    if (n) map.set(statement, n - 1);
    return n > 0;
  };
  for (const [path, entry] of now)
    if (!before.has(path) || unread.includes(path)) for (const s of entry.assertions) add(spare, s);
  const missing = new Map();
  for (const [file, earlier] of compared) {
    const own = new Map();
    for (const statement of now.get(file)?.assertions ?? []) add(own, statement);
    missing.set(
      file,
      earlier.assertions.filter(statement => !take(own, statement)),
    );
    for (const [statement, n] of own) if (n) add(spare, statement, n);
  }

  const weakened = [];
  for (const [file, earlier] of compared) {
    const deleted = !Object.hasOwn(hashes, file);
    const removed = missing.get(file).filter(statement => !take(spare, statement)).length;
    const skipped = deleted ? 0 : Math.max(0, (now.get(file)?.skips ?? 0) - earlier.skips);
    if (removed || skipped) weakened.push({ file, removed, skipped, deleted });
  }
  return { weakened: weakened.sort((a, b) => a.file.localeCompare(b.file)), unread: [...new Set(unread)].sort() };
}
