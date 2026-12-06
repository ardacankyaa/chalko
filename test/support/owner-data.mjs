import { after } from 'node:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

if (!process.env.CHALKO_OWNER_DATA_DIR) {
  const parent = realpathSync(tmpdir()),
    folder = mkdtempSync(join(parent, 'chalko-owner-test-'));
  process.env.CHALKO_OWNER_DATA_DIR = folder;
  after(async () => {
    if (dirname(folder) !== parent || !basename(folder).startsWith('chalko-owner-test-'))
      throw Error('Invalid test owner data location');
    await rm(folder, { recursive: true, force: true, maxRetries: 4 });
  });
}
