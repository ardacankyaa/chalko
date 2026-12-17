// Preloaded by every test command (node --import): each test process, and every CLI it starts, keeps Chalko's state in a fresh
// temporary folder, so a test never reads or writes the person's ~/.chalko.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// Tests build expected paths from tmpdir(), while Chalko resolves project roots to their real path. On Windows TEMP can be an 8.3
// short name (GitHub runners use C:\Users\RUNNER~1), and on macOS /var/folders is a link to /private/var, so every test process and
// child starts from the real temp folder.
try {
  const real = realpathSync.native(tmpdir());
  if (real !== tmpdir())
    for (const key of process.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR']) process.env[key] = real;
} catch {}

const parent = realpathSync(tmpdir());
const PREFIX = 'chalko-state-test-';
const ours = path => typeof path === 'string' && dirname(path) === parent && basename(path).startsWith(PREFIX);

// A CLI a test starts inherits the folder its test made, and leaves its removal to that test.
if (!ours(process.env.CHALKO_TEST_STATE_ROOT)) {
  const folder = mkdtempSync(join(parent, PREFIX));
  process.env.CHALKO_TEST_STATE_ROOT = folder;
  process.on('exit', () => {
    try {
      if (ours(folder) && realpathSync(folder) === folder)
        rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
    } catch {}
  });
}
process.env.CHALKO_STATE_DIR = join(process.env.CHALKO_TEST_STATE_ROOT, 'state');
