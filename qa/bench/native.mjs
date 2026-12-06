import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMatchedPair, FIXTURE_ID } from './fixture.mjs';
import { MODEL_PROFILES, runMatchedArm, compareMatchedPair } from './experiment.mjs';
import { createTask, runTask, statusReport } from '../../scripts/chalko/harness.mjs';
import { runAgent } from '../../scripts/chalko/agents.mjs';
import { archiveImplementation } from './recording.mjs';
import { runCommand } from '../../scripts/chalko/process.mjs';
import { assertLocalReadiness, assertPilotReadiness, assertClaudeSubscriptionEnvironment } from './readiness.mjs';
import { bindUserTask } from './prompt-parity.mjs';
export async function dispatchPilotAgent(options, { invokeAgent = runAgent, env = process.env } = {}) {
  assertClaudeSubscriptionEnvironment(options, env);
  return invokeAgent(options);
}
export async function nativePilot({
  directory = 'artifacts/bench',
  profile = 'astra',
  order = 'baseline,harness',
  reviewStrategy = 'independent',
  fixtureId = FIXTURE_ID,
} = {}) {
  if (!['independent', 'combined-small'].includes(reviewStrategy)) throw Error('Unsupported review strategy');
  if (!MODEL_PROFILES[profile] || !['baseline,harness', 'harness,baseline'].includes(order))
    throw Error('Unsupported explicit pilot profile/order');
  const selected = MODEL_PROFILES[profile];
  await assertLocalReadiness();
  const nativeVersion = await runCommand({
    command: [selected.adapter, '--version'],
    cwd: process.cwd(),
    timeoutMs: 10000,
    maxOutputBytes: 4096,
  });
  await assertPilotReadiness(selected, {
    nativeVersion: nativeVersion.status === 'passed' ? nativeVersion.output.trim() : null,
  });
  assertClaudeSubscriptionEnvironment(selected);
  const pair = await createMatchedPair(directory, { fixtureId });
  const limits = { maxAgentCalls: 8, maxMinutes: 5, maxTokens: 200000, timeoutMs: 180000, concurrency: 1 };
  const implementation = await archiveImplementation(pair.directory);
  const registration = {
    schema: 1,
    comparisonKind: 'native-one-shot-calibration',
    requireTaskPromptEvidence: true,
    registeredAt: new Date().toISOString(),
    fixtureId: pair.fixtureId,
    evaluationProtocolHash: pair.evaluationProtocolHash,
    profile: selected,
    reviewStrategy,
    repairStrategy: 'auto',
    order: order.split(','),
    limits,
    nativeVersion: nativeVersion.status === 'passed' ? nativeVersion.output.trim() : null,
    implementation,
    protocol:
      'Fresh sessions, one native baseline invocation, complete CHALKO discovery/repair/review; same task and all-tier requested model/effort. Model outcomes may differ. No human observation or effective backend attestation. Native invocation may overshoot a post-call token threshold.',
  };
  await writeFile(join(pair.directory, 'registration.json'), JSON.stringify(registration, null, 2));
  console.log(
    JSON.stringify({
      event: 'pilot-prepared',
      directory: pair.directory,
      fixtureId: pair.fixtureId,
      profile: selected,
      reviewStrategy,
      order: registration.order,
      limits,
      implementationArchived: true,
    }),
  );
  const reports = {};
  for (const arm of registration.order) {
    console.log(JSON.stringify({ event: 'arm-start', arm, at: new Date().toISOString() }));
    reports[arm] = await runMatchedArm(pair, arm, {
      profile: selected,
      limits,
      requireTaskPromptEvidence: true,
      execute: async c => {
        const submittedPrompts = [];
        const dispatch = async (options, internal) => {
          const prompt = bindUserTask(c.task, internal);
          submittedPrompts.push(prompt);
          await writeFile(
            join(pair.directory, arm + '-adapter-input-' + submittedPrompts.length + '.json'),
            JSON.stringify({ taskHash: pair.taskHash, prompt }, null, 2) + '\n',
            { flag: 'wx', mode: 0o600 },
          );
          return dispatchPilotAgent({ ...options, prompt });
        };
        if (arm === 'baseline') {
          const r = await dispatch(c.agentOptions);
          await writeFile(join(pair.directory, 'baseline-provider.json'), JSON.stringify(r, null, 2));
          return {
            submittedPrompts,
            providerResults: [r],
            agentCalls: r.providerInvoked === false ? 0 : 1,
            reportedStatus: r.status,
          };
        }
        const state = await createTask(c.root, 'fix', { ...c.harnessOptions, reviewStrategy });
        await runTask(state, { invokeAgent: o => dispatch(o, o.prompt) });
        await writeFile(
          join(pair.directory, 'harness-status.json'),
          JSON.stringify(await statusReport(state), null, 2),
        );
        return {
          submittedPrompts,
          usage: state.usage,
          agentCalls: state.calls,
          reportedStatus: state.status,
          gate: state.gate,
          executionPolicy: {
            reviewStrategy: state.options.reviewStrategy,
            repairStrategy: state.options.repairStrategy,
          },
        };
      },
    });
    console.log(
      JSON.stringify({
        event: 'arm-finished',
        arm,
        status: reports[arm].reportedStatus,
        qualityPassed: reports[arm].quality.qualityPassed,
        resolved: reports[arm].quality.resolvedDefects,
        usage: reports[arm].usage,
        elapsedMs: reports[arm].elapsedMs,
      }),
    );
  }
  const comparison = compareMatchedPair(pair, reports.baseline, reports.harness);
  await writeFile(join(pair.directory, 'comparison.json'), JSON.stringify(comparison, null, 2));
  console.log(JSON.stringify({ event: 'pilot-finished', directory: pair.directory, comparison }));
  return { pair, comparison };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args[0] !== '--run-model')
    throw Error(
      'Native paid/account-backed execution requires --run-model [' +
        Object.keys(MODEL_PROFILES).join('|') +
        '] [baseline,harness|harness,baseline] [independent|combined-small] [cross-module-commerce-v1|async-worker-v1]. Without it, no model is invoked.',
    );
  if (args.length > 5) throw Error('Unexpected pilot argument');
  await nativePilot({
    profile: args[1] ?? 'astra',
    order: args[2] ?? 'baseline,harness',
    reviewStrategy: args[3] ?? 'independent',
    fixtureId: args[4] ?? FIXTURE_ID,
  });
}
