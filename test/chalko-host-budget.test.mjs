import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeTranscriptUsageSince, hostUsageSince, roundBudget } from '../scripts/chalko/host-usage.mjs';
import { recoverCodexSessionUsage } from '../scripts/chalko/codex-session-usage.mjs';
import { parseGateArguments, gatePolicy } from '../scripts/chalko/gate-protocol.mjs';
import { gateHookCommand, parseInstallArguments } from '../scripts/chalko/hooks.mjs';
import { budgetLine } from '../scripts/chalko/gate-report.mjs';

// Synthetic session logs only (observed Claude transcript and Codex rollout shapes); no provider runs.
const T0 = Date.parse('2026-12-04T10:00:00.000Z');
const iso = ms => new Date(T0 + ms).toISOString();
const reply = (id, ms, input, read, write, output) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: iso(ms),
    message: {
      id,
      role: 'assistant',
      usage: {
        input_tokens: input,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write,
        output_tokens: output,
      },
    },
  });
const folder = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko host usage '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('Claude transcript: replies after the request start count once per message id; earlier replies do not', async t => {
  const dir = await folder(t),
    file = join(dir, 's.jsonl');
  await writeFile(
    file,
    [
      reply('m0', -5000, 900, 0, 0, 100), // before the request
      JSON.stringify({ type: 'user', timestamp: iso(1), message: { role: 'user', content: 'fix it' } }),
      reply('m1', 1000, 10, 50_000, 2_000, 300), // a reply split over two lines: the same id counts once
      reply('m1', 1001, 10, 50_000, 2_000, 600),
      reply('m2', 9000, 5, 60_000, 0, 400),
      '{"type":"assistant","timestamp":"2026-', // a write in progress
    ].join('\n'),
  );
  const used = await claudeTranscriptUsageSince(file, T0);
  assert.deepEqual(used, {
    status: 'measured',
    tokens: 10 + 50_000 + 2_000 + 600 + (5 + 60_000 + 400),
    replies: 2,
    source: 'claude_transcript',
  });
  await writeFile(file, [reply('m1', 1000, 10, 0, 0, 1), 'not json', reply('m2', 2000, 1, 0, 0, 1)].join('\n'));
  assert.deepEqual(await claudeTranscriptUsageSince(file, T0), {
    status: 'unavailable',
    reason: 'transcript_line_unparseable',
  });
  await writeFile(file, reply('m1', 1000, 10, null, 0, 1));
  assert.equal((await claudeTranscriptUsageSince(file, T0)).reason, 'transcript_usage_incomplete');
  assert.equal((await claudeTranscriptUsageSince('relative.jsonl', T0)).reason, 'no_transcript');
  assert.equal((await claudeTranscriptUsageSince(join(dir, 'missing.jsonl'), T0)).reason, 'transcript_unreadable');
});

test('Codex rollout: the request uses the last cumulative count minus the last one logged before it started', async t => {
  const sessions = await folder(t),
    id = '01a23b51-95fa-71a2-9023-8ac16af1d5fb',
    d = new Date(T0),
    day = join(
      sessions,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    );
  await mkdir(day, { recursive: true });
  const count = (ms, input, cached, output) =>
    JSON.stringify({
      timestamp: iso(ms),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
      },
    });
  await writeFile(
    join(day, 'rollout-2026-12-04T10-00-00-' + id + '.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', payload: { id } }),
      count(-60_000, 40_000, 30_000, 1_000), // an earlier request in the same session
      count(30_000, 160_000, 140_000, 2_500),
    ].join('\n') + '\n',
  );
  const recovered = await recoverCodexSessionUsage({
    sessionId: id,
    sessionsDir: sessions,
    startedAt: T0,
    finishedAt: T0 + 60_000,
    since: T0,
  });
  assert.equal(recovered.before.totalBudgetTokens, 41_000);
  assert.equal(recovered.usage.totalBudgetTokens, 162_500);
  const used = await hostUsageSince({
    harness: 'codex',
    sessionId: id,
    since: T0,
    now: T0 + 60_000,
    deps: { recoverCodexSessionUsage: o => recoverCodexSessionUsage({ ...o, sessionsDir: sessions }) },
  });
  assert.deepEqual(used, { status: 'measured', tokens: 121_500, source: 'codex_rollout' });
  assert.equal((await hostUsageSince({ harness: 'codex', sessionId: id })).reason, 'request_start_unknown');
  assert.equal((await hostUsageSince({ harness: 'antigravity', since: T0 })).reason, 'unsupported_harness');
});

test('round budget: the largest round so far must fit in what is left; unknown use never fits', () => {
  // The Kıyı Kavurma run: about 120k for the first round under a 150k budget; its second round then processed about 187k more.
  const first = roundBudget({ max: 150_000, used: 120_099 });
  assert.deepEqual(
    { fits: first.fits, estimate: first.estimate, remaining: first.remaining },
    { fits: false, estimate: 120_099, remaining: 29_901 },
  );
  const roomy = roundBudget({ max: 1_000_000, used: 120_099 });
  assert.equal(roomy.fits, true);
  assert.deepEqual(roomy.stops, [120_099]);
  // Later rounds are the differences between stops; the largest one is the estimate.
  const third = roundBudget({ max: 600_000, used: 430_000, previous: [100_000, 300_000] });
  assert.deepEqual(third.rounds, [100_000, 200_000, 130_000]);
  assert.equal(third.estimate, 200_000);
  assert.equal(third.fits, false);
  const unknown = roundBudget({ max: 600_000, used: null });
  assert.equal(unknown.fits, false);
  assert.match(
    budgetLine({ ...unknown, max: 600_000, unavailable: 'no_transcript' }),
    /could not be read \(no_transcript\).*not counted as zero/,
  );
  assert.match(
    budgetLine({ ...first, max: 150_000 }),
    /about 120,099 host-agent tokens .* but 29,901 of the 150,000 --max-agent-tokens budget remain \(120,099 used/,
  );
});

test('--max-agent-tokens is a Claude/Codex gate option and never reaches the Antigravity hook', () => {
  assert.equal(
    parseGateArguments(['--harness', 'codex', '--max-agent-tokens', '150000']).options.maxAgentTokens,
    150_000,
  );
  assert.equal(gatePolicy('codex', { maxAgentTokens: 150_000 }).maxAgentTokens, 150_000);
  assert.equal(gatePolicy('codex', {}).maxAgentTokens, null);
  assert.throws(() => parseGateArguments(['--harness', 'codex', '--max-agent-tokens', '0']));
  assert.throws(
    () => parseGateArguments(['--harness', 'antigravity', '--max-agent-tokens', '5']),
    /Antigravity does not report usage/,
  );
  const { options } = parseInstallArguments(['/p', '--harness', 'all', '--max-agent-tokens', '150000']);
  assert.match(gateHookCommand({ harness: 'claude', root: '/p', options }), / --max-agent-tokens 150000/);
  assert.doesNotMatch(gateHookCommand({ harness: 'antigravity', root: '/p', options }), /max-agent-tokens/);
});
