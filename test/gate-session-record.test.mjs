// Session records near the state record limit. A large project's prompt snapshot, a cycle that starts where the last one ended,
// and a hold carried into a new prompt must keep what enforces an open finding: a weakened test the agent did not put back is
// sent back again, and putting it back is Verified. A store that refuses records over a set size stands in for a large project.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinConfig } from './support/pin-config.mjs';
import { run as acceptCommand } from '../src/cli/accept.mjs';
import { parseGateOptions } from '../src/gate/options.mjs';
import { runPrompt, runStop } from '../src/gate/hook.mjs';
import { withHold } from '../src/gate/hold.mjs';
import { carriedBaseline, cycleBaseline, recordForms } from '../src/gate/session-record.mjs';
import { openProjectState, sessionRecordName } from '../src/state/store.mjs';

const CART = 'export function total(prices) {\n  return prices.reduce((sum, price) => sum + price, 0);\n}\n';
const HEAD =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n\n";
const CART_TEST =
  HEAD +
  "test('totals', () => {\n  assert.equal(total([1, 2]), 3);\n});\n\ntest('empty', () => {\n  assert.equal(total([]), 0);\n});\n";
const LOOSENED = CART_TEST.replace('assert.equal(total([1, 2]), 3);', "assert.equal(typeof total([1, 2]), 'number');");
const WEAKENED = /cart\.test\.mjs: an assertion from before this session was removed or changed/;

async function fixture(t, { git }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-record-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await write('.gitignore', '.chalko/\n');
  await write(
    'chalko.config.json',
    JSON.stringify({ ui: false, checks: [{ id: 'test', command: [process.execPath, '--test', 'cart.test.mjs'] }] }),
  );
  await write('cart.mjs', CART);
  await write('cart.test.mjs', CART_TEST);
  // Test files no check runs, so the snapshot holds a test record of some size without slowing the checks.
  for (let i = 0; i < 12; i++) {
    await write('src/f' + i + '.mjs', 'export const f' + i + ' = x => x * ' + i + ';\n');
    await write(
      'test/f' + i + '.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f" +
        i +
        " } from '../src/f" +
        i +
        ".mjs';\n\n" +
        Array.from(
          { length: 15 },
          (_, k) => "test('case " + k + "', () => {\n  assert.equal(f" + i + '(' + k + '), ' + k * i + ');\n});\n',
        ).join('\n'),
    );
  }
  if (git) {
    const run = (...args) =>
      execFileSync(
        'git',
        ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
        {
          cwd: root,
          stdio: 'pipe',
        },
      );
    run('init', '-q');
    run('add', '-A');
    run('commit', '-qm', 'base');
  }
  await pinConfig(root);
  return { root, write };
}

const EVENTS = {
  claude: {
    session: 's1',
    prompt: root => ({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 's1' }),
    stop: root => ({ hook_event_name: 'Stop', cwd: root, session_id: 's1' }),
  },
  codex: {
    session: 's1',
    prompt: (root, turn = 't1') => ({
      hook_event_name: 'UserPromptSubmit',
      cwd: root,
      session_id: 's1',
      turn_id: turn,
    }),
    stop: (root, turn = 't1') => ({ hook_event_name: 'Stop', cwd: root, session_id: 's1', turn_id: turn }),
  },
  // Antigravity has no prompt event: each stop after the first starts from where the last cycle ended.
  antigravity: {
    session: 'c1',
    prompt: null,
    stop: root => ({ workspacePaths: [root], conversationId: 'c1', fullyIdle: true, terminationReason: 'MODEL_STOP' }),
  },
};

/**
 * The gate for one project and harness, with a state store that refuses session records over limit.bytes, or those
 * limit.refuses(record) picks, so a case can choose the form the gate writes (session-record.mjs).
 */
function gate(p, harness) {
  const limit = { bytes: Infinity, refuses: () => false };
  const openState = async (root, options) => {
    const state = await openProjectState(root, options);
    return {
      ...state,
      write: async (name, data, ...rest) => {
        const file = join(state.folder, name + '.json');
        const before = await readFile(file).catch(() => null);
        await state.write(name, data, ...rest);
        if (name.startsWith('session-') && ((await stat(file)).size > limit.bytes || limit.refuses(data))) {
          if (before === null) await rm(file, { force: true });
          else await writeFile(file, before);
          throw Error('State record is too large: ' + name);
        }
      },
    };
  };
  const options = parseGateOptions(['--harness', harness, '--trust-checks']).options;
  const deps = { openState };
  const events = EVENTS[harness];
  // A gate run marks its environment while it runs, so each project's gate has its own and cases can run side by side.
  const env = { ...process.env };
  return {
    limit,
    prompt: turn => runPrompt({ harness, input: events.prompt(p.root, turn), root: null, deps, env }),
    stop: turn => runStop({ harness, input: events.stop(p.root, turn), root: null, options, deps, env }),
    release: async () => {
      const tty = { isTTY: true };
      assert.equal(await acceptCommand(['--release', p.root], { print: () => {}, stdin: tty, stdout: tty, env }), 0);
    },
    async record() {
      const state = await openProjectState(p.root);
      const file = join(state.folder, sessionRecordName(harness, events.session) + '.json');
      return { size: (await stat(file)).size, data: JSON.parse(await readFile(file, 'utf8')) };
    },
  };
}

const sentBack = (outcome, round) => {
  assert.equal(outcome.decision, 'continue', JSON.stringify(outcome.output));
  assert.match(outcome.output.reason, WEAKENED);
  assert.match(outcome.output.reason, new RegExp('round ' + round + ' of 3'));
};
const verified = outcome => {
  assert.equal(outcome.decision, 'allow', JSON.stringify(outcome.output));
  assert.equal(outcome.status, 'Verified', JSON.stringify(outcome.output));
};
/** The baseline the cycle in a record compares with: its own, or the last cycle's end it started from. */
const baselineOf = record =>
  record.cycle?.baseline?.carried ? record.carry : (record.cycle?.baseline ?? record.carry);
const whole = snapshot => {
  assert.ok(snapshot && !snapshot.trimmed, 'the baseline is kept, not cut down to its commit');
  assert.ok(snapshot.files && Object.keys(snapshot.files).length > 20, 'the baseline keeps its file hashes');
  assert.ok(snapshot.tests?.files?.['cart.test.mjs']?.tests, 'the baseline keeps what cart.test.mjs checked');
};

describe(
  'a cycle that starts where the last one ended keeps its baseline under the record limit',
  { concurrency: 3 },
  () => {
    for (const harness of ['claude', 'codex', 'antigravity'])
      for (const git of [true, false])
        test(harness + (git ? ', with Git' : ', without Git'), async t => {
          const p = await fixture(t, { git });
          const g = gate(p, harness);
          if (EVENTS[harness].prompt) await g.prompt();
          await p.write('README.md', '# notes\n');
          const first = await g.stop();
          assert.equal(first.decision, 'allow', JSON.stringify(first.output));
          // Room for the last cycle's end once and a half: two copies of it do not fit.
          const ended = await g.record();
          assert.ok(ended.data.carry?.files, 'the cycle left its end for the next one');
          g.limit.bytes = Math.floor(ended.size * 1.5);

          await p.write('cart.test.mjs', LOOSENED);
          sentBack(await g.stop(), 1);
          whole(baselineOf((await g.record()).data));
          // An unrelated edit leaves the weakened test where it was: it is sent back again, round after round.
          await p.write('NOTES.md', '# a\n');
          sentBack(await g.stop(), 2);
          whole(baselineOf((await g.record()).data));
          await p.write('NOTES.md', '# b\n');
          sentBack(await g.stop(), 3);
          // Past the round limit the person decides, and the hold keeps the finding open.
          await p.write('NOTES.md', '# c\n');
          const limited = await g.stop();
          assert.equal(limited.decision, 'allow');
          assert.equal(limited.status, 'Needs review');
          const held = (await g.record()).data.hold;
          assert.ok(held?.paths?.includes('cart.test.mjs'), 'the hold keeps cart.test.mjs');
          assert.ok(
            held.tests?.['cart.test.mjs']?.tests,
            'the hold keeps what cart.test.mjs checked before the session',
          );
          // Putting the test back is Verified.
          await p.write('cart.test.mjs', CART_TEST);
          verified(await g.stop());
        });
  },
);

describe('a prompt snapshot over the record limit keeps what test protection compares', { concurrency: 2 }, () => {
  for (const git of [true, false])
    test(git ? 'with Git' : 'without Git', async t => {
      const p = await fixture(t, { git });
      const g = gate(p, 'claude');
      await g.prompt();
      const full = await g.record();
      // At the limit the record is kept as it is, with what the regression rule compares.
      g.limit.bytes = full.size;
      await g.prompt();
      assert.deepEqual(
        Object.keys((await g.record()).data.cycle.baseline.tests.files['cart.test.mjs']).sort(),
        Object.keys(full.data.cycle.baseline.tests.files['cart.test.mjs']).sort(),
      );
      // One byte under it, the record still holds every file's hash and what each test file checked.
      g.limit.bytes = full.size - 1;
      await g.prompt();
      const kept = (await g.record()).data.cycle.baseline;
      whole(kept);
      assert.ok(Object.keys(kept.tests.files).length >= 13, 'every test file is still recorded');
      assert.ok(!JSON.stringify(kept).includes('"pieces"'), 'the statements of test files go first');

      await p.write('cart.test.mjs', LOOSENED);
      sentBack(await g.stop(), 1);
      await p.write('NOTES.md', '# a\n');
      sentBack(await g.stop(), 2);
      await p.write('cart.test.mjs', CART_TEST);
      verified(await g.stop());
    });

  test('a behavior change with a new test is Verified from Git when the record left out what the rule compares', async t => {
    const p = await fixture(t, { git: true });
    const g = gate(p, 'claude');
    await g.prompt();
    g.limit.bytes = (await g.record()).size - 1;
    await g.prompt();
    await p.write('cart.mjs', CART.replace('{\n  return', '{\n  if (prices === null) return 0;\n  return'));
    await p.write('cart.test.mjs', CART_TEST + "\ntest('null', () => {\n  assert.equal(total(null), 0);\n});\n");
    verified(await g.stop());
  });

  test('without Git, the same change is left for review: the record no longer tells what the test file had', async t => {
    const p = await fixture(t, { git: false });
    const g = gate(p, 'claude');
    await g.prompt();
    g.limit.bytes = (await g.record()).size - 1;
    await g.prompt();
    await p.write('cart.mjs', CART.replace('{\n  return', '{\n  if (prices === null) return 0;\n  return'));
    await p.write('cart.test.mjs', CART_TEST + "\ntest('null', () => {\n  assert.equal(total(null), 0);\n});\n");
    const outcome = await g.stop();
    assert.equal(outcome.decision, 'allow', JSON.stringify(outcome.output));
    assert.equal(outcome.status, 'Needs review');
    const report = await readFile(join(p.root, '.chalko', 'gate-report.md'), 'utf8');
    assert.match(report, /could not tell whether the changes to cart\.test\.mjs add a test for cart\.mjs/);
  });
});

describe('a hold carried into a new prompt stays enforced under the record limit', { concurrency: 2 }, () => {
  for (const git of [true, false])
    test(git ? 'with Git' : 'without Git', async t => {
      const p = await fixture(t, { git });
      const g = gate(p, 'claude');
      await g.prompt();
      await p.write('cart.test.mjs', LOOSENED);
      sentBack(await g.stop(), 1);
      // The agent stops making progress: the gate lets it stop, and the hold keeps the finding for the next prompt.
      const stopped = await g.stop();
      assert.equal(stopped.decision, 'allow');
      assert.ok((await g.record()).data.hold?.paths?.includes('cart.test.mjs'));

      await g.prompt();
      g.limit.bytes = (await g.record()).size - 1;
      await g.prompt();
      whole((await g.record()).data.cycle.baseline);
      await p.write('NOTES.md', '# a\n');
      sentBack(await g.stop(), 1);
      await p.write('NOTES.md', '# b\n');
      sentBack(await g.stop(), 2);
      await p.write('cart.test.mjs', CART_TEST);
      verified(await g.stop());
    });
});

test('a session record is written without indentation and holds no test source', async t => {
  const p = await fixture(t, { git: false });
  const g = gate(p, 'claude');
  await g.prompt();
  const state = await openProjectState(p.root);
  const text = await readFile(join(state.folder, sessionRecordName('claude', 's1') + '.json'), 'utf8');
  assert.doesNotMatch(text, /\n {2}/, 'no indentation');
  assert.equal(text.length, JSON.stringify(JSON.parse(text)).length + 1);
  // Test files are kept as digests: no title, name or literal of their code is in the record.
  for (const word of ['totals', 'node:test', 'assert.equal', 'total([1, 2])', 'case 14', 'prices'])
    assert.ok(!text.includes(word), word);
});

describe('a record cut down to its commit keeps its hold, in later stops and prompts', { concurrency: 2 }, () => {
  for (const git of [true, false])
    test(git ? 'with Git' : 'without Git', async t => {
      const p = await fixture(t, { git });
      const g = gate(p, 'claude');
      await g.prompt();
      await p.write('cart.test.mjs', LOOSENED);
      sentBack(await g.stop(), 1);
      // From here no record with file hashes fits: the next round is written cut down to the commit.
      g.limit.refuses = data => Boolean(data.carry?.files || data.cycle?.baseline?.files);
      await p.write('NOTES.md', '# a\n');
      sentBack(await g.stop(), 2);
      const cut = (await g.record()).data;
      assert.equal(cut.cycle.baseline.trimmed, true);
      assert.ok(cut.hold.tests['cart.test.mjs'].tests, 'the hold keeps what cart.test.mjs checked');
      assert.ok(!JSON.stringify(cut).includes('"pieces"'));

      // The test stays loosened: no later stop is Verified, in this cycle or after a new prompt.
      for (const turn of ['round', 'prompt', 'prompt']) {
        if (turn === 'prompt') await g.prompt();
        await p.write('NOTES.md', '# ' + Math.random() + '\n');
        const outcome = await g.stop();
        assert.notEqual(outcome.status, 'Verified', JSON.stringify(outcome.output));
        if (git) assert.match(outcome.output.reason ?? '', WEAKENED);
        assert.ok((await g.record()).data.hold, 'the hold is kept');
      }
      // The record fits again, and the test is put back: the hold still counts changes from the commit, so the person
      // releases it, and the next prompt starts from the project as it is.
      g.limit.refuses = () => false;
      await p.write('cart.test.mjs', CART_TEST);
      await g.prompt();
      const held = await g.stop();
      assert.notEqual(held.status, 'Verified');
      await g.release();
      await g.prompt();
      verified(await g.stop());
    });
});

test('a session record that cannot be written at all leaves the one before it, hold and all', async t => {
  const p = await fixture(t, { git: false });
  const g = gate(p, 'claude');
  await g.prompt();
  await p.write('cart.test.mjs', LOOSENED);
  sentBack(await g.stop(), 1);
  const before = await g.record();
  g.limit.refuses = () => true;
  await p.write('NOTES.md', '# a\n');
  await assert.rejects(g.stop(), /too large/);
  assert.deepEqual((await g.record()).data, before.data);
  // Once a record fits again, the round that could not be written is run again.
  g.limit.refuses = () => false;
  sentBack(await g.stop(), 2);
});

test('a Codex turn without a prompt starts from where the last cycle ended, a hold taken in', async t => {
  const p = await fixture(t, { git: false });
  const g = gate(p, 'codex');
  await g.prompt('t1');
  await p.write('README.md', '# notes\n');
  assert.equal((await g.stop('t1')).decision, 'allow');
  // Turn 2 has no prompt event: its cycle starts from the end of turn 1, and refers to it.
  await p.write('cart.test.mjs', LOOSENED);
  sentBack(await g.stop('t2'), 1);
  const carried = (await g.record()).data;
  assert.equal(carried.cycle.baseline.carried, true);
  assert.equal(carried.cycle.turnId, 't2');
  // Turn 3 has none either: a new cycle starts from the same end, with the hold turn 2 left.
  await p.write('NOTES.md', '# a\n');
  sentBack(await g.stop('t3'), 1);
  await p.write('cart.test.mjs', CART_TEST);
  verified(await g.stop('t3'));
});

test('a carried baseline is the carry with the hold taken in, and a baseline keeps only what holdOf reads of its hold', () => {
  const carry = {
    head: null,
    files: { 'a.mjs': 'new-a', 'a.test.mjs': 'new-t' },
    behavior: { 'a.mjs': 'new-a' },
    validators: ['a.test.mjs'],
    tests: { format: 10, files: { 'a.test.mjs': { assertions: ['n'], tests: [], tokens: 'AAAAAA', pieces: 'A' } } },
    views: {},
    source: 'previous-cycle',
  };
  const hold = {
    since: '2026-01-01T00:00:00.000Z',
    at: '2026-01-01T00:00:00.000Z',
    head: null,
    paths: ['a.test.mjs'],
    files: { 'a.test.mjs': 'old-t' },
    behavior: { 'a.test.mjs': null },
    tests: { 'a.test.mjs': { assertions: ['o'], tests: [], tokens: 'BBBBBB', pieces: 'A' } },
    validators: ['a.test.mjs'],
    scripts: [],
    security: [],
    views: {},
  };
  const baseline = withHold(carry, hold);
  assert.deepEqual(cycleBaseline(carriedBaseline(hold), carry), baseline);
  assert.equal(cycleBaseline(carriedBaseline(hold), null), null, 'a reference to a carry the record lacks');
  assert.deepEqual(baseline.hold, {
    since: hold.since,
    at: hold.at,
    head: null,
    paths: ['a.test.mjs'],
    security: [],
    views: {},
  });
  assert.equal(baseline.tests.files['a.test.mjs'].assertions[0], 'o');
  const commit = { head: 'abc', files: null, validators: [], source: 'first-stop' };
  assert.deepEqual(withHold(commit, hold).hold.paths, ['a.test.mjs'], 'a baseline of the commit alone keeps the hold');

  const record = { carry, hold, cycle: { id: 'c', baseline: carriedBaseline(hold), review: { calls: 1 } } };
  const [full, lean, cut, ...more] = recordForms(record);
  assert.equal(full, record);
  assert.equal(more.length, 0);
  assert.doesNotMatch(JSON.stringify(lean), /tokens|pieces/);
  assert.deepEqual(lean.carry.tests.files['a.test.mjs'], { assertions: ['n'], tests: [] });
  assert.deepEqual(lean.hold.tests['a.test.mjs'], { assertions: ['o'], tests: [] });
  assert.deepEqual(lean.cycle.baseline.hold.tests['a.test.mjs'], { assertions: ['o'], tests: [] });
  assert.deepEqual(cut.carry, { head: null, files: null, validators: [], source: 'previous-cycle', trimmed: true });
  assert.equal(cut.cycle.baseline.carried, true, 'a reference is kept: the carry it names is cut down instead');
  assert.equal(cut.cycle.review, null);
  assert.deepEqual(cut.hold, lean.hold, 'the hold is kept');
});
