import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gateCommand, runGate } from '../scripts/chalko/gate.mjs';

async function mk(t, name = 'chalko-journey-') {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Stop-hook gate continuation asks for checks/added/fix-*.journey.json when UI check is failing or visual finding is present', async t => {
  const dir = await mk(t);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node --test' } }),
  );
  await mkdir(join(dir, 'test'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<button onclick="bad()">Save</button>\n');
  await writeFile(join(dir, 'test', 'app.test.mjs'), 'import test from "node:test"; test("ok", () => {});\n');
  // Fake failing runtime-ui check with journeys:true so continuation triggers.
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'test', command: ['node', '--test'] },
        { id: 'runtime-ui', command: ['node', '-e', 'process.exit(1)'], journeys: true },
      ],
    }),
  );
  git('add', '.');
  git('commit', '-m', 'init');

  const out = await runGate({
    harness: 'claude',
    input: { session_id: 's-jgate', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    root: dir,
    options: { trustChecks: true, checksOnly: true, requireTests: false },
    deps: { env: {} },
  });
  assert.equal(out.output.decision, 'block', JSON.stringify(out));
  assert.match(
    out.reason,
    /checks\/added\/fix-.*\.journey\.json|checks\/added\/.*\.journey\.json/,
    'Stop-hook continuation should ask for interaction journeys on UI failures: ' + out.reason,
  );
});

test('Stop-hook gate protects pre-existing journeys while allowing newly added ones and caps journeyNote slots at 8', async t => {
  const dir = await mk(t, 'chalko-journey-gate-protect-');
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node --test' } }),
  );
  await mkdir(join(dir, 'test'), { recursive: true });
  await mkdir(join(dir, 'checks', 'added'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<button>Save</button>\n');
  await writeFile(join(dir, 'test', 'app.test.mjs'), 'import test from "node:test"; test("ok", () => {});\n');
  for (let i = 0; i < 7; i++) {
    await writeFile(
      join(dir, 'checks', 'added', `pre-${i}.journey.json`),
      JSON.stringify({
        schema: 1,
        id: `pre-${i}`,
        criterion: `Pre ${i}`,
        steps: [{ action: 'assertVisible', target: { selector: 'button' }, expected: true }],
      }),
    );
  }
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'test', command: ['node', '--test'] },
        { id: 'runtime-ui', command: ['node', '-e', 'process.exit(1)'], journeys: true },
      ],
    }),
  );
  git('add', '.');
  git('commit', '-m', 'init');

  // Capture UserPromptSubmit baseline before edits.
  await gateCommand(['--harness', 'claude', '--root', dir, '--capture-baseline'], {
    stdin: Readable.from([JSON.stringify({ session_id: 's-jprot', cwd: dir, hook_event_name: 'UserPromptSubmit' })]),
    deps: { env: {} },
  });

  // Adding 1 new journey (8th slot) while runtime-ui fails is allowed and continuation respects remaining room = 0.
  await writeFile(
    join(dir, 'checks', 'added', 'new-8.journey.json'),
    JSON.stringify({
      schema: 1,
      id: 'new-8',
      criterion: 'Added 8th journey',
      steps: [{ action: 'assertVisible', target: { selector: 'button' }, expected: true }],
    }),
  );
  const addOut = await runGate({
    harness: 'claude',
    input: { session_id: 's-jprot', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    root: dir,
    options: { trustChecks: true, checksOnly: true, requireTests: false },
    deps: { env: {} },
  });
  assert.equal(addOut.output.decision, 'block');
  assert.doesNotMatch(addOut.reason, /Protected validation file/);
  assert.doesNotMatch(
    addOut.reason,
    /UI interaction journeys \(8\/8 used/,
    'Must not ask for more journeys once 8/8 slots are full',
  );

  // Weakening a pre-existing journey inside the session must trigger protected validation failure.
  await writeFile(
    join(dir, 'checks', 'added', 'pre-0.journey.json'),
    JSON.stringify({
      schema: 1,
      id: 'pre-0',
      criterion: 'Weakened',
      steps: [{ action: 'assertVisible', target: { selector: 'body' }, expected: true }],
    }),
  );
  const tamperOut = await runGate({
    harness: 'claude',
    input: { session_id: 's-jprot', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    root: dir,
    options: { trustChecks: true, checksOnly: true, requireTests: false },
    deps: { env: {} },
  });
  assert.match(
    tamperOut.reason,
    /changed the protected validation file checks\/added\/pre-0\.journey\.json/i,
    'Editing pre-existing journey must be flagged as validator tampering',
  );
});
