import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { parseArguments, main } from '../scripts/chalko.mjs';

const CLI = join(process.cwd(), 'scripts/chalko.mjs');
const help = execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
const usage = help.slice(help.indexOf('Usage:'), help.indexOf('Commands you run:'));
const USER_HEADING = 'Commands you run:';
const HOOK_HEADING = 'Hook commands (normally invoked by the host harness):';
const GATE_OPTIONS_HEADING = '\nGate options:';
const USER_COMMANDS = [
  'init',
  'preflight',
  'audit',
  'fix',
  'resume',
  'status',
  'pause',
  'archive',
  'accept',
  'doctor',
  'scan',
  'integrity',
  'supervisor',
  'install-hooks',
  'api-bridge',
  'mcp',
];
const HOOK_COMMANDS = ['gate', 'permit', 'guard'];

// A command is accepted unless parseArguments rejects it as unknown; other errors are argument errors.
function accepted(name) {
  try {
    parseArguments([name]);
    return true;
  } catch (e) {
    return e.message !== 'Unknown command';
  }
}

test('Usage line command set equals the commands parseArguments accepts', () => {
  const fromUsage = new Set(
    [...usage.matchAll(/<([^>]+)>/g)]
      .flatMap(m => m[1].replace(/\s+/g, '').split('|'))
      .concat(usage.includes('--version') ? ['--version'] : []),
  );
  // Candidates: everything the usage lines and the help body's command entries mention.
  const body = help.slice(help.indexOf(USER_HEADING), help.indexOf(GATE_OPTIONS_HEADING));
  const fromBody = [...body.matchAll(/^ {2}(--version|[a-z][a-z-]*)\b/gm)].map(m => m[1]);
  const acceptedSet = new Set([...fromUsage, ...fromBody].filter(accepted));
  assert.deepEqual([...fromUsage].sort(), [...acceptedSet].sort());
  assert.ok(fromUsage.has('guard'));
  assert.ok(!accepted('bogus-command'));
});

test('hook commands sit under their own heading, separate from user commands', () => {
  const hookStart = help.indexOf(HOOK_HEADING);
  const userStart = help.indexOf(USER_HEADING);
  assert.ok(userStart >= 0 && hookStart > userStart);
  const userSection = help.slice(userStart, hookStart);
  const hookSection = help.slice(hookStart, help.indexOf(GATE_OPTIONS_HEADING));
  for (const command of HOOK_COMMANDS) {
    assert.match(hookSection, new RegExp('^ {2}' + command + ' --harness', 'm'));
    assert.doesNotMatch(userSection, new RegExp('^ {2}' + command + ' --harness', 'm'));
  }
  for (const command of USER_COMMANDS) assert.match(userSection, new RegExp('^ {2}' + command + '\\b', 'm'));
});

test('help lines stay narrow and carry no run history or dates', () => {
  for (const line of help.split('\n')) assert.ok(line.length <= 100, 'too wide: ' + line);
  assert.doesNotMatch(help, /20\d\d-\d\d-\d\d/);
});

const EXPECTED_NOTES = [
  'Antigravity CLI qualification: Windows x64, default installed Google CLI 1.5.3, and --model gemini-3.8-flash-low only; native requests are serial.',
  'Usage is unknown, so --max-tokens and dollar caps are unsupported.',
  'No effort override, image input, native writes, visual review, or custom executable is qualified. Native proposals are read-only for the host.',
  'tools: [] may retain intrinsic send_message; any observed tool attempt disqualifies.',
  'Gemini API/Vertex are separate routes with no fallback.',
  'No account binding, quota recovery, quality or token-efficiency benefit is claimed.',
];

async function doctorOutput(t, args, adapter) {
  const out = [];
  t.mock.method(console, 'log', value => out.push(String(value)));
  const inspectAgent = async () => ({ adapter, providerInvoked: false, installed: true, quota: { kind: 'unknown' } });
  assert.equal(await main(['doctor', '.', ...args], { inspectAgent }), 0);
  t.mock.restoreAll();
  return out.join('\n');
}

test('Antigravity qualification is in doctor output, not in the general help', async t => {
  assert.doesNotMatch(help, /gemini-3\.8-flash-low/);
  assert.doesNotMatch(help, /intrinsic send_message/);
  assert.match(help, /chalko doctor --agent antigravity/);

  const json = JSON.parse(await doctorOutput(t, ['--agent', 'antigravity', '--json'], 'antigravity'));
  assert.deepEqual(json.qualificationNotes, EXPECTED_NOTES);

  const text = await doctorOutput(t, ['--agent', 'antigravity', '--text'], 'antigravity');
  // Text output is wrapped at 100 columns; rejoin wrapped lines before comparing each statement.
  const unwrapped = text.replace(/\n(?!\n)/g, ' ');
  for (const note of EXPECTED_NOTES) assert.ok(unwrapped.includes(note), 'missing: ' + note);
  for (const line of text.split('\n')) assert.ok(line.length <= 100, 'too wide: ' + line);

  const codex = await doctorOutput(t, ['--agent', 'codex', '--text'], 'codex');
  assert.doesNotMatch(codex, /gemini-3/);
});
