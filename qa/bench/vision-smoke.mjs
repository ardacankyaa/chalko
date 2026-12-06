import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { assertLocalReadiness, compatibilityProtocol, SOURCE_ROOT } from './readiness.mjs';
import { MODEL_PROFILES } from './experiment.mjs';
import { archiveImplementation } from './recording.mjs';
import { runCommand } from '../../scripts/chalko/process.mjs';
import { reviewVisualImages } from '../../scripts/chalko/visual-review.mjs';
const digest = data => createHash('sha256').update(data).digest('hex');
/** One account-backed call, two synthetic screenshots, no source repair. */
export async function visionSmoke(profileName, { invoke = reviewVisualImages, execute = runCommand } = {}) {
  const profile = MODEL_PROFILES[profileName];
  if (!profile) throw Error('Unknown exact vision profile');
  const readiness = await assertLocalReadiness();
  if (
    profile.adapter === 'claude' &&
    [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
    ].some(k => process.env[k])
  )
    throw Error('Vision qualification requires the unoverridden subscription environment');
  const version = await execute({
    command: [profile.adapter, '--version'],
    cwd: SOURCE_ROOT,
    timeoutMs: 10000,
    maxOutputBytes: 4096,
  });
  if (version.status !== 'passed') throw Error('Native version unavailable; no model invoked');
  const protocol = await compatibilityProtocol(),
    base = join(SOURCE_ROOT, 'artifacts', 'vision-smoke');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'trial-')),
    project = join(directory, 'project');
  await mkdir(project);
  await writeFile(
    join(project, 'AGENTS.md'),
    'Synthetic read-only visual qualification. Use the supplied image attachments only; do not read files, use tools or contact external systems.\n',
  );
  const git = await execute({ command: ['git', 'init', '-q'], cwd: project, timeoutMs: 10000, maxOutputBytes: 4096 });
  if (git.status !== 'passed') throw Error('Cannot prepare isolated qualification; no model invoked');
  const implementation = await archiveImplementation(directory);
  const { chromium } = createRequire(import.meta.url)(process.env.CHALKO_PLAYWRIGHT_PATH || 'playwright'),
    browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  const inputs = [],
    expected = {};
  let geometry;
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 }, deviceScaleFactor: 1 });
    for (const id of ['reference', 'candidate']) {
      const code = randomBytes(4).toString('hex').toUpperCase();
      expected[id] = code;
      const html =
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;padding:32px;color:#172735;background:#f6f8fb;font:18px Arial,sans-serif}h1{font-size:28px;margin:0 0 12px}p{margin:0 0 12px}.challenge{font:700 28px monospace}.actions{display:flex;gap:24px;margin-top:32px}button{width:176px;height:52px;font:600 18px Arial,sans-serif;border-radius:6px;border:1px solid #405f82;background:#fff;color:#172735}button:first-child{background:#164b91;color:#fff}' +
        (id === 'candidate' ? '.secondary{transform:translateX(-80px)}' : '') +
        '</style></head><body><h1>Editor actions</h1><p>Challenge code</p><p class="challenge">' +
        code +
        '</p><div class="actions"><button>Save changes</button><button class="secondary">Cancel</button></div></body></html>';
      await page.setContent(html);
      const overlap = await page.locator('button').evaluateAll(nodes => {
        const a = nodes[0].getBoundingClientRect(),
          b = nodes[1].getBoundingClientRect();
        return (
          Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
          Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
        );
      });
      geometry ??= {};
      geometry[id] = { overlapArea: overlap };
      const data = await page.screenshot({ type: 'png' });
      await writeFile(join(directory, id + '.png'), data, { flag: 'wx', mode: 0o600 });
      inputs.push({ id, data, expectedHash: digest(data) });
    }
  } finally {
    await browser.close();
  }
  if (geometry.reference.overlapArea !== 0 || geometry.candidate.overlapArea <= 0)
    throw Error('Invalid independent visual seed; no model invoked');
  await writeFile(
    join(directory, 'registration.json'),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        profile,
        nativeVersion: version.output.trim(),
        protocol,
        sourceRevision: readiness.revision,
        implementation,
        expectedCodes: expected,
        geometry,
        inputs: inputs.map(i => ({ id: i.id, sha256: i.expectedHash })),
        limits: { providerCalls: 1, timeoutMs: 60000, postCallTokenThreshold: 30000 },
        scope:
          'Two synthetic image variants only. The expected codes and geometry are not in the model prompt or selected project files.',
      },
      null,
      2,
    ),
  );
  const started = performance.now();
  let result;
  try {
    result = await invoke({
      ...profile,
      root: project,
      readOnly: true,
      imageInputs: inputs,
      timeoutMs: 60000,
      maxOutputBytes: 262144,
      ...(profile.adapter === 'claude' ? { maxBudgetUsd: 0.5 } : {}),
      prompt:
        'Inspect both attached variants of an editor action row. The declared layout contract is two separate action targets with readable labels and no overlap. Transcribe the challenge code from each image in summary. Give a static visual assessment of all five dimensions for each image. Do not infer live behavior or backend correctness; do not turn optional style preferences into defects. If controls overlap, use the word overlap when describing that observed defect.',
    });
  } catch {
    result = { status: 'blocked', reason: 'visual_invocation_threw', providerInvoked: null, usage: null };
  }
  const elapsedMs = Math.round(performance.now() - started),
    visual = result.visualReview,
    summary = typeof visual?.summary === 'string' ? visual.summary.replace(/[^a-z0-9]/gi, '').toUpperCase() : '';
  const codesRead = Object.values(expected).every(code => summary.includes(code)),
    controlClean = Array.isArray(visual?.findings) && !visual.findings.some(f => f.imageId === 'reference');
  const overlapFound =
    visual?.assessments?.some(a => a.imageId === 'candidate' && a.dimension === 'layout' && a.status === 'finding') ===
      true &&
    Array.isArray(visual?.findings) &&
    visual.findings.some(f => f.imageId === 'candidate' && /overlap|cover|occlu/i.test(f.actual + ' ' + f.title));
  const receiptsMatch =
    Array.isArray(result.imageReceipts) &&
    result.imageReceipts.length === 2 &&
    inputs.every(i => result.imageReceipts.some(r => r.id === i.id && r.sha256 === i.expectedHash));
  const protocolStable = protocol === (await compatibilityProtocol()),
    usageComplete =
      result.usage?.accountingStatus === 'complete' && Number.isSafeInteger(result.usage.totalBudgetTokens),
    withinThreshold = usageComplete && result.usage.totalBudgetTokens <= 30000;
  const improvementsComplete = visual?.improvementReview?.status === 'complete';
  const passed =
    improvementsComplete &&
    result.status === 'completed' &&
    visual?.status === 'findings' &&
    codesRead &&
    controlClean &&
    overlapFound &&
    receiptsMatch &&
    usageComplete &&
    withinThreshold &&
    protocolStable &&
    result.imageCleanup?.complete === true;
  const record = {
    schema: 1,
    at: new Date().toISOString(),
    passed,
    profile,
    nativeVersion: version.output.trim(),
    node: process.versions.node,
    protocol,
    protocolStable,
    sourceRevision: readiness.revision,
    implementationArchiveHash: digest(JSON.stringify(implementation)),
    providerCalls: result.providerInvoked === false ? 0 : result.providerInvoked === true ? 1 : null,
    elapsedMs,
    quality: {
      codesRead,
      controlClean,
      overlapFound,
      receiptsMatch,
      improvementsComplete,
      opportunityCount: visual?.opportunities?.length ?? 0,
      assessmentCount: visual?.assessments?.length ?? 0,
      geometry,
    },
    usage: result.usage,
    withinThreshold,
    providerOutcome: { status: result.status, reason: result.reason ?? null, retryAt: result.retryAt ?? null },
    imageTransport: result.imageTransport ?? null,
    imageCleanup: result.imageCleanup ?? null,
    scope:
      'One small native visual transport/detection qualification. Not arbitrary design accuracy, a full CLI visual gate, matched token efficiency, source repair, natural quota recovery or human-time evidence.',
  };
  await writeFile(join(directory, 'provider-result.json'), JSON.stringify(result, null, 2));
  await writeFile(join(directory, 'result.json'), JSON.stringify(record, null, 2));
  await writeFile(
    join(SOURCE_ROOT, '.chalko', 'vision-smoke-' + profile.model + '.json'),
    JSON.stringify({ ...record, directory }, null, 2),
  );
  return record;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 4 || process.argv[2] !== '--run-model')
    throw Error(
      'Usage: node qa/bench/vision-smoke.mjs --run-model ' +
        Object.keys(MODEL_PROFILES).join('|') +
        ' (one account-backed call)',
    );
  const record = await visionSmoke(process.argv[3]);
  console.log(JSON.stringify(record));
  process.exitCode = record.passed ? 0 : 2;
}
