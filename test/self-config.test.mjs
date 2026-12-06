import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, rm, readFile, writeFile, mkdir, link, readdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selfReviewConfig } from '../scripts/lib/self-config.mjs';
import { createLocalController } from '../scripts/lib/local-controller.mjs';
import { saveState } from '../scripts/runner.mjs';
import { createRun, nextJob, claimJob, applyResult } from '../src/engine.mjs';

const baseUrl = 'http://127.0.0.1:4173/';
const inspector = { inspect: async () => ({ findings: [] }), close: async () => {} };
const openPanel = (root, checkpoint) =>
  createLocalController({
    config: selfReviewConfig(root, baseUrl),
    legacyConfig: selfReviewConfig(root, baseUrl, { legacy: true }),
    checkpoint,
    inspector,
  });

// The review scope as saved before the pages were renamed, kept literally so a rename cannot silently rewrite it.
function previousScope(root) {
  const areas = [];
  for (const [language, width, height, device] of [
    ['en', 1440, 1100, 'desktop'],
    ['tr', 390, 844, 'mobile'],
  ])
    for (const page of ['overview', 'coverage', 'findings', 'memory', 'setup', 'skills', 'research', 'github'])
      areas.push({
        id: page + '-' + device,
        label: page + ' · ' + device + ' · ' + language,
        path: '/#' + page,
        language,
        role: 'Local developer',
        viewport: { width, height },
        state: 'Connected project baseline',
        risk: ['setup', 'github'].includes(page) ? 'medium' : 'low',
        acceptance: [
          'Page and its heading render without browser errors.',
          'Visible inputs have accessible labels.',
          'Document fits the declared viewport.',
          'The local connection identifies the configured project.',
        ],
      });
  return {
    mode: 'adapter',
    project: { root: root.replaceAll('\\', '/'), baseUrl },
    goal: 'Review the connected CHALKO project across all eight pages, English desktop and Turkish mobile. Complete discovery before confirming findings. The coding harness handles authorized changes and deeper review.',
    areas,
    policy: { cleanPasses: 2, maxPasses: 4, maxCalls: 160, maxRepairAttempts: 2, autoRepair: false },
  };
}

async function withRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-selfconfig-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('the panel review covers every page under its current name, including repository verification', async () =>
  withRoot(async root => {
    const config = selfReviewConfig(root, baseUrl);
    const byId = Object.fromEntries(config.areas.map(a => [a.id, a]));
    assert.equal(config.areas.length, 18);
    assert.equal(byId['memory-desktop'].path, '/#decisions');
    assert.equal(byId['memory-desktop'].label, 'decisions · desktop · en');
    assert.equal(byId['research-mobile'].path, '/#help');
    assert.equal(byId['research-mobile'].label, 'help · mobile · tr');
    assert.equal(byId['github-desktop'].path, '/#snapshots');
    assert.equal(byId['github-desktop'].risk, 'medium');
    assert.equal(byId['setup-mobile'].risk, 'medium');
    assert.equal(byId['skills-desktop'].risk, 'low');
    assert.equal(byId['verification-desktop'].path, '/#verification');
    assert.equal(byId['verification-desktop'].language, 'en');
    assert.equal(byId['verification-mobile'].language, 'tr');
    assert.equal(byId['verification-mobile'].viewport.width, 390);
    assert.ok(!config.goal.match(/\b(eight|nine|\d+) pages/), 'The goal states no page count.');
  }));

test('a checkpoint saved under the old page names keeps its scope and progress', async () =>
  withRoot(async root => {
    const old = previousScope(root);
    const run = createRun(old);
    const job = nextJob(run);
    claimJob(run, job.id);
    applyResult(run, job.id, { status: 'done', findings: [], reviewedAreas: [old.areas[0].id] });
    const doneBefore = run.jobs.filter(j => j.status === 'done').length;
    assert.ok(doneBefore > 0, 'The fixture has saved progress.');
    await saveState(join(root, '.chalko/live/review.state.json'), run);

    const controller = await openPanel(root, join(root, '.chalko/live/review.state.json'));
    try {
      const state = controller.snapshot().state;
      assert.equal(state.runId, run.runId);
      assert.equal(state.jobs.filter(j => j.status === 'done').length, doneBefore);
      assert.deepEqual(state.areas, old.areas, 'A saved active scope is offered unchanged.');
      assert.equal(state.goal, old.goal);
    } finally {
      await controller.close();
    }
  }));

test('a project without a saved review, or with a different saved scope, gets the current page set', async () =>
  withRoot(async root => {
    const custom = createRun({ ...previousScope(root), areas: [{ id: 'home', label: 'Home', path: '/#overview' }] });
    await saveState(join(root, '.chalko/live/review.state.json'), custom);
    assert.equal(selfReviewConfig(root, baseUrl).areas.length, 18);
  }));

test('a finished old-scope checkpoint is archived and the project moves to the current scope', async () =>
  withRoot(async root => {
    const old = previousScope(root);
    const run = createRun(old);
    run.status = 'complete';
    const checkpoint = join(root, '.chalko/live/review.state.json');
    await saveState(checkpoint, run);

    const previousBytes = await readFile(checkpoint);
    const controller = await openPanel(root, checkpoint);
    try {
      assert.deepEqual(await readFile(join(root, '.chalko/live/runs', run.runId + '.json')), previousBytes);
      const state = controller.snapshot().state;
      assert.notEqual(state.runId, run.runId);
      assert.equal(state.areas.length, 18);
      assert.ok(state.areas.some(a => a.id === 'verification-desktop'));
      assert.equal(JSON.parse(await readFile(checkpoint, 'utf8')).runId, state.runId);
    } finally {
      await controller.close();
    }
  }));

test('an old-scope review awaiting a decision stays on its scope and is not archived', async () =>
  withRoot(async root => {
    const run = createRun(previousScope(root));
    run.status = 'awaiting_decision';
    const checkpoint = join(root, '.chalko/live/review.state.json');
    await saveState(checkpoint, run);
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.areas.length, 16);
      assert.equal(JSON.parse(await readFile(checkpoint, 'utf8')).runId, run.runId);
      await assert.rejects(readFile(join(root, '.chalko/live/runs', run.runId + '.json'), 'utf8'), { code: 'ENOENT' });
    } finally {
      await controller.close();
    }
  }));

test('an existing archive is never overwritten; the old scope stays in place', async () =>
  withRoot(async root => {
    const run = createRun(previousScope(root));
    run.status = 'complete';
    const checkpoint = join(root, '.chalko/live/review.state.json'),
      archive = join(root, '.chalko/live/runs', run.runId + '.json');
    await saveState(checkpoint, run);
    await saveState(archive, { marker: 'earlier archive' });
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.areas.length, 16);
      assert.equal(controller.snapshot().worker.errorPath, archive, 'startup reports the archive conflict');
      await assert.rejects(controller.action('start'), /archive.*preserved/i);
      assert.equal(JSON.parse(await readFile(archive, 'utf8')).marker, 'earlier archive');
      assert.equal(JSON.parse(await readFile(checkpoint, 'utf8')).runId, run.runId);
    } finally {
      await controller.close();
    }
  }));

async function savedRun(root, patch) {
  const run = Object.assign(createRun(previousScope(root)), patch);
  const checkpoint = join(root, '.chalko/live/review.state.json');
  await saveState(checkpoint, run);
  return { run, checkpoint, archive: join(root, '.chalko/live/runs', run.runId + '.json') };
}
const exists = path =>
  readFile(path).then(
    () => true,
    () => false,
  );

test('archiving a complete old-scope review also removes an armed control intent', async () =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'complete' });
    await writeFile(checkpoint + '.control.json', JSON.stringify({ armed: true }));
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.areas.length, 18);
      assert.equal(controller.snapshot().worker.armed, false);
      assert.equal(await exists(checkpoint + '.control.json'), false);
      assert.equal(JSON.parse(await readFile(archive, 'utf8')).runId, run.runId);
    } finally {
      await controller.close();
    }
  }));

for (const status of ['partial', 'failed', 'awaiting_decision'])
  test('an old-scope review that is ' + status + ' stays on its scope', async () =>
    withRoot(async root => {
      const { checkpoint, archive } = await savedRun(root, { status });
      const controller = await openPanel(root, checkpoint);
      try {
        assert.equal(controller.snapshot().state.areas.length, 16);
        assert.equal(await exists(checkpoint), true);
        assert.equal(await exists(archive), false);
      } finally {
        await controller.close();
      }
    }),
  );

test('a complete old-scope review with an invalid run id stays on its scope without throwing', async () =>
  withRoot(async root => {
    const { checkpoint } = await savedRun(root, { status: 'complete', runId: '../escape' });
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.areas.length, 16);
      assert.equal(await exists(checkpoint), true);
      assert.equal(await exists(join(root, '.chalko/escape.json')), false);
    } finally {
      await controller.close();
    }
  }));

test('a lock file means another server may own the checkpoint, so nothing is touched', async () =>
  withRoot(async root => {
    const { checkpoint, archive } = await savedRun(root, { status: 'complete' });
    await writeFile(checkpoint + '.control.json', JSON.stringify({ armed: true }));
    await writeFile(checkpoint + '.lock', '{}');
    await assert.rejects(openPanel(root, checkpoint), /Checkpoint is already owned/);
    assert.equal(await exists(checkpoint), true);
    assert.equal(await exists(checkpoint + '.control.json'), true);
    assert.equal(await exists(archive), false);
  }));

test('a failing archive step keeps the old scope and the checkpoint intact', async () =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'complete' });
    await mkdir(archive, { recursive: true }); // a directory already sits at the archive path
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.areas.length, 16);
      assert.equal(JSON.parse(await readFile(checkpoint, 'utf8')).runId, run.runId);
    } finally {
      await controller.close();
    }
  }));

test('a file blocking the archive directory is reported by its actual path', async () =>
  withRoot(async root => {
    const { run, checkpoint } = await savedRun(root, { status: 'complete' });
    const folder = join(root, '.chalko/live/runs');
    await writeFile(folder, 'keep this file');
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().worker.errorPath, folder);
      assert.equal(controller.snapshot().state.runId, run.runId);
      assert.equal(await readFile(folder, 'utf8'), 'keep this file');
    } finally {
      await controller.close();
    }
  }));

test('starting a new review archives a partial legacy checkpoint and uses the current scope', async () =>
  withRoot(async root => {
    const { run, checkpoint } = await savedRun(root, { status: 'partial' });
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.areas.length, 16);
      await controller.action('start');
      const state = controller.snapshot().state;
      assert.notEqual(state.runId, run.runId, 'Start begins a new run.');
      assert.equal(state.areas.length, 18);
      assert.equal(state.goal, selfReviewConfig(root, baseUrl).goal);
      assert.equal(
        JSON.parse(await readFile(join(root, '.chalko/live/runs', run.runId + '.json'), 'utf8')).status,
        'partial',
      );
    } finally {
      await controller.close();
    }
  }));

test('Start copies the original legacy checkpoint when hard links are unavailable', async t =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'partial' });
    const bytes = await readFile(checkpoint);
    const originalLink = fs.link;
    const linkAttempt = t.mock.method(fs, 'link', async (from, to) => {
      if (from === checkpoint && to === archive)
        throw Object.assign(Error('hard links unavailable'), { code: 'ENOTSUP' });
      return originalLink(from, to);
    });
    syncBuiltinESMExports();
    try {
      const controller = await openPanel(root, checkpoint);
      try {
        await controller.action('start');
        assert.notEqual(controller.snapshot().state.runId, run.runId);
        assert.equal(controller.snapshot().state.areas.length, 18);
        assert.deepEqual(await readFile(archive), bytes);
        assert.equal(linkAttempt.mock.callCount(), 1);
      } finally {
        await controller.close();
      }
    } finally {
      linkAttempt.mock.restore();
      syncBuiltinESMExports();
    }
  }));

test('a failed archive publication leaves a recoverable reservation and keeps the original checkpoint', async t =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'partial' });
    const bytes = await readFile(checkpoint);
    const originalLink = fs.link;
    const originalRename = fs.rename;
    let interrupted = false;
    const linkAttempt = t.mock.method(fs, 'link', async (from, to) => {
      if (from === checkpoint && to === archive)
        throw Object.assign(Error('hard links unavailable'), { code: 'ENOTSUP' });
      return originalLink(from, to);
    });
    const renameAttempt = t.mock.method(fs, 'rename', async (from, to) => {
      if (to === archive && !interrupted) {
        assert.deepEqual(await readFile(from), bytes, 'the archive was fully staged before publication');
        assert.equal((await readFile(archive)).length, 0, 'the final filename is only reserved');
        interrupted = true;
        throw Object.assign(Error('publication interrupted'), { code: 'EIO' });
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const first = await openPanel(root, checkpoint);
      try {
        await assert.rejects(first.action('start'), error => error.message.includes(archive));
        assert.equal(interrupted, true);
        assert.equal(first.snapshot().state.runId, run.runId);
        assert.equal(first.snapshot().worker.errorPath, archive);
        assert.deepEqual(await readFile(checkpoint), bytes);
        assert.equal((await readFile(archive)).length, 0);
        assert.deepEqual(await readdir(join(root, '.chalko/live/runs')), [run.runId + '.json']);
      } finally {
        await first.close();
      }
      const restarted = await openPanel(root, checkpoint);
      try {
        await restarted.action('start');
        assert.equal(restarted.snapshot().state.areas.length, 18);
        assert.equal(restarted.snapshot().worker.errorPath, null);
        assert.deepEqual(await readFile(archive), bytes);
      } finally {
        await restarted.close();
      }
    } finally {
      renameAttempt.mock.restore();
      linkAttempt.mock.restore();
      syncBuiltinESMExports();
    }
  }));

for (const identical of [true, false])
  test(`Start ${identical ? 'accepts an identical archive copy' : 'refuses a different archive copy'}`, async () =>
    withRoot(async root => {
      const { run, checkpoint, archive } = await savedRun(root, { status: 'partial' });
      const checkpointBytes = await readFile(checkpoint);
      // Change only whitespace to make this a byte comparison, even when the parsed checkpoints match.
      const archiveBytes = identical ? checkpointBytes : Buffer.concat([checkpointBytes, Buffer.from('\n')]);
      await mkdir(join(root, '.chalko/live/runs'));
      await writeFile(archive, archiveBytes);
      const controller = await openPanel(root, checkpoint);
      try {
        if (identical) {
          await controller.action('start');
          assert.notEqual(controller.snapshot().state.runId, run.runId);
          assert.equal(controller.snapshot().state.areas.length, 18);
        } else {
          await assert.rejects(controller.action('start'), /archive.*preserved/i);
          assert.equal(controller.snapshot().state.runId, run.runId);
          assert.deepEqual(await readFile(checkpoint), checkpointBytes);
        }
        assert.deepEqual(await readFile(archive), archiveBytes);
      } finally {
        await controller.close();
      }
    }));

test('restart completes a migration interrupted after linking the original archive', async () =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'complete' });
    await mkdir(join(root, '.chalko/live/runs'));
    await link(checkpoint, archive);
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.areas.length, 18);
      assert.equal(JSON.parse(await readFile(archive, 'utf8')).runId, run.runId);
    } finally {
      await controller.close();
    }
  }));

for (const empty of [true, false])
  test(`Start recovers an interrupted ${empty ? 'empty reservation' : 'partial archive copy'}`, async () =>
    withRoot(async root => {
      const { run, checkpoint, archive } = await savedRun(root, { status: 'partial' });
      const bytes = await readFile(checkpoint);
      const folder = join(root, '.chalko/live/runs');
      const prefix = bytes.subarray(0, empty ? 0 : 20);
      await mkdir(folder);
      await writeFile(archive, prefix);
      const controller = await openPanel(root, checkpoint);
      try {
        await controller.action('start');
        assert.notEqual(controller.snapshot().state.runId, run.runId);
        assert.equal(controller.snapshot().state.areas.length, 18);
        assert.deepEqual(await readFile(archive), bytes);
        const copies = (await readdir(folder)).filter(name => name.endsWith('.interrupted'));
        assert.equal(copies.length, 1);
        assert.deepEqual(await readFile(join(folder, copies[0])), prefix);
      } finally {
        await controller.close();
      }
    }));

test('Start reports the conflicting archive path and preserves unrelated incomplete bytes', async () =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'partial' });
    const checkpointBytes = await readFile(checkpoint);
    const conflict = '{"different archive":';
    await mkdir(join(root, '.chalko/live/runs'));
    await writeFile(archive, conflict);
    const controller = await openPanel(root, checkpoint);
    try {
      await assert.rejects(controller.action('start'), error => error.message.includes(archive));
      assert.equal(controller.snapshot().worker.errorPath, archive);
      assert.equal(controller.snapshot().state.runId, run.runId);
      assert.deepEqual(await readFile(checkpoint), checkpointBytes);
      assert.equal(await readFile(archive, 'utf8'), conflict);
    } finally {
      await controller.close();
    }
  }));

test('Start preserves a valid JSON archive that is a shorter byte prefix of the checkpoint', async () =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'partial' });
    const bytes = await readFile(checkpoint);
    await writeFile(checkpoint, Buffer.concat([bytes, Buffer.from('\n')]));
    await mkdir(join(root, '.chalko/live/runs'));
    await writeFile(archive, bytes);
    const controller = await openPanel(root, checkpoint);
    try {
      await assert.rejects(controller.action('start'), error => error.message.includes(archive));
      assert.equal(controller.snapshot().state.runId, run.runId);
      assert.deepEqual(await readFile(archive), bytes);
    } finally {
      await controller.close();
    }
  }));

test('restart keeps an interrupted partial archive usable for the next Start', async () =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'partial' });
    await mkdir(join(root, '.chalko/live/runs'));
    await link(checkpoint, archive);
    const previousBytes = await readFile(checkpoint);
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.runId, run.runId);
      assert.deepEqual(await readFile(checkpoint), previousBytes);
      await controller.action('start');
      assert.equal(controller.snapshot().state.areas.length, 18);
      assert.deepEqual(await readFile(archive), previousBytes);
    } finally {
      await controller.close();
    }
  }));

test('a completed legacy review remains visible if the saved control intent cannot be cleared', async () =>
  withRoot(async root => {
    const { run, checkpoint, archive } = await savedRun(root, { status: 'complete' });
    const intent = checkpoint + '.control.json';
    await mkdir(intent);
    const previousBytes = await readFile(checkpoint);
    const controller = await openPanel(root, checkpoint);
    try {
      assert.equal(controller.snapshot().state.runId, run.runId);
      assert.equal(controller.snapshot().worker.armed, false);
      await assert.rejects(controller.action('start'), /archive.*preserved/i);
      assert.deepEqual(await readFile(checkpoint), previousBytes);
      assert.deepEqual(await readFile(archive), previousBytes);
    } finally {
      await controller.close();
    }
    await rm(intent, { recursive: true });
    const restarted = await openPanel(root, checkpoint);
    try {
      assert.equal(restarted.snapshot().state.areas.length, 18);
    } finally {
      await restarted.close();
    }
  }));
