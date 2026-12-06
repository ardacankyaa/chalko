import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatEvidenceCard } from '../scripts/chalko/evidence-card.mjs';
import { parseObserveConfig, matchGlobPath, evaluateObserveRules } from '../scripts/chalko/observe-rules.mjs';
import {
  isWeakSourceFinding,
  selectWeakSourceFindings,
  parseVerificationResponse,
  verifyTargetedFindings,
} from '../scripts/chalko/finding-verifier.mjs';
import { discover } from '../scripts/chalko/discovery.mjs';
import { createTask, loadTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
import { productJourney } from '../scripts/chalko/product-journeys.mjs';
import { sealed } from '../scripts/chalko/harness-seals.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
import { parseGateArguments } from '../scripts/chalko/gate-protocol.mjs';
import { parseInstallArguments, gateHookCommand } from '../scripts/chalko/hooks.mjs';

const CLI = join(process.cwd(), 'scripts/chalko.mjs');
const sha = v => createHash('sha256').update(v).digest('hex');
const MINIMAL_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

async function makeTempProject(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-card-obs-ver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content);
  }
  return dir;
}

test('Evidence Card distinguishes UI threshold pass from visually inspected slides/views and verified browser journeys', () => {
  const withoutVisualCard = formatEvidenceCard(
    {
      files: 4,
      reviewedScopes: 2,
      totalScopes: 2,
      gate: { status: 'Verified', revision: 'abc123def456789' },
      checks: [
        { id: 'test', required: true, current: true, evidence: { status: 'passed', exitCode: 0 } },
        { id: 'chalko:ui', required: true, current: true, evidence: { status: 'passed', exitCode: 0 } },
      ],
      visualReview: { configured: false, status: 'not_configured', views: [], imageReceipts: [] },
      scopeCoverage: {
        totalScopes: 2,
        unreviewedScopes: [],
        uiRenderedViews: ['root-1440x1000', 'root-390x900'],
        uiInteractionChecks: [],
      },
      findings: [],
      coverageLimits: [],
    },
    {
      state: {
        options: { adapter: 'claude', checksOnly: false, models: { standard: { model: 'claude-sonnet-5-5' } } },
      },
    },
  );
  assert.match(withoutVisualCard, /## CHALKO Evidence Card — \*\*Verified\*\*/);
  assert.match(
    withoutVisualCard,
    /Threshold UI check \(`chalko:ui`\):\*\* passed — rendered `root-1440x1000`, `root-390x900`/,
  );
  assert.match(withoutVisualCard, /Visually reviewed screens\/slides:\*\* None/);
  assert.match(withoutVisualCard, /Verified browser journeys \(`\*\.journey\.json`\):\*\* None executed/);

  const withVisualAndJourneys = formatEvidenceCard(
    {
      files: 5,
      reviewedScopes: 2,
      totalScopes: 2,
      gate: { status: 'Needs review', revision: 'rev987654321000' },
      stopReason: 'Structural layout issue on slide 2',
      checks: [{ id: 'chalko:ui', required: true, current: true, evidence: { status: 'passed', exitCode: 0 } }],
      visualReview: {
        configured: true,
        status: 'findings',
        verificationStage: 'final_post_edit',
        imageReceipts: [
          { id: 'root-1440x1000', width: 1440, height: 1000 },
          { id: 'root-1440x1000--slide-2', width: 1200, height: 675 },
        ],
        interactionEvidence: {
          checks: [{ id: 'booking-flow', criterion: 'Pick service and slot', passed: true }],
        },
      },
      findings: [
        {
          id: 'vf-1',
          severity: 'high',
          viewId: 'root-1440x1000--slide-2',
          region: 'Center slide body',
          title: 'Slide 2 repeats card grid',
          structuralRevision: 'Replace cards with a single benchmark table.',
          status: 'open',
        },
      ],
      coverageLimits: [],
    },
    {
      state: {
        options: {
          adapter: 'antigravity',
          visualReviewAdapter: 'codex',
          visualReviewModels: { standard: { model: 'gpt-6-astra' } },
        },
      },
      observe: {
        triggered: [
          {
            id: 'web-flow',
            matchedFiles: ['web/index.html'],
            missing: ['visualReview'],
            note: 'UI visual pass needed',
          },
        ],
      },
      targetedVerification: {
        checked: 2,
        confirmed: ['f1'],
        rejected: ['f2'],
        uncertain: [],
      },
    },
  );
  assert.match(withVisualAndJourneys, /visual-reviewer: `codex\/gpt-6-astra`/);
  assert.match(withVisualAndJourneys, /`root-1440x1000--slide-2` \(1200x675\) \[final_post_edit\]/);
  assert.match(withVisualAndJourneys, /Verified browser journeys \(1\/1 passed\):\*\* `booking-flow` passed/);
  assert.match(withVisualAndJourneys, /Structural revision: Replace cards with a single benchmark table/);
  assert.match(withVisualAndJourneys, /### Observe Mode Preview \(Non-Blocking\)/);
  assert.match(withVisualAndJourneys, /### Targeted Stop-Hook Finding Verification/);
});

test('chalko status --card prints Evidence Card with status exit code and rejects --card --json', async t => {
  const dir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'card-cli-app', version: '1.0.0' }),
    'index.html': '<!doctype html><html><body><h1>Hi</h1></body></html>',
  });
  const state = await createTask(dir, 'audit', { adapter: 'claude', checksOnly: true, trustChecks: true });
  await saveTask(state);

  let cardCaptured = { code: null, stdout: '' };
  try {
    execFileSync(process.execPath, [CLI, 'status', dir, '--card'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    cardCaptured = { code: err.status, stdout: err.stdout };
  }
  assert.equal(cardCaptured.code, 2); // status on Needs review exits 2
  assert.match(cardCaptured.stdout, /## CHALKO Evidence Card — \*\*Needs review\*\*/);
  assert.match(cardCaptured.stdout, /`checks-only`: source code was not model-reviewed\./);

  let captured = { code: null, stdout: '' };
  try {
    execFileSync(process.execPath, [CLI, 'status', dir, '--markdown'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    captured = { code: err.status, stdout: err.stdout };
  }
  assert.equal(captured.code, 2);
  assert.match(captured.stdout, /## CHALKO Evidence Card — \*\*Needs review\*\*/);
  assert.match(captured.stdout, /`checks-only`: source code was not model-reviewed\./);

  assert.throws(
    () => execFileSync(process.execPath, [CLI, 'status', dir, '--card', '--json'], { encoding: 'utf8', stdio: 'pipe' }),
    /Command failed/,
  );
});

test('observe rules validate safely, preserve reviewPolicyHash, and emit non-blocking gate preview + gate-report card', async t => {
  assert.deepEqual(parseObserveConfig(undefined), []);
  assert.throws(() => parseObserveConfig({ match: '../secret/*', require: ['ui'] }), /relative POSIX glob/);
  assert.throws(() => parseObserveConfig({ match: 'web/**', require: ['unknown'] }), /require must use/);
  assert.equal(matchGlobPath('web/components/Hero.tsx', 'web/**'), true);
  assert.equal(matchGlobPath('src/server.mjs', 'web/**'), false);

  const dir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'observe-app', version: '1.0.0' }),
    'web/app.js': 'export const ok = true;\n',
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'unit', command: ['node', '-e', 'process.exit(0)'] }],
      observe: {
        id: 'web-ux',
        match: ['web/**'],
        require: ['ui', 'visualReview', 'journeys'],
        note: 'Web edits need UI check, visual review, and a journey.',
      },
    }),
  });
  const m1 = await discover(dir);
  assert.equal(m1.observeRules.length, 1);

  const evalRes = evaluateObserveRules(m1.observeRules, {
    changedFiles: new Set(['web/app.js']),
    report: {
      checks: [{ id: 'unit', required: true, current: true, evidence: { status: 'passed', exitCode: 0 } }],
      visualReview: { configured: false },
    },
    manifest: m1,
  });
  assert.equal(evalRes.scope, 'session');
  assert.equal(evalRes.triggered.length, 1);
  assert.deepEqual(evalRes.triggered[0].missing, ['ui', 'visualReview', 'journeys']);

  const st = await createTask(dir, 'audit', { adapter: 'claude', checksOnly: true, trustChecks: true });
  await saveTask(st);
  const statusRep = await statusReport(st);
  assert.equal(statusRep.observe.triggered.length, 1);

  await rm(join(dir, '.chalko'), { recursive: true, force: true });
  const gateRes = await runGate({
    harness: 'claude',
    root: dir,
    input: { session_id: 's-obs', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    options: { checksOnly: true, trustChecks: true, requireTests: false },
  });
  assert.equal(gateRes.decision, 'allow');
  assert.equal(gateRes.observe.triggered.length, 1);
  assert.deepEqual(gateRes.observe.triggered[0].missing, ['ui', 'visualReview', 'journeys']);

  const gateMd = await readFile(join(dir, '.chalko/gate-report.md'), 'utf8');
  assert.match(gateMd, /## Observe mode \(would-block preview\)/);
  assert.match(gateMd, /## Shareable evidence card/);
  assert.match(gateMd, /Rule `web-ux` matched `web\/app\.js`/);

  // Adding observe rule leaves reviewPolicyHash unchanged relative to config without observe.
  const withoutObsDir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'observe-app', version: '1.0.0' }),
    'web/app.js': 'export const ok = true;\n',
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'unit', command: ['node', '-e', 'process.exit(0)'] }],
    }),
  });
  const m2 = await discover(withoutObsDir);
  assert.equal(m2.reviewPolicyHash, m1.reviewPolicyHash);
});

test('targeted Stop-hook verification flags, parses fail-safely, and stops false-positive loops while preserving Verified honesty', async t => {
  assert.equal(parseGateArguments(['--harness', 'claude', '--verify-findings']).options.verifyFindings, true);
  assert.equal(parseInstallArguments(['--harness', 'claude', '--verify-findings']).options.verifyFindings, true);
  assert.match(
    gateHookCommand({ harness: 'claude', root: process.cwd(), options: { verifyFindings: true } }),
    /--verify-findings/,
  );

  const parsedStrict = parseVerificationResponse(
    JSON.stringify({
      verdicts: [
        {
          id: 'f1',
          status: 'rejected',
          reason: 'Null guard already on line 2',
          evidence: 'src/app.mjs:2 returns early',
        },
        { id: 'f2', status: 'rejected', reason: '', evidence: '' }, // lacks reason/evidence -> uncertain
      ],
    }),
    ['f1', 'f2', 'f3'],
  );
  assert.equal(parsedStrict[0].status, 'rejected');
  assert.equal(parsedStrict[1].status, 'uncertain');
  assert.equal(parsedStrict[2].status, 'uncertain');

  const dir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'verify-findings-app', version: '1.0.0' }),
    'src/app.mjs': 'export function greet(x) {\n  if (!x) return "";\n  return String(x);\n}\n',
    'chalko.config.json': JSON.stringify({
      verifyFindings: true,
      checks: [{ id: 'unit', command: ['node', '-e', 'process.exit(0)'] }],
    }),
  });
  const manifest = await discover(dir);
  const weakFinding = {
    id: 'weak-src-1',
    type: 'finding',
    origin: 'source',
    path: 'src/app.mjs',
    line: 3,
    severity: 'high',
    title: 'Uncaught null dereference on x',
    expected: 'Return empty string for falsy x',
    actual: 'x is dereferenced',
    evidence: ['line 3 accesses x'], // 1 evidence, 0 repro steps -> weak candidate
    reproduction: [],
    status: 'open',
    revision: manifest.revision,
    jobId: 'source-0',
  };
  assert.equal(isWeakSourceFinding(weakFinding, { reviews: [] }, [weakFinding]), true);
  assert.equal(
    isWeakSourceFinding(
      weakFinding,
      { reviews: [{ secondOpinion: true, status: 'completed', findings: ['weak-src-1'] }] },
      [weakFinding],
    ),
    false,
  );
  assert.equal(isWeakSourceFinding(weakFinding, { reviews: [] }, [weakFinding, { type: 'check', id: 'unit' }]), false);

  // Full verifyTargetedFindings call rejection + fail-safe confirmation path.
  const state = await createTask(dir, 'audit', { adapter: 'claude', trustChecks: true, maxAgentCalls: 4 });
  state.manifest = manifest;
  state.calls = 1;
  const rejectedRes = await verifyTargetedFindings({
    state,
    candidates: selectWeakSourceFindings([weakFinding], state),
    invokeAgent: async () => ({
      status: 'completed',
      usage: { scope: 'call', inputTokens: 80, outputTokens: 20, cachedInputTokens: 0, cacheWriteInputTokens: 0 },
      route: { model: 'claude-sonnet-5-5' },
      text: JSON.stringify({
        verdicts: [
          {
            id: 'weak-src-1',
            status: 'rejected',
            reason: 'Line 2 returns early when !x, so falsy inputs never reach line 3.',
            evidence: 'src/app.mjs:2 `if (!x) return "";`',
          },
        ],
      }),
    }),
  });
  assert.deepEqual(rejectedRes.rejected, ['weak-src-1']);
  assert.equal(state.calls, 2);
  assert.equal(state.usage.totalBudgetTokens, 100);

  // Now run full runGate with pre-populated Needs review state + weak finding and mocked runTask / verifyTargetedFindings:
  const gateState = await createTask(dir, 'audit', { adapter: 'claude', trustChecks: true }, { origin: 'gate' });
  gateState.origin = 'gate';
  gateState.status = 'needs_review';
  gateState.manifest = manifest;
  gateState.revision = manifest.revision;
  gateState.findings = [{ ...weakFinding }];
  await mkdir(join(dir, '.chalko/logs'), { recursive: true });
  await writeFile(join(dir, '.chalko/logs/c1.json'), '{}');
  gateState.evidence = [
    await sealed(gateState, {
      checkId: 'unit',
      status: 'passed',
      exitCode: 0,
      revision: manifest.revision,
      endRevision: manifest.revision,
      cwd: manifest.root,
      cwdHash: sha(manifest.root),
      command: manifest.checks[0].command,
      startedAt: new Date(Date.now() - 1000).toISOString(),
      finishedAt: new Date().toISOString(),
      log: '.chalko/logs/c1.json',
      logHash: sha('{}'),
    }),
  ];
  await saveTask(gateState);

  let verifyInvoked = 0;
  const gateRes = await runGate({
    harness: 'claude',
    root: dir,
    input: { session_id: 's-ver', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    options: { trustChecks: true, requireTests: false, verifyFindings: true },
    deps: {
      runTask: async s => s,
      statusReport: async s => ({
        gate: { status: 'Needs review', revision: s.revision, scope: '1 check', reasons: ['Unresolved findings'] },
        checks: [{ id: 'unit', required: true, current: true, evidence: s.evidence[0] }],
        findings: s.findings,
        reviewedScopes: 1,
        totalScopes: 1,
        visualReview: { configured: false, status: 'not_configured', views: [], imageReceipts: [] },
        scopeCoverage: { totalScopes: 1, unreviewedScopes: [] },
        accepted: [],
        coverageLimits: [],
      }),
      verifyTargetedFindings: async ({ candidates }) => {
        verifyInvoked++;
        return {
          checked: candidates.length,
          confirmed: [],
          rejected: candidates.map(c => c.id),
          uncertain: [],
          verdicts: candidates.map(c => ({
            id: c.id,
            status: 'rejected',
            reason: 'Early guard handles falsy input',
            evidence: 'src/app.mjs:2',
          })),
        };
      },
    },
  });
  assert.equal(verifyInvoked, 1);
  assert.equal(gateRes.decision, 'allow');
  assert.equal(gateRes.kind, 'filtered_findings');
  assert.equal(gateRes.status, 'Needs review'); // Never upgrades to Verified!
  assert.match(gateRes.message, /Targeted finding verification rejected 1/);

  const gateMd = await readFile(join(dir, '.chalko/gate-report.md'), 'utf8');
  assert.match(gateMd, /## Targeted finding verification/);
  assert.match(gateMd, /Early guard handles falsy input/);
});

test('stale ui-check.json or unbound capture packets never leak views/journeys when runtime-ui exits 0 without a fresh capture', async t => {
  const rawJourney = {
    schema: 1,
    id: 'booking-flow',
    criterion: 'User submits booking',
    steps: [{ action: 'assertVisible', target: { selector: '#book-btn' }, expected: true }],
  };
  const journeyPlan = productJourney(rawJourney);
  const dir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'stale-ui-app', version: '1.0.0' }),
    'web/app.js': 'export const ok = true;\n',
    'checks/added/booking-flow.journey.json': JSON.stringify(rawJourney, null, 2),
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', 'process.exit(0)'], journeys: true }],
      observe: {
        id: 'web-journeys',
        match: ['web/**'],
        require: ['ui', 'journeys'],
      },
    }),
  });

  // Plant stale .chalko/ui/ui-check.json and unbound .chalko/captures/chalko-ui.json from an older run.
  await mkdir(join(dir, '.chalko/ui'), { recursive: true });
  await mkdir(join(dir, '.chalko/captures'), { recursive: true });
  await writeFile(
    join(dir, '.chalko/ui/ui-check.json'),
    JSON.stringify({
      schema: 1,
      check: 'chalko:ui',
      views: [{ id: 'root-1440x1000', screenshotHash: sha('stale') }],
      interactionChecks: [{ id: 'booking-flow', criterion: journeyPlan.criterion, passed: true }],
    }),
  );
  await writeFile(
    join(dir, '.chalko/captures/chalko-ui.json'),
    JSON.stringify({
      schema: 1,
      producer: 'chalko:ui',
      revision: 'stale-revision',
      capturedAt: new Date(Date.now() - 60000).toISOString(),
      checkPassed: true,
      views: [{ id: 'root-1440x1000', path: '.chalko/captures/chalko-ui-root-1440x1000.png', sha256: sha('stale') }],
      interactionChecks: [
        {
          id: 'booking-flow',
          criterion: journeyPlan.criterion,
          scenarioHash: journeyPlan.scenarioHash,
          sourceRevision: 'stale-revision',
          passed: true,
          steps: [
            { action: 'assertVisible', target: { selector: '#book-btn' }, expected: true, actual: true, passed: true },
          ],
          blockedRequests: [],
          elapsedMs: 120,
        },
      ],
    }),
  );

  const gateRes = await runGate({
    harness: 'claude',
    root: dir,
    input: { session_id: 's-stale-ui', cwd: dir, hook_event_name: 'Stop', stop_hook_active: false },
    options: { checksOnly: true, trustChecks: true, requireTests: false },
  });
  assert.equal(gateRes.decision, 'allow');
  assert.equal(gateRes.observe.triggered.length, 1);
  assert.deepEqual(gateRes.observe.triggered[0].missing, ['journeys']);

  const saved = await loadTask(dir);
  const report = await statusReport(saved);
  assert.deepEqual(report.scopeCoverage.uiRenderedViews, []);
  assert.deepEqual(report.scopeCoverage.uiInteractionChecks, []);
  const card = formatEvidenceCard(report, { state: saved, observe: report.observe });
  assert.match(card, /\*\*Threshold UI check \(`runtime-ui`\):\*\* passed$/m);
  assert.match(card, /\*\*Verified browser journeys \(`\*\.journey\.json`\):\*\* None executed/);

  // Now simulate a current capture packet with a real PNG on disk and matching sealed check hash.
  const shotPath = join(dir, '.chalko/captures/chalko-ui-root-1440x1000.png');
  await writeFile(shotPath, MINIMAL_PNG);
  const startedAt = new Date(Date.now() - 2000).toISOString();
  const capturedAt = new Date(Date.now() - 1000).toISOString();
  const finishedAt = new Date().toISOString();
  const boundPacket = JSON.stringify({
    schema: 1,
    producer: 'chalko:ui',
    revision: saved.revision,
    capturedAt,
    checkPassed: true,
    views: [{ id: 'root-1440x1000', path: '.chalko/captures/chalko-ui-root-1440x1000.png', sha256: sha(MINIMAL_PNG) }],
    interactionChecks: [
      {
        id: 'booking-flow',
        criterion: journeyPlan.criterion,
        scenarioHash: journeyPlan.scenarioHash,
        sourceRevision: saved.revision,
        passed: true,
        steps: [
          { action: 'assertVisible', target: { selector: '#book-btn' }, expected: true, actual: true, passed: true },
        ],
        blockedRequests: [],
        elapsedMs: 120,
      },
    ],
  });
  await writeFile(join(dir, '.chalko/captures/chalko-ui.json'), boundPacket);
  await mkdir(join(dir, '.chalko/logs'), { recursive: true });
  await writeFile(join(dir, '.chalko/logs/ui-bound.json'), '{}');
  saved.evidence.push(
    await sealed(saved, {
      checkId: 'runtime-ui',
      command: saved.manifest.checks[0].command,
      cwd: saved.manifest.root,
      cwdHash: sha(saved.manifest.root),
      status: 'passed',
      exitCode: 0,
      revision: saved.revision,
      endRevision: saved.revision,
      startedAt,
      finishedAt,
      log: '.chalko/logs/ui-bound.json',
      logHash: sha('{}'),
      capturePacketHash: sha(boundPacket),
      ...(saved.manifest.checks[0].journeysHash
        ? {
            journeysHash: saved.manifest.checks[0].journeysHash,
            endJourneysHash: saved.manifest.checks[0].journeysHash,
          }
        : {}),
    }),
  );
  await saveTask(saved);

  const freshReport = await statusReport(saved);
  assert.deepEqual(freshReport.scopeCoverage.uiRenderedViews, ['root-1440x1000']);
  assert.deepEqual(freshReport.scopeCoverage.uiInteractionChecks, [
    { id: 'booking-flow', criterion: journeyPlan.criterion, passed: true },
  ]);
  assert.equal(freshReport.observe.triggered.length, 0);
  const freshCard = formatEvidenceCard(freshReport, { state: saved, observe: freshReport.observe });
  assert.match(freshCard, /— rendered `root-1440x1000`/);

  // Modifying or deleting the PNG file drops the view from renderedViews and the Evidence Card.
  await writeFile(shotPath, Buffer.concat([MINIMAL_PNG, Buffer.from([0])]));
  const mutatedReport = await statusReport(saved);
  assert.deepEqual(mutatedReport.scopeCoverage.uiRenderedViews, []);
  const mutatedCard = formatEvidenceCard(mutatedReport, { state: saved, observe: mutatedReport.observe });
  assert.doesNotMatch(mutatedCard, /rendered `root-1440x1000`/);

  await rm(shotPath, { force: true });
  const deletedReport = await statusReport(saved);
  assert.deepEqual(deletedReport.scopeCoverage.uiRenderedViews, []);
  const deletedCard = formatEvidenceCard(deletedReport, { state: saved, observe: deletedReport.observe });
  assert.doesNotMatch(deletedCard, /rendered `root-1440x1000`/);
});

test('custom visualReview.packet resolves rendered PNG views for Evidence Card and drops them if PNG disappears', async t => {
  const dir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'custom-packet-ui', version: '1.0.0' }),
    'web/index.html': '<!doctype html><html><body><h1>Hero</h1></body></html>',
    'chalko.config.json': JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', '-e', 'process.exit(0)'] }],
      visualReview: {
        packet: '.chalko/captures/custom-ui.json',
        views: ['hero-1440x1000'],
        preset: 'service-page',
      },
    }),
  });
  const state = await createTask(dir, 'audit', { adapter: 'claude', checksOnly: true, trustChecks: true });
  await mkdir(join(dir, '.chalko/captures'), { recursive: true });
  await mkdir(join(dir, '.chalko/logs'), { recursive: true });
  const pngRel = '.chalko/captures/custom-hero.png';
  const pngAbs = join(dir, pngRel);
  await writeFile(pngAbs, MINIMAL_PNG);

  const startedAt = new Date(Date.now() - 2000).toISOString();
  const capturedAt = new Date(Date.now() - 1000).toISOString();
  const finishedAt = new Date().toISOString();
  const customPacket = JSON.stringify({
    schema: 1,
    producer: 'runtime-ui',
    revision: state.revision,
    capturedAt,
    checkPassed: true,
    views: [{ id: 'hero-1440x1000', path: pngRel, sha256: sha(MINIMAL_PNG) }],
  });
  await writeFile(join(dir, '.chalko/captures/custom-ui.json'), customPacket);
  await writeFile(join(dir, '.chalko/logs/custom-ui.json'), '{}');
  state.evidence.push(
    await sealed(state, {
      checkId: 'runtime-ui',
      command: state.manifest.checks[0].command,
      cwd: state.manifest.root,
      cwdHash: sha(state.manifest.root),
      status: 'passed',
      exitCode: 0,
      revision: state.revision,
      endRevision: state.revision,
      startedAt,
      finishedAt,
      log: '.chalko/logs/custom-ui.json',
      logHash: sha('{}'),
      capturePacketHash: sha(customPacket),
    }),
  );
  await saveTask(state);

  const okReport = await statusReport(state);
  assert.deepEqual(okReport.scopeCoverage.uiRenderedViews, ['hero-1440x1000']);
  const okCard = formatEvidenceCard(okReport, { state });
  assert.match(okCard, /— rendered `hero-1440x1000`/);

  await rm(pngAbs, { force: true });
  const missingPngReport = await statusReport(state);
  assert.deepEqual(missingPngReport.scopeCoverage.uiRenderedViews, []);
  const missingPngCard = formatEvidenceCard(missingPngReport, { state });
  assert.doesNotMatch(missingPngCard, /rendered `hero-1440x1000`/);
});

test('targeted verifier rejects missing source, unverifiable citations, and conflicting verdicts conservatively', async t => {
  const sourceFiles = [
    { path: 'src/app.mjs', content: 'export function f(x) {\n  if (!x) return "";\n  return x;\n}\n' },
  ];
  const candidates = [{ id: 'f1', path: 'src/app.mjs', line: 3 }];

  // Vague prose without path:line stays uncertain.
  const vague = parseVerificationResponse(
    JSON.stringify({ verdicts: [{ id: 'f1', status: 'rejected', reason: 'looks fine', evidence: 'no issues' }] }),
    ['f1'],
    { candidates, sourceFiles },
  );
  assert.equal(vague[0].status, 'uncertain');

  // Out-of-bounds line or foreign file stays uncertain.
  const badLine = parseVerificationResponse(
    JSON.stringify({
      verdicts: [{ id: 'f1', status: 'rejected', reason: 'unreachable', evidence: 'src/app.mjs:999 stops earlier' }],
    }),
    ['f1'],
    { candidates, sourceFiles },
  );
  assert.equal(badLine[0].status, 'uncertain');

  const wrongFile = parseVerificationResponse(
    JSON.stringify({
      verdicts: [{ id: 'f1', status: 'rejected', reason: 'guarded', evidence: 'src/other.mjs:1' }],
    }),
    ['f1'],
    { candidates, sourceFiles },
  );
  assert.equal(wrongFile[0].status, 'uncertain');

  // Conflicting verdicts for the same finding must downgrade to uncertain, never keep the first rejection.
  const conflict = parseVerificationResponse(
    JSON.stringify({
      verdicts: [
        { id: 'f1', status: 'rejected', reason: 'guarded', evidence: 'src/app.mjs:2 returns early' },
        { id: 'f1', status: 'confirmed', reason: 'actually crashes', evidence: 'src/app.mjs:3 dereferences x' },
      ],
    }),
    ['f1'],
    { candidates, sourceFiles },
  );
  assert.equal(conflict[0].status, 'uncertain');
  assert.match(conflict[0].reason, /Conflicting/);

  // Candidates whose file is absent from manifest/scope never dispatch invokeAgent or charge state.calls.
  const dir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'verify-missing-src', version: '1.0.0' }),
    'src/app.mjs': sourceFiles[0].content,
  });
  const state = await createTask(dir, 'audit', { adapter: 'codex', trustChecks: true, maxAgentCalls: 4 });
  state.manifest = await discover(dir);
  let callsMade = 0;
  const missingSrcRes = await verifyTargetedFindings({
    state,
    candidates: [
      {
        id: 'f-missing',
        type: 'finding',
        origin: 'source',
        path: 'src/untracked.mjs',
        line: 5,
        severity: 'medium',
        evidence: [],
      },
    ],
    invokeAgent: async () => {
      callsMade++;
      return {
        status: 'completed',
        text: JSON.stringify({
          verdicts: [{ id: 'f-missing', status: 'rejected', reason: 'looks fine', evidence: 'no issues' }],
        }),
      };
    },
  });
  assert.equal(callsMade, 0);
  assert.equal(state.calls, 0);
  assert.equal(missingSrcRes.checked, 0);
  assert.equal(missingSrcRes.skippedReason, 'source_unavailable');
  assert.deepEqual(missingSrcRes.uncertain, ['f-missing']);
});

test('targeted verifier charges task usage, stage/callLedger accounting, and honors remaining deadline', async t => {
  const dir = await makeTempProject(t, {
    'package.json': JSON.stringify({ name: 'verify-accounting', version: '1.0.0' }),
    'src/app.mjs': 'export function greet(x) {\n  if (!x) return "";\n  return String(x);\n}\n',
  });
  const state = await createTask(dir, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    maxAgentCalls: 5,
    maxTokens: 500,
    maxMinutes: 1,
  });
  state.manifest = await discover(dir);
  const candidate = {
    id: 'weak-acc-1',
    type: 'finding',
    origin: 'source',
    path: 'src/app.mjs',
    line: 3,
    severity: 'medium',
    title: 'Missing null check',
    evidence: ['line 3'],
    reproduction: [],
  };

  let observedTimeoutMs = null;
  const fakeNow = () => 1_700_000_000_000;
  const res = await verifyTargetedFindings({
    state,
    candidates: [candidate],
    deadline: fakeNow() + 100,
    now: fakeNow,
    invokeAgent: async req => {
      observedTimeoutMs = req.timeoutMs;
      return {
        status: 'completed',
        usage: { scope: 'call', inputTokens: 80, outputTokens: 20 },
        text: JSON.stringify({
          verdicts: [
            {
              id: 'weak-acc-1',
              status: 'rejected',
              reason: 'Early return handles falsy input',
              evidence: 'src/app.mjs:2 returns empty string',
            },
          ],
        }),
      };
    },
  });
  assert.equal(observedTimeoutMs, 100); // Bounded strictly to remaining 100 ms, never stretched to 5000 ms.
  assert.deepEqual(res.rejected, ['weak-acc-1']);
  assert.equal(state.calls, 1);
  assert.equal(state.usage.inputTokens, 80);
  assert.equal(state.usage.outputTokens, 20);
  assert.equal(state.usage.totalBudgetTokens, 100);
  assert.equal(state.usageByStage['finding-verification'].calls, 1);
  assert.equal(state.usageByStage['finding-verification'].totalBudgetTokens, 100);
  assert.equal(state.usageByStage['finding-verification'].auxiliary, true);
  assert.equal(state.callLedger.length, 1);
  assert.equal(state.callLedger[0].stage, 'finding-verification');
  assert.equal(state.callLedger[0].tokens, 100);

  // Unknown usage increments unknownCalls + unknownUsageStages, and enforces token cap afterward.
  await verifyTargetedFindings({
    state,
    candidates: [candidate],
    deadline: fakeNow() + 1000,
    now: fakeNow,
    invokeAgent: async () => ({ status: 'completed', text: '{"verdicts":[]}' }),
  });
  assert.equal(state.usage.unknownCalls, 1);
  assert.equal(state.unknownUsageStages['finding-verification'], 1);

  let postUnknownDispatched = 0;
  const stoppedRes = await verifyTargetedFindings({
    state,
    candidates: [candidate],
    deadline: fakeNow() + 1000,
    now: fakeNow,
    invokeAgent: async () => {
      postUnknownDispatched++;
      return { status: 'completed', text: '{"verdicts":[]}' };
    },
  });
  assert.equal(postUnknownDispatched, 0);
  assert.equal(stoppedRes.skippedReason, 'usage_unknown_under_cap');
});
