import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTask,
  loadTask,
  runTask,
  saveTask,
  statusReport,
  verifiedLiveReset,
} from '../scripts/chalko/harness.mjs';
import { hash } from '../scripts/chalko/evidence.mjs';
import { ANTIGRAVITY_CAPABILITIES } from '../scripts/chalko/antigravity.mjs';
// The status report separates current adapter protocol capability from live-account qualification and records
// where each quota episode came from. A synthetic episode is never reported as a verified live reset.
async function fixture(t, options = { adapter: 'codex', concurrency: 1, maxAgentCalls: 20 }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-quota-provenance-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.mjs'), 'export const value=42;\n');
  return { root, state: await createTask(root, 'audit', options) };
}
const paths = o => JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
const review = async o => ({
  status: 'completed',
  providerInvoked: true,
  usage: { inputTokens: 4, outputTokens: 2 },
  exitCode: 0,
  text: JSON.stringify({ findings: [], reviewedFiles: paths(o), summary: 'Fixture' }),
});
const elapse = async (root, state) => {
  state.retryAt = new Date(Date.now() - 1000).toISOString();
  for (const e of state.quotaEpisodes ?? []) if (e.outcome === undefined) e.retryAt = state.retryAt;
  await saveTask(state);
  return loadTask(root);
};

test('the report states automatic quota recovery support with protocol and qualification kept separate', async t => {
  const codex = await fixture(t);
  const supported = (await statusReport(codex.state)).quotaRecovery;
  assert.equal(supported.adapter, 'codex');
  assert.equal(supported.automatic, true);
  assert.equal(supported.typedResetContract, true);
  assert.equal(supported.accessChecks, true);
  const antigravity = await fixture(t, { adapter: 'antigravity', checksOnly: true });
  const unsupported = (await statusReport(antigravity.state)).quotaRecovery;
  assert.equal(unsupported.adapter, 'antigravity');
  assert.equal(unsupported.automatic, false);
  assert.equal(unsupported.typedResetContract, ANTIGRAVITY_CAPABILITIES.quota.typedResetContract);
  assert.equal(unsupported.verifiedLive, ANTIGRAVITY_CAPABILITIES.quota.verifiedLive);
  assert.match(unsupported.reason, /no typed reset/i);
});
test('each quota episode records its source, and a synthetic one is never a verified live reset', async t => {
  let { root, state } = await fixture(t);
  let call = 0;
  const later = () => new Date(Date.now() + 60000).toISOString();
  const results = [
    // 1. A typed provider event, as the adapter's classifier reports it, with a reset time; the next call completes.
    () => ({
      status: 'quota',
      providerInvoked: true,
      reason: 'rate_limit',
      retryAt: later(),
      quotaEvidence: { kind: 'quota', reason: 'rate_limit', source: 'claude_stream' },
      usage: null,
      text: '',
    }),
    review,
    // 2. A rejection without a reset time: an access check, followed by another rejection.
    () => ({ status: 'quota', providerInvoked: true, reason: 'usage_limit_reached', usage: null, text: '' }),
    // 3. A test-injected quota with a reset time, from typed-looking evidence; the next call completes.
    () => ({
      status: 'quota',
      providerInvoked: false,
      reason: 'usage_limit_reached',
      quotaSource: 'synthetic',
      retryAt: later(),
      quotaEvidence: { kind: 'quota', source: 'codex_app_server' },
      usage: null,
      text: '',
    }),
  ];
  const invokeAgent = async o => (call < results.length ? results[call++](o) : review(o));
  for (let i = 0; i < 4 && state.status !== 'verified'; i++) {
    await runTask(state, { invokeAgent });
    if (state.status === 'waiting_limit') state = await elapse(root, state);
  }
  assert.equal(call, results.length);
  assert.notEqual(state.status, 'waiting_limit');
  const report = await statusReport(state),
    episodes = report.quotaEpisodes;
  assert.deepEqual(
    episodes.map(e => e.source),
    ['synthetic', 'synthetic', 'synthetic'],
  );
  assert.equal(episodes[0].evidenceSource, 'claude_stream');
  assert.equal(episodes[0].wait, 'provider');
  assert.equal(episodes[1].wait, 'recheck');
  assert.equal(episodes[2].evidenceSource, 'codex_app_server');
  assert.ok(episodes.every(e => e.adapter === 'codex' && typeof e.job === 'string'));
  assert.deepEqual(
    episodes.map(e => e.recovered),
    [true, false, true],
  );
  assert.equal(episodes[1].outcome, 'quota', 'the call after the access check was rejected again');
  assert.equal(
    episodes[0].verifiedLiveReset,
    false,
    'injected typed-looking evidence is synthetic, never live account recovery',
  );
  assert.equal(episodes[1].verifiedLiveReset, false, 'an access check is not a reset');
  assert.equal(
    episodes[2].verifiedLiveReset,
    false,
    'a synthetic episode is never a verified live reset, even when the next call completes',
  );
  assert.equal(state.quotaEpisodes.length, 3);
});
test('a quota result without typed provider evidence is not recorded as a typed provider event', async t => {
  let { root, state } = await fixture(t);
  let first = true;
  await runTask(state, {
    invokeAgent: async o => {
      if (first) {
        first = false;
        return {
          status: 'quota',
          providerInvoked: true,
          reason: 'usage_limit_reached',
          retryAt: new Date(Date.now() + 60000).toISOString(),
          usage: null,
          text: '',
        };
      }
      return review(o);
    },
  });
  state = await elapse(root, state);
  await runTask(state, { invokeAgent: review });
  const [episode] = (await statusReport(state)).quotaEpisodes;
  assert.equal(episode.source, 'synthetic');
  assert.equal(episode.recovered, true);
  assert.equal(episode.verifiedLiveReset, false);
});

test('only a live typed provider wait followed by the live resumed invocation can qualify as a live reset', () => {
  const live = {
    source: 'typed_provider_event',
    provenance: 'live',
    recovered: true,
    resumedProvenance: 'live',
    resumedProviderInvoked: true,
    wait: 'provider',
    staleProviderReset: false,
  };
  assert.equal(verifiedLiveReset(live), true, 'predicate contract only, not an observed provider event');
  for (const change of [
    { provenance: 'synthetic' },
    { synthetic: true },
    { source: 'access_check' },
    { source: 'unattributed_deadline' },
    { resumedProvenance: 'synthetic' },
    { resumedProviderInvoked: false },
    { wait: 'recheck' },
    { staleProviderReset: true },
    { recovered: false },
  ]) {
    assert.equal(verifiedLiveReset({ ...live, ...change }), false, JSON.stringify(change));
  }
});
test('a completed unrelated job or a call before the saved deadline never settles a quota episode', async t => {
  for (const kind of ['other-job', 'future-deadline', 'other-session', 'other-profile']) {
    const { state } = await fixture(t),
      job = state.reviewJobs[0];
    state.quotaEpisodes = [
      {
        at: new Date(Date.now() - 2000).toISOString(),
        adapter: 'codex',
        job: kind === 'other-job' ? 'another-job' : job.id,
        scopeHash: job.scopeHash,
        modelsHash: hash(state.options.models ?? {}),
        route: { model: undefined, effort: 'medium', tier: 'standard' },
        sessionId: kind === 'other-session' ? 'another-session' : null,
        source: 'typed_provider_event',
        provenance: 'live',
        wait: 'provider',
        retryAt: new Date(Date.now() + (kind === 'future-deadline' ? 60000 : -1000)).toISOString(),
      },
    ];
    if (kind === 'other-profile') state.quotaEpisodes[0].modelsHash = 'wrong-profile';
    await runTask(state, { invokeAgent: review });
    assert.equal(state.quotaEpisodes[0].outcome, undefined, kind);
    assert.equal((await statusReport(state)).quotaEpisodes[0].verifiedLiveReset, false, kind);
  }
});
