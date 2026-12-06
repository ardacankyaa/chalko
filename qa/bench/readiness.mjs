import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fingerprint } from '../../scripts/chalko/repository.mjs';
import { runCommand } from '../../scripts/chalko/process.mjs';
import { digest } from './fixture.mjs';
export const SOURCE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const CLAUDE_SUBSCRIPTION_OVERRIDE_ENV = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
]);
export function assertClaudeSubscriptionEnvironment(profile, env = process.env) {
  if (profile?.adapter === 'claude' && CLAUDE_SUBSCRIPTION_OVERRIDE_ENV.some(k => env[k]))
    throw Error('Claude account smoke/pilot requires an unoverridden subscription environment');
}
export const LOCAL_CHECKS = Object.freeze(
  [
    ['unit', ['npm', '--ignore-scripts', 'run', 'test:unit'], 600000],
    ['target-ui-e2e', ['npm', '--ignore-scripts', 'run', 'test:e2e'], 600000],
    ['security-scan', ['node', 'scripts/chalko.mjs', 'scan', '.', '--fail-on', 'low', '--fail-on-limits'], 180000],
  ].map(([id, command, timeoutMs]) => Object.freeze({ id, command: Object.freeze(command), timeoutMs })),
);
export const PANEL_CHECKS = Object.freeze(
  [
    ['build', ['npm', '--ignore-scripts', 'run', 'build'], 180000],
    ['runtime-ui', ['node', 'qa/browser.mjs'], 180000],
    ['snapshot-ui', ['node', 'qa/snapshot.mjs'], 180000],
    ['cli-panel', ['node', 'qa/verification-panel.mjs'], 180000],
  ].map(([id, command, timeoutMs]) => Object.freeze({ id, command: Object.freeze(command), timeoutMs })),
);
const MAX_AGE = 24 * 60 * 60 * 1000;
const file = root => join(root, '.chalko', 'bench-readiness.json');
export async function compatibilityProtocol({
  node = process.versions.node,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const paths = [
    'qa/bench/product-check-server.mjs',
    'qa/bench/product-checks.mjs',
    'qa/bench/product-ux-checks.mjs',
    'qa/bench/product-check-cli.mjs',
    'qa/product-output.mjs',
    'scripts/chalko/provider-preflight.mjs',
    'scripts/chalko/agents.mjs',
    'scripts/chalko/vision-input.mjs',
    'scripts/chalko/visual-review.mjs',
    'scripts/chalko/visual-rubrics.mjs',
    'scripts/chalko/visual-phase.mjs',
    'scripts/chalko/improvement-policy.mjs',
    'scripts/chalko/product-journeys.mjs',
    'scripts/chalko/ui-check.mjs',
    'scripts/chalko/capture-metrics.mjs',
    'scripts/chalko/visual-opportunities.mjs',
    'qa/bench/vision-smoke.mjs',
    'qa/bench/visual-calibration.mjs',
    'skills/design-direction/SKILL.md',
    'scripts/chalko/process.mjs',
    'scripts/chalko/posix-guardian.mjs',
    'scripts/chalko/gate.mjs',
    'scripts/chalko/gate-regression.mjs',
    'scripts/chalko/gate-protocol.mjs',
    'scripts/chalko/gate-verdict.mjs',
    'scripts/chalko/gate-validators.mjs',
    'scripts/chalko/gate-report.mjs',
    'scripts/chalko/evidence-card.mjs',
    'scripts/chalko/observe-rules.mjs',
    'scripts/chalko/finding-verifier.mjs',
    'scripts/chalko/harness.mjs',
    'scripts/chalko/harness-checkpoint.mjs',
    'scripts/chalko/harness-checks.mjs',
    'scripts/chalko/harness-review-exec.mjs',
    'scripts/chalko/harness-repair.mjs',
    'scripts/chalko/harness-policy.mjs',
    'scripts/chalko/harness-review-parse.mjs',
    'scripts/chalko/harness-quota.mjs',
    'scripts/chalko/harness-seals.mjs',
    'scripts/chalko/harness-repair-prompt.mjs',
    'scripts/chalko/harness-visual.mjs',
    'scripts/chalko/harness-status.mjs',
    'scripts/chalko/contract-evidence.mjs',
    'scripts/chalko/regression-evidence.mjs',
    'scripts/chalko/task-budget.mjs',
    'scripts/chalko/task-events.mjs',
    'scripts/chalko/repair-loop.mjs',
    'scripts/chalko/repair-plan.mjs',
    'scripts/chalko/evidence-seal.mjs',
    'scripts/chalko/owner-records.mjs',
    'scripts/chalko/state-directory.mjs',
    'scripts/chalko/discovery.mjs',
    'scripts/chalko/execution-options.mjs',
    'scripts/chalko/review-planner.mjs',
    'scripts/chalko/repository.mjs',
    'scripts/chalko/web-dependencies.mjs',
    'scripts/chalko/contract.mjs',
    'scripts/chalko/review-resolution.mjs',
    'scripts/chalko/host-program.mjs',
    'scripts/chalko/windows-job.mjs',
    'scripts/chalko/windows-job.cs',
    'scripts/chalko/codex-limits.mjs',
    'scripts/chalko/quota.mjs',
    'scripts/chalko/usage.mjs',
    'qa/bench/fixture.mjs',
    'qa/bench/score.mjs',
    'qa/bench/experiment.mjs',
    'qa/bench/native.mjs',
    'qa/bench/oracle-runner.mjs',
    'qa/bench/oracle-transport.mjs',
    'qa/bench/product-fixture.mjs',
    'qa/bench/worker-fixture.mjs',
    'qa/bench/worker-oracle.mjs',
    'qa/bench/final-grade.mjs',
    'qa/bench/prompt-parity.mjs',
    'qa/bench/token-components.mjs',
    'qa/bench/recording.mjs',
    'qa/bench/readiness.mjs',
    'qa/bench/smoke.mjs',
  ];
  const hashes = [];
  for (const path of paths) hashes.push([path, digest(await readFile(join(SOURCE_ROOT, path), 'utf8'))]);
  return digest({ node, platform, arch, hashes });
}
export async function runLocalReadiness({ root = SOURCE_ROOT, executeCommand = runCommand } = {}) {
  const revision = await fingerprint(root),
    checks = [];
  await mkdir(join(root, '.chalko', 'bench-readiness-logs'), { recursive: true });
  for (const check of LOCAL_CHECKS) {
    const startedAt = new Date().toISOString();
    let r;
    // A runner exception is a non-passing stage, never a missing record.
    try {
      r = await executeCommand({
        command: [...check.command],
        cwd: root,
        timeoutMs: check.timeoutMs,
        maxOutputBytes: 1048576,
      });
    } catch (error) {
      r = {
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: null,
        status: 'blocked',
        output: 'Readiness stage could not run: ' + (error?.stack ?? error?.message ?? String(error)),
      };
    }
    // Keep the runner's reason (launch failure, timeout) beside a non-passing stage's output.
    const log =
      (r.output ?? '') +
      (r.status !== 'passed' && r.reason ? (r.output ? '\n' : '') + '[readiness] ' + r.reason + '\n' : '');
    const logHash = digest(log);
    await writeFile(join(root, '.chalko', 'bench-readiness-logs', logHash + '.txt'), log);
    checks.push({
      id: check.id,
      command: [...check.command],
      timeoutMs: check.timeoutMs,
      status: r.status,
      exitCode: r.exitCode,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      logHash,
    });
    if (r.status !== 'passed' || r.exitCode !== 0) break;
  }
  const endRevision = await fingerprint(root);
  const record = {
    schema: 1,
    at: new Date().toISOString(),
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    revision,
    endRevision,
    checks,
    passed:
      revision === endRevision &&
      checks.length === LOCAL_CHECKS.length &&
      checks.every(c => c.status === 'passed' && c.exitCode === 0),
  };
  await writeFile(file(root), JSON.stringify(record, null, 2) + '\n');
  return record;
}
export async function assertLocalReadiness({ root = SOURCE_ROOT, now = Date.now() } = {}) {
  let r;
  try {
    r = JSON.parse(await readFile(file(root), 'utf8'));
  } catch {
    throw Error('Run node qa/bench/readiness.mjs first; no current offline readiness evidence');
  }
  const age = now - Date.parse(r.at);
  if (
    r.schema !== 1 ||
    r.passed !== true ||
    r.node !== process.versions.node ||
    r.platform !== process.platform ||
    r.arch !== process.arch ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > MAX_AGE ||
    r.revision !== r.endRevision ||
    r.revision !== (await fingerprint(root)) ||
    !Array.isArray(r.checks) ||
    r.checks.length !== LOCAL_CHECKS.length
  )
    throw Error('Offline readiness evidence is failed, stale or for different source/runtime');
  for (let i = 0; i < LOCAL_CHECKS.length; i++) {
    const c = r.checks[i],
      expected = LOCAL_CHECKS[i];
    if (
      c.timeoutMs !== expected.timeoutMs ||
      c.id !== expected.id ||
      c.status !== 'passed' ||
      c.exitCode !== 0 ||
      JSON.stringify(c.command) !== JSON.stringify(expected.command) ||
      !/^[a-f0-9]{64}$/.test(c.logHash)
    )
      throw Error('Incomplete offline readiness criteria');
    if (digest(await readFile(join(root, '.chalko', 'bench-readiness-logs', c.logHash + '.txt'), 'utf8')) !== c.logHash)
      throw Error('Offline readiness log mismatch');
  }
  return r;
}
export async function assertPilotReadiness(
  profile,
  { root = SOURCE_ROOT, nativeVersion, now = Date.now(), allowSynthetic = false } = {},
) {
  await assertLocalReadiness({ root, now });
  let r;
  try {
    r = JSON.parse(await readFile(join(root, '.chalko', 'bench-smoke-' + profile.model + '.json'), 'utf8'));
  } catch {
    throw Error('A successful small native smoke is required for this requested model before a multi-call pilot');
  }
  if (
    !allowSynthetic &&
    (r.origin !== 'native' || r.provenance?.syntheticAgent !== false || r.provenance?.syntheticCommand !== false)
  )
    throw Error('Synthetic or unverified smoke record cannot unlock a real native pilot');
  const age = now - Date.parse(r.at);
  if (
    r.schema !== 1 ||
    r.passed !== true ||
    r.profile?.adapter !== profile.adapter ||
    r.profile.model !== profile.model ||
    r.profile.effort !== profile.effort ||
    r.nativeVersion !== nativeVersion ||
    !nativeVersion ||
    r.compatibilityProtocol !== (await compatibilityProtocol()) ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > MAX_AGE ||
    r.providerCalls !== 1 ||
    r.usage?.accountingStatus !== 'complete' ||
    !Number.isSafeInteger(r.usage.totalBudgetTokens) ||
    r.quality?.oracle?.authenticated !== true ||
    r.quality?.sourceStableDuringEvaluation !== true ||
    r.quality?.criteriaIntact !== true ||
    r.quality?.publicChecks?.passed !== true ||
    r.quality?.defectGroups?.find(g => g.id === 'reservation-expiry')?.passed !== true ||
    r.quality?.resolvedDefects !== 1 ||
    r.quality?.regressionFailures?.length !== 0
  )
    throw Error('Small native smoke is failed, stale, incompatible or missing measured quality/usage');
  return r;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) throw Error('Usage: node qa/bench/readiness.mjs (offline only)');
  const r = await runLocalReadiness();
  console.log(
    JSON.stringify({
      passed: r.passed,
      revision: r.revision,
      checks: r.checks.map(c => ({ id: c.id, status: c.status, exitCode: c.exitCode })),
    }),
  );
  process.exitCode = r.passed ? 0 : 1;
}
