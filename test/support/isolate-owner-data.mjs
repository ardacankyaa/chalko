// Preloaded by `npm test` (node --import): every test process, and every CLI child it spawns, keeps CHALKO owner records and evidence
// keys in a test-only owner-data folder, even when a caller has configured a live owner store.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// Tests build expected paths from tmpdir(), while CHALKO resolves project roots to their real path. On Windows TEMP can be an 8.3
// short name (GitHub runners use C:UsersRUNNER~1), and on macOS /var/folders is a link to /private/var, so every test process and
// child starts from the real temp folder. Product code is tested against aliases separately.
try {
  const real = realpathSync.native(tmpdir());
  if (real !== tmpdir())
    for (const key of process.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR']) process.env[key] = real;
} catch {}
const parent = realpathSync(tmpdir()),
  prefix = 'chalko-owner-test-';
const testPath = p => typeof p === 'string' && dirname(p) === parent && basename(p).startsWith(prefix);
let inherited = null;
try {
  const path = process.env.CHALKO_TEST_OWNER_DATA_DIR;
  if (testPath(path) && realpathSync(path) === path) inherited = path;
} catch {}
if (!inherited) {
  const folder = mkdtempSync(join(parent, prefix));
  process.env.CHALKO_TEST_OWNER_DATA_DIR = folder;
  process.on('exit', () => {
    try {
      if (testPath(folder) && realpathSync(folder) === folder)
        rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
    } catch {}
  });
}
process.env.CHALKO_OWNER_DATA_DIR = process.env.CHALKO_TEST_OWNER_DATA_DIR;
process.env.CHALKO_STATE_DIR = join(process.env.CHALKO_TEST_OWNER_DATA_DIR, 'state');
// A faked Codex call that times out with a session ID makes the harness look for that session's usage log under CODEX_HOME/sessions
// (codex-session-usage.mjs). Tests never read the real ~/.codex: they inject a folder or find nothing in this empty test-only home.
process.env.CODEX_HOME = join(process.env.CHALKO_TEST_OWNER_DATA_DIR, 'codex-home');
