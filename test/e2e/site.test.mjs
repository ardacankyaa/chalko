// The product site, built as it is published, must pass Chalko's own rendered UI check with its default thresholds, at a
// desktop and two phone widths. The check presses Tab before it measures, so the skip link is part of what it sees.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUiConfig } from '../../src/checks/ui/config.mjs';
import { runUiCheck } from '../../src/checks/ui/run.mjs';
import { build, SITE_FILES } from '../../scripts/build.mjs';

const REPOSITORY = fileURLToPath(new URL('../..', import.meta.url));

test('the built product site passes the rendered UI check at 1440, 390 and 320 px', async t => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'chalko-site-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  for (const [source] of SITE_FILES) {
    await mkdir(dirname(join(project, source)), { recursive: true });
    await copyFile(join(REPOSITORY, source), join(project, source));
  }
  await build(project);
  const result = await runUiCheck(join(project, 'dist'), {
    config: parseUiConfig({
      viewports: [
        [1440, 1000],
        [390, 900],
        [320, 700],
      ],
    }),
  });
  assert.equal(result.passed, true, result.text);
  assert.equal(result.views.length, 3);
});
