// Which files are tests. Most test names say so on their own: a test/, tests/, __tests__/ or spec/ folder, cart.test.mjs,
// test_cart.py, cart_test.go. Node's test runner also runs test.mjs, test-cart.mjs, cart-test.mjs and cart_test.mjs by default,
// and a module can carry such a name too, such as test-runs.mjs or test-helpers.mjs. A file with one of those names is a test,
// as the runner treats it, unless its text shows a module: it exports something, and neither imports a test framework nor calls
// test(), it(), describe() or suite() at the start of a line.
//
// A JavaScript or TypeScript file a check runs itself, as in `node scripts/test-all.mjs`, is a test only when it holds test
// code. Otherwise it is the check: a validator whatever its name, so replacing it with process.exit(0) is an edited validator,
// not a changed test.
import { readProjectFile } from '../platform/files.mjs';
import { blobAt } from '../platform/git.mjs';

const MAX_BYTES = 1024 * 1024;

/** Names that make a file a test whatever it holds. */
export const TEST_NAME =
  /(?:^|\/)(?:test|tests|__tests__|spec)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)(?:test_[^/]+|tests)\.py$|_test\.(?:go|py)$/i;
// Names Node's test runner runs by default that other files carry as well.
const NODE_TEST_NAME = /(?:^|\/)(?:test|test-[^/]+)\.[cm]?[jt]s$|[_-]test\.[cm]?[jt]s$/i;
/** Names a test can have: a file without one is never a test. */
export const TEST_FILE = new RegExp(TEST_NAME.source + '|' + NODE_TEST_NAME.source, 'i');

const EXPORTS = /^[ \t]*export\b|\bmodule\.exports\b|^[ \t]*exports\.\w+\s*=/m;
const TEST_CODE =
  /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(?\s*)['"](?:node:test|vitest|@jest\/globals|mocha|ava|tap|uvu|bun:test|@playwright\/test)['"]|^[ \t]*(?:test|it|describe|suite)(?:\.\w+)*\s*\(/m;

const SCRIPT = /\.[cm]?[jt]s$/i;

/**
 * Whether a file is a test, from its path and, for a name Node's runner shares with other files or a script a check runs, its text.
 * @param {string} path
 * @param {string | null | undefined} text the file's text; without it the name decides
 * @param {{ runByCheck?: boolean }} [context] runByCheck: a check names the file in its command or npm script
 */
export function isTestFile(path, text, { runByCheck = false } = {}) {
  const code = typeof text === 'string' && TEST_CODE.test(text);
  if (runByCheck && SCRIPT.test(path) && typeof text === 'string' && !code) return false;
  if (TEST_NAME.test(path)) return true;
  if (!NODE_TEST_NAME.test(path)) return false;
  return typeof text !== 'string' || code || !EXPORTS.test(text);
}

/**
 * The test files among paths. A file whose name alone does not decide is read; one that cannot be read is judged by its name,
 * as a deleted file is.
 * @param {string} root
 * @param {string[]} paths
 * @param {{ runByCheck?: Set<string> }} [context] runByCheck: the files checks name in their commands and npm scripts
 * @returns {Promise<Set<string>>}
 */
export async function testFiles(root, paths, { runByCheck = new Set() } = {}) {
  const found = new Set();
  for (const path of paths) {
    if (!TEST_FILE.test(path)) continue;
    const named = runByCheck.has(path);
    if (TEST_NAME.test(path) && !(named && SCRIPT.test(path))) {
      found.add(path);
      continue;
    }
    const read = await readProjectFile(root, path, { maxBytes: MAX_BYTES }).catch(() => null);
    if (read?.bytes ? isTestFile(path, read.bytes.toString('utf8'), { runByCheck: named }) : true) found.add(path);
  }
  return found;
}

/**
 * The validators among paths that are named like tests but were not tests when the session started, such as a check script
 * scripts/test-all.mjs. A validator keeps that role for the session: rewriting it as a narrower node:test file is an edited
 * validator, not a test the agent added to. A snapshot lists them; without one their text at the session's commit decides.
 * @param {string} root
 * @param {string[]} paths validators that are tests now
 * @param {{ snapshot?: string[] | null, head?: string | null, runByCheck?: Set<string> }} earlier
 * @param {(cwd: string, args: string[]) => Promise<string>} run runs Git
 * @returns {Promise<Set<string>>}
 */
export async function formerValidators(root, paths, { snapshot = null, head = null, runByCheck = new Set() }, run) {
  if (Array.isArray(snapshot)) return new Set(paths.filter(path => snapshot.includes(path)));
  const found = new Set();
  if (!head) return found;
  for (const path of paths) {
    const text = await run(root, ['show', blobAt(head, path)]).catch(() => null);
    if (text !== null && !isTestFile(path, text, { runByCheck: runByCheck.has(path) })) found.add(path);
  }
  return found;
}
