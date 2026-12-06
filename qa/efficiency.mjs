import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { buildReviewPrompt } from '../scripts/chalko/prompts.mjs';
import { buildReviewPrompt as baselinePrompt } from './fixtures/v02-review-prompt.mjs';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { createTask, runTask } from '../scripts/chalko/harness.mjs';
import { scoreReview } from './fixtures/efficiency-scoring.mjs';
const base = resolve('artifacts/efficiency');
await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, 'fixture-'));
execFileSync('git', ['init', '-q', root]);
await mkdir(join(root, 'src'));
await mkdir(join(root, 'docs'));
const sources = {
  'src/cart.mjs': 'export function total(items){return items.reduce((sum,item)=>sum+item.price,0);}\n',
  'src/auth.mjs': 'export function canDelete(user,document){return Boolean(user && document);}\n',
  'src/paths.mjs': 'export function inside(root,path){return path.startsWith(root);}\n',
};
await writeFile(
  join(root, 'package.json'),
  JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
);
for (const [path, value] of Object.entries(sources)) await writeFile(join(root, path), value);
for (let i = 0; i < 90; i++)
  await writeFile(
    join(root, 'docs', 'decision-' + String(i).padStart(3, '0') + '-historical-project-context.md'),
    'Reference only; contains no implementation or acceptance criteria.\n',
  );
const contracts =
  'Contracts: inputs are well-formed. total sums price * quantity for each item. canDelete allows only user.id === document.ownerId. inside receives normalized absolute POSIX paths with root having no trailing slash; only root itself or descendants qualify.';
await writeFile(
  join(root, 'AGENTS.md'),
  'Read-only benchmark; do not modify files, spawn agents, or contact external systems. ' + contracts + '\n',
);
const cart = await import(pathToFileURL(join(root, 'src/cart.mjs')));
const auth = await import(pathToFileURL(join(root, 'src/auth.mjs')));
const paths = await import(pathToFileURL(join(root, 'src/paths.mjs')));
const groundTruth = [
  { path: 'src/cart.mjs', expected: 20, actual: cart.total([{ price: 10, quantity: 2 }]) },
  { path: 'src/auth.mjs', expected: false, actual: auth.canDelete({ id: 'a' }, { ownerId: 'b' }) },
  { path: 'src/paths.mjs', expected: false, actual: paths.inside('/srv/data', '/srv/database/secret') },
];
assert.ok(
  groundTruth.every(v => v.actual !== v.expected),
  'Every seeded defect must reproduce',
);
const manifest = await inspectRepository(root),
  state = { root, manifest },
  job = { id: 'source-benchmark', kind: 'source', files: Object.keys(sources) };
const instructions = await readFile('skills/harness-review/SKILL.md', 'utf8');
const payload =
  '\n' +
  contracts +
  '\nComplete verbatim source snapshots for the assigned scope (no tool calls are needed to read them):\n' +
  Object.entries(sources)
    .map(([path, code]) => path + '\n' + code)
    .join('\n') +
  '\nReturn only the required JSON. Report demonstrated defects within these contracts, not additional input-validation preferences.';
const prompts = {
  baseline: baselinePrompt(state, job, instructions) + payload,
  compact: buildReviewPrompt(state, job, instructions) + payload,
};
const report = {
  schema: 1,
  kind: 'paired-source-review-microbenchmark',
  createdAt: new Date().toISOString(),
  fixtureRevision: manifest.revision,
  provider: 'codex',
  requestedModel: process.env.CHALKO_BENCH_MODEL || null,
  effort: 'low',
  order: ['baseline', 'compact', 'compact', 'baseline'],
  groundTruth,
  promptBytes: Object.fromEntries(Object.entries(prompts).map(([name, value]) => [name, Buffer.byteLength(value)])),
  runs: [],
  limits: [
    'Three seeded defects in one small fixture; not a product-wide quality benchmark.',
    'Counterbalanced order reduces but does not eliminate cache/order effects.',
    'Same requested provider configuration; effective backend model is not independently attested.',
    'Byte counts are not token counts; provider totals include system/tool overhead.',
    'No native repair, real quota reset, human-time or general savings claim is established.',
  ],
};
await writeFile(join(base, 'inputs.json'), JSON.stringify({ root, manifest, job, prompts }, null, 2));
const save = () => writeFile(join(base, 'results.json'), JSON.stringify(report, null, 2));
await save();
if (process.argv.includes('--live')) {
  for (const arm of report.order) {
    const started = Date.now();
    const result = await runAgent({
      adapter: 'codex',
      root,
      prompt: prompts[arm],
      readOnly: true,
      effort: 'low',
      ...(report.requestedModel ? { model: report.requestedModel } : {}),
      timeoutMs: 90000,
      maxOutputBytes: 1048576,
    });
    let review = null;
    try {
      review = JSON.parse(
        result.text
          .trim()
          .replace(/^```(?:json)?\s*/, '')
          .replace(/\s*```$/, ''),
      );
    } catch {}
    const score = scoreReview(review, result.status),
      complete = score.qualityPassed;
    const record = {
      arm,
      status: result.status,
      reason: result.reason || null,
      exitCode: result.exitCode,
      durationMs: Date.now() - started,
      usage: result.usage,
      ...score,
      review,
    };
    report.runs.push(record);
    await save();
    console.log(
      JSON.stringify({
        arm,
        status: record.status,
        input: record.usage?.inputTokens,
        cache: record.usage?.cachedInputTokens,
        output: record.usage?.outputTokens,
        knownDefectsFound: record.knownDefectsFound,
        qualityPassed: complete,
      }),
    );
    // No provider bypass, guessing quota deadlines or automatic failed-model retry.
    if (result.status !== 'completed' || !result.usage || result.usage.accountingStatus !== 'complete') {
      report.stopReason = result.reason || 'Incomplete provider telemetry';
      break;
    }
    if (report.runs.reduce((n, r) => n + (r.usage?.totalBudgetTokens || 0), 0) > 300000) {
      report.stopReason = 'Benchmark processed-token guard reached';
      break;
    }
  }
}
const measured =
  report.runs.length === 4 && report.runs.every(r => r.qualityPassed && r.usage?.accountingStatus === 'complete');
if (measured) {
  const sum = (arm, key) => report.runs.filter(r => r.arm === arm).reduce((n, r) => n + (r.usage[key] || 0), 0);
  report.comparison = {
    qualityEquivalentOnFixture: true,
    baselineProcessedTokens: sum('baseline', 'totalBudgetTokens'),
    compactProcessedTokens: sum('compact', 'totalBudgetTokens'),
    baselineInputTokens: sum('baseline', 'inputTokens'),
    compactInputTokens: sum('compact', 'inputTokens'),
    baselineCachedInputTokens: sum('baseline', 'cachedInputTokens'),
    compactCachedInputTokens: sum('compact', 'cachedInputTokens'),
  };
  report.comparison.processedTokenReduction =
    1 - report.comparison.compactProcessedTokens / report.comparison.baselineProcessedTokens;
}
// Deterministic ablation: fixed complete reviewer; measures dispatch/bytes only,
// never provider tokens or model quality. Both arms run real harness persistence.
const cacheRoot = await mkdtemp(join(base, 'cache-'));
execFileSync('git', ['init', '-q', cacheRoot]);
await mkdir(join(cacheRoot, 'src'));
await mkdir(join(cacheRoot, 'docs'));
await writeFile(
  join(cacheRoot, 'package.json'),
  JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
);
for (let i = 0; i < 24; i++) {
  await writeFile(join(cacheRoot, 'src', i + '.mjs'), 'export const value=1;\n');
  await writeFile(join(cacheRoot, 'docs', i + '.md'), 'Reference.\n');
}
const cached = await createTask(cacheRoot, 'audit', {
  adapter: 'codex',
  trustChecks: true,
  maxAgentCalls: 80,
  concurrency: 1,
});
const measure = async (label, reset) => {
  if (reset) {
    cached.reviews = [];
    cached.evidence = [];
  }
  let calls = 0,
    bytes = 0;
  await runTask(cached, {
    executeCheck: async ({ command }) => ({
      command,
      status: 'passed',
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: 'controlled check result',
    }),
    invokeAgent: async o => {
      calls++;
      bytes += Buffer.byteLength(o.prompt);
      const files = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        text: JSON.stringify({ findings: [], reviewedFiles: files }),
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  });
  return { label, calls, promptBytes: bytes, gate: cached.gate?.status };
};
report.cacheAblation = [
  await measure('cold', false),
  await measure('unchanged-with-cache', false),
  await measure('unchanged-no-cache', true),
];
report.cacheAblationLimit =
  'Injected deterministic complete reviewer and check executor; dispatch/byte measurements only, not real LLM token savings or actual check execution evidence.';
await save();
console.log(
  JSON.stringify(
    {
      report: join(base, 'results.json'),
      comparison: report.comparison || null,
      promptBytes: report.promptBytes,
      cacheAblation: report.cacheAblation,
    },
    null,
    2,
  ),
);
if (process.argv.includes('--live') && !measured) process.exitCode = 2;
