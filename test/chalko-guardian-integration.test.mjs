import test from 'node:test';
import assert from 'node:assert/strict';
import { runGuardian } from '../scripts/chalko/posix-guardian.mjs';
import { isContainmentLauncherFailure } from '../scripts/runner.mjs';

// runGuardian is injectable, and launcher failures are recognized only with the guardian's stderr sentinel. Losing the sentinel
// would silently turn every POSIX containment failure into an ordinary adapter exit 125. The POSIX-only test is skipped on
// Windows, so this runs the guardian's exit-125 paths in-process with an injected platform.

function run(argv, { ppid = 4242 } = {}) {
  let code = null,
    stderr = '';
  const result = runGuardian(argv, {
    platform: 'linux',
    getPpid: () => ppid,
    now: () => 0,
    stderr: {
      write: text => {
        stderr += text;
      },
    },
    setExitCode: value => {
      code = value;
    },
    spawnProcess: () => {
      throw Error('no child may start on an exit-125 path');
    },
  });
  return { result, code, stderr };
}

test('invalid guardian arguments exit 125 with the sentinel the runner recognizes as a launcher failure', () => {
  const out = run(['not-a-pid', 'also-bad']);
  assert.equal(out.result, null);
  assert.equal(out.code, 125);
  assert.equal(out.stderr.trim(), 'CHALKO POSIX process containment unavailable.');
  assert.equal(
    isContainmentLauncherFailure(out.code, '', out.stderr, false, 'linux'),
    true,
    'without the sentinel the runner reads exit 125 as the adapter own result',
  );
});

test('a guardian not started by its owner exits 125 with the same sentinel', () => {
  const out = run(['4242', String(Date.now() + 60000), 'node'], { ppid: 1 });
  assert.equal(out.code, 125);
  assert.equal(isContainmentLauncherFailure(out.code, '', out.stderr, false, 'linux'), true);
});

test('a guardian past its deadline exits 124 without claiming a containment failure', () => {
  let code = null,
    stderr = '';
  runGuardian(['4242', '1000', 'node'], {
    platform: 'linux',
    getPpid: () => 4242,
    now: () => 2000,
    stderr: {
      write: text => {
        stderr += text;
      },
    },
    setExitCode: value => {
      code = value;
    },
  });
  assert.equal(code, 124);
  assert.equal(stderr, '');
});
