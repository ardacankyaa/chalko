import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMatchedPair, digest } from './fixture.mjs';
import { evaluateArm } from './score.mjs';
import { MODEL_PROFILES } from './experiment.mjs';
import {
  assertLocalReadiness,
  assertClaudeSubscriptionEnvironment,
  compatibilityProtocol,
  SOURCE_ROOT,
} from './readiness.mjs';
import { runAgent } from '../../scripts/chalko/agents.mjs';
import { runCommand } from '../../scripts/chalko/process.mjs';
import { parseRepairPlan, applyRepairPlan } from '../../scripts/chalko/repair-plan.mjs';
import { normalizeUsage } from '../../scripts/chalko/usage.mjs';
/** One tool-less read-only model call, one host-authorized fixture edit. */
export async function nativeSmoke(
  profileName,
  { invokeAgent = runAgent, executeCommand = runCommand, root = SOURCE_ROOT } = {},
) {
  const profile = MODEL_PROFILES[profileName];
  if (!profile) throw Error('Unknown explicit smoke profile');
  const syntheticAgent = invokeAgent !== runAgent;
  const syntheticCommand = executeCommand !== runCommand;
  const origin = syntheticAgent || syntheticCommand ? 'synthetic' : 'native';
  await assertLocalReadiness({ root });
  assertClaudeSubscriptionEnvironment(profile);
  const version = await executeCommand({
    command: [profile.adapter, '--version'],
    cwd: root,
    timeoutMs: 10000,
    maxOutputBytes: 4096,
  });
  if (version.status !== 'passed') throw Error('Native version unavailable; model not invoked');
  const protocol = await compatibilityProtocol();
  const pair = await createMatchedPair(join(root, 'artifacts', 'bench-smoke')),
    arm = pair.arms.baseline,
    path = 'src/inventory.mjs';
  const source = await readFile(join(arm.root, path), 'utf8'),
    hash = digest(source);
  const scope = {
    root: arm.root,
    manifest: { root: arm.root, files: [path], fileHashes: { [path]: hash } },
    allowedPaths: [path],
  };
  const prompt =
    'Allowed path: ' +
    path +
    '\nExpected SHA-256: ' +
    hash +
    '\nSource:\n' +
    source +
    '\nFix only reservation expiry: expiresAt equal to now is expired; preserve SKU filtering and other behavior. Return the complete replacement in the requested edit-plan JSON. No tools are needed.';
  assertClaudeSubscriptionEnvironment(profile);
  const result = await invokeAgent({
    ...profile,
    root: arm.root,
    prompt,
    readOnly: true,
    purpose: 'edit-proposal',
    timeoutMs: 60000,
    maxOutputBytes: 262144,
    ...(profile.adapter === 'claude' ? { maxBudgetUsd: 0.5 } : {}),
  });
  const usage = normalizeUsage(result.usage, { adapter: profile.adapter });
  let quality = null,
    error = null;
  try {
    if (result.status !== 'completed')
      throw Error('Native smoke did not complete: ' + (result.reason ?? result.status));
    const plan = parseRepairPlan(result.text, scope);
    if (plan.needsNative || plan.edits.length !== 1) throw Error('Expected one bounded fixture edit');
    await applyRepairPlan(scope, plan);
    quality = await evaluateArm(arm);
  } catch (e) {
    error = e.message;
  }
  const passed =
    error === null &&
    usage?.accountingStatus === 'complete' &&
    usage.totalBudgetTokens <= 60000 &&
    quality?.oracle.authenticated === true &&
    quality?.sourceStableDuringEvaluation === true &&
    quality?.criteriaIntact === true &&
    quality?.publicChecks.passed === true &&
    quality.resolvedDefects === 1 &&
    quality.defectGroups.find(g => g.id === 'reservation-expiry')?.passed === true &&
    quality.regressionFailures.length === 0 &&
    protocol === (await compatibilityProtocol());
  const record = {
    schema: 1,
    at: new Date().toISOString(),
    origin,
    provenance: { syntheticAgent, syntheticCommand },
    passed,
    profile,
    nativeVersion: version.output.trim(),
    compatibilityProtocol: protocol,
    providerCalls: result.providerInvoked === false ? 0 : 1,
    providerOutcome: {
      status: result.status,
      reason: result.reason ?? null,
      retryAt: result.retryAt ?? null,
      sessionId: result.sessionId ?? null,
      providerInvoked: result.providerInvoked !== false,
    },
    usage,
    quality,
    error,
    fixtureDirectory: pair.directory,
    scope:
      'Small bounded proposal and independent expiry contracts only; no full-repository quality, native quota renewal or savings claim. Token ceiling is checked after the call, not an exact pre-spend cap.',
  };
  await mkdir(join(root, '.chalko'), { recursive: true });
  await writeFile(
    join(root, '.chalko', 'bench-smoke-' + profile.model + '.json'),
    JSON.stringify(record, null, 2) + '\n',
  );
  await writeFile(join(pair.directory, 'smoke-result.json'), JSON.stringify(record, null, 2) + '\n');
  return record;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 4 || process.argv[2] !== '--run-model')
    throw Error(
      'Usage: node qa/bench/smoke.mjs --run-model ' +
        Object.keys(MODEL_PROFILES).join('|') +
        ' (one account-backed call)',
    );
  const r = await nativeSmoke(process.argv[3]);
  console.log(
    JSON.stringify({
      passed: r.passed,
      profile: r.profile,
      providerCalls: r.providerCalls,
      usage: r.usage,
      error: r.error,
    }),
  );
  process.exitCode = r.passed ? 0 : 2;
}
