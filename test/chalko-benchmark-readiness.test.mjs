import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import {
  runLocalReadiness,
  assertLocalReadiness,
  assertPilotReadiness,
  compatibilityProtocol,
  LOCAL_CHECKS,
  PANEL_CHECKS,
} from '../qa/bench/readiness.mjs';
import { nativeSmoke } from '../qa/bench/smoke.mjs';
import { dispatchPilotAgent } from '../qa/bench/native.mjs';
import { MODEL_PROFILES } from '../qa/bench/experiment.mjs';
import { digest } from '../qa/bench/fixture.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-readiness-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'source.mjs'), 'export const value=1;\n');
  return root;
}
const passed = async o => ({
  status: 'passed',
  exitCode: 0,
  output: 'controlled offline test result',
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
});
test('missing, failed and changed-source readiness stop before any model invocation', async t => {
  const root = await fixture(t);
  let calls = 0;
  await assert.rejects(
    () =>
      nativeSmoke('sonnet', {
        root,
        invokeAgent: () => {
          calls++;
        },
      }),
    /readiness/,
  );
  assert.equal(calls, 0);
  let checks = 0;
  const failed = await runLocalReadiness({
    root,
    executeCommand: async o => {
      checks++;
      return { ...(await passed(o)), status: 'failed', exitCode: 1 };
    },
  });
  assert.equal(failed.passed, false);
  assert.equal(checks, 1);
  await assert.rejects(() => assertLocalReadiness({ root }), /failed|stale/);
  await runLocalReadiness({ root, executeCommand: passed });
  await assertLocalReadiness({ root });
  await writeFile(join(root, 'source.mjs'), 'export const value=2;\n');
  await assert.rejects(
    () =>
      nativeSmoke('sonnet', {
        root,
        invokeAgent: () => {
          calls++;
        },
      }),
    /stale/,
  );
  assert.equal(calls, 0);
});
test('readiness requires every declared check, fresh time and untampered real log bytes', async t => {
  const root = await fixture(t),
    r = await runLocalReadiness({ root, executeCommand: passed });
  assert.equal(r.checks.length, LOCAL_CHECKS.length);
  await assertLocalReadiness({ root });
  await assert.rejects(() => assertLocalReadiness({ root, now: Date.now() + 25 * 60 * 60 * 1000 }), /stale/);
  await writeFile(join(root, '.chalko', 'bench-readiness-logs', r.checks[0].logHash + '.txt'), 'altered');
  await assert.rejects(() => assertLocalReadiness({ root }), /log mismatch/);
});
test('pilot requires model-specific small-task quality, usage and unchanged adapter protocol', async t => {
  // The smoke rejects account overrides; an inherited host session must not decide this offline test.
  const saved = Object.fromEntries(
    [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
    ]
      .filter(k => Object.hasOwn(process.env, k))
      .map(k => [k, process.env[k]]),
  );
  for (const k of Object.keys(saved)) delete process.env[k];
  t.after(() => Object.assign(process.env, saved));
  const root = await fixture(t),
    profile = MODEL_PROFILES.sonnet;
  await runLocalReadiness({ root, executeCommand: passed });
  await assert.rejects(() => assertPilotReadiness(profile, { root, nativeVersion: '2.1.302' }), /small native smoke/);
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
  await assert.rejects(
    () => nativeSmoke('sonnet', { root, invokeAgent: () => assert.fail('model invoked') }),
    /unoverridden subscription/,
  );
  delete process.env.ANTHROPIC_BASE_URL;
  let calls = 0;
  const r = await nativeSmoke('sonnet', {
    root,
    executeCommand: async () => ({ status: 'passed', output: '2.1.302' }),
    invokeAgent: async o => {
      calls++;
      assert.equal(o.purpose, 'edit-proposal');
      assert.equal(o.readOnly, true);
      const source = await readFile(join(o.root, 'src/inventory.mjs'), 'utf8');
      return {
        status: 'completed',
        providerInvoked: true,
        text: JSON.stringify({
          edits: [
            {
              path: 'src/inventory.mjs',
              expectedHash: digest(source),
              content: source.replace('r.expiresAt>=now', 'r.expiresAt>now'),
            },
          ],
        }),
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          scope: 'call',
        },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(r.passed, true);
  assert.equal(r.origin, 'synthetic');
  assert.deepEqual(r.provenance, { syntheticAgent: true, syntheticCommand: true });
  assert.equal(r.quality.resolvedDefects, 1);
  await assert.rejects(
    () => assertPilotReadiness(profile, { root, nativeVersion: '2.1.302' }),
    /synthetic/i,
    'real pilot gate must reject synthetic smoke records',
  );
  await assertPilotReadiness(profile, { root, nativeVersion: '2.1.302', allowSynthetic: true });
  await assert.rejects(
    () => assertPilotReadiness(MODEL_PROFILES.opus, { root, nativeVersion: '2.1.302', allowSynthetic: true }),
    /small native smoke/,
  );
  await assert.rejects(
    () => assertPilotReadiness(profile, { root, nativeVersion: 'changed-version', allowSynthetic: true }),
    /incompatible/,
  );
  const file = join(root, '.chalko', 'bench-smoke-' + profile.model + '.json');
  await writeFile(
    file,
    JSON.stringify({ ...r, origin: 'native', provenance: { syntheticAgent: false, syntheticCommand: false } }),
  );
  await assertPilotReadiness(profile, { root, nativeVersion: '2.1.302' });
  r.usage.accountingStatus = 'unknown';
  await writeFile(file, JSON.stringify(r));
  await assert.rejects(
    () => assertPilotReadiness(profile, { root, nativeVersion: '2.1.302', allowSynthetic: true }),
    /usage/,
  );
});

test('pilot dispatch re-checks Claude subscription overrides immediately before model invocation', async () => {
  let invoked = 0;
  await assert.rejects(
    () =>
      dispatchPilotAgent(
        { adapter: 'claude', model: 'claude-sonnet-4-6' },
        {
          env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' },
          invokeAgent: async () => {
            invoked++;
            return {};
          },
        },
      ),
    /unoverridden subscription/,
  );
  assert.equal(invoked, 0);
  const ok = await dispatchPilotAgent(
    { adapter: 'claude', model: 'claude-sonnet-4-6' },
    {
      env: {},
      invokeAgent: async () => {
        invoked++;
        return { status: 'completed' };
      },
    },
  );
  assert.equal(invoked, 1);
  assert.equal(ok.status, 'completed');
});

test('compatibilityProtocol binds OS/arch and all smoke/pilot dependencies', async () => {
  const base = await compatibilityProtocol({ node: '24.0.0', platform: 'win32', arch: 'x64' });
  assert.notEqual(base, await compatibilityProtocol({ node: '24.0.0', platform: 'linux', arch: 'x64' }));
  assert.notEqual(base, await compatibilityProtocol({ node: '24.0.0', platform: 'win32', arch: 'arm64' }));
  const readinessSource = await readFile(new URL('../qa/bench/readiness.mjs', import.meta.url), 'utf8');
  for (const entry of ['qa/bench/smoke.mjs', 'qa/bench/native.mjs']) {
    const src = await readFile(new URL('../' + entry, import.meta.url), 'utf8');
    for (const [, spec] of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const resolved = relative(resolve(process.cwd()), resolve(process.cwd(), entry, '..', spec)).replaceAll(
        '\\',
        '/',
      );
      assert.ok(readinessSource.includes("'" + resolved + "'"), resolved + ' included in compatibilityProtocol');
    }
  }
});

test('core pilot readiness excludes CHALKO panel QA and preserves target UI e2e + security scan', () => {
  assert.deepEqual(
    LOCAL_CHECKS.map(c => c.id),
    ['unit', 'target-ui-e2e', 'security-scan'],
  );
  const localJoined = LOCAL_CHECKS.map(c => c.command.join(' '));
  assert.match(localJoined[0], /\btest:unit\b/);
  assert.match(localJoined[1], /\btest:e2e\b/);
  assert.match(localJoined[2], /scripts\/chalko\.mjs scan \. --fail-on low --fail-on-limits/);
  for (const line of localJoined) {
    assert.doesNotMatch(line, /qa\/browser\.mjs|qa\/snapshot\.mjs|qa\/verification-panel\.mjs|\bbuild\b/);
  }
  assert.deepEqual(
    PANEL_CHECKS.map(c => c.id),
    ['build', 'runtime-ui', 'snapshot-ui', 'cli-panel'],
  );
});

test('offline unit deadline is declared, enforced at dispatch and bound into readiness evidence', async t => {
  const root = await fixture(t),
    observed = [];
  const r = await runLocalReadiness({
    root,
    executeCommand: async o => {
      observed.push(o.timeoutMs);
      return passed(o);
    },
  });
  assert.deepEqual(observed, [600000, 600000, 180000]);
  assert.deepEqual(
    r.checks.map(c => c.timeoutMs),
    observed,
  );
  await assertLocalReadiness({ root });
  const badPlatform = { ...r, platform: r.platform === 'linux' ? 'win32' : 'linux' };
  await writeFile(join(root, '.chalko/bench-readiness.json'), JSON.stringify(badPlatform));
  await assert.rejects(() => assertLocalReadiness({ root }), /stale|different source\/runtime/i);
  r.checks[0].timeoutMs = 900000;
  await writeFile(join(root, '.chalko/bench-readiness.json'), JSON.stringify(r));
  await assert.rejects(() => assertLocalReadiness({ root }), /criteria|deadline/i);
});
