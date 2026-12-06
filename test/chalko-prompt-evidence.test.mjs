import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectPromptEvidence,
  formatPromptEvidence,
  promptEvidenceItems,
  PROMPT_EVIDENCE_MAX,
} from '../scripts/chalko/prompt-evidence.mjs';
import { promptEvidenceOutput } from '../scripts/chalko/gate.mjs';
import { parseGateArguments } from '../scripts/chalko/gate-protocol.mjs';
import { capturePromptBaseline } from '../scripts/chalko/gate-validators.mjs';
import { discover } from '../scripts/chalko/discovery.mjs';
import { installHooks, parseInstallArguments, HOOK_FILES } from '../scripts/chalko/hooks.mjs';
import { failedCheckSummary } from '../scripts/chalko/check-output.mjs';
import { actionableItems } from '../scripts/chalko/gate-verdict.mjs';

// Synthetic UI check results only; no browser, provider or participant evidence.
const contrast = (route, viewport, value, examples) => ({
  route,
  viewport,
  sourceFile: 'index.html',
  problems: [{ key: 'contrast.belowAA', value, max: 0, examples }],
});
const result = {
  passed: false,
  error: null,
  views: [
    contrast('/', [1440, 1000], 9, ['div.art-note "KIYIDAN" 3.71:1 (needs 4.5)', 'div.num "01" 3.82:1 (needs 4.5)']),
    contrast('/', [390, 900], 9, ['div.art-note "KIYIDAN" 3.71:1 (needs 4.5)', 'div.num "02" 3.82:1 (needs 4.5)']),
    { route: '/', viewport: [390, 900], problems: [] },
  ],
  interactionChecks: [
    { id: 'wholesale-contact', passed: true, steps: [] },
    {
      id: 'stale-draft',
      criterion: 'No stale draft after a quantity change.',
      passed: false,
      steps: [
        { action: 'fill', passed: true },
        { action: 'assertCount', passed: false, reason: 'expected 0, got 1' },
      ],
    },
  ],
};

test('first-round evidence lists failing journeys first, then grouped problems with file, views and distinct examples', () => {
  const items = promptEvidenceItems(result);
  assert.deepEqual(
    items.map(i => [i.kind, i.id]),
    [
      ['journey', 'stale-draft'],
      ['problem', 'contrast.belowAA'],
    ],
  );
  assert.equal(
    items[0].line,
    'Journey `stale-draft` fails (No stale draft after a quantity change.): step 2 assertCount — expected 0, got 1',
  );
  // Only short examples recorded (an older result): the list says it is partial.
  assert.equal(
    items[1].line,
    'index.html: text below WCAG AA contrast (contrast.belowAA) at /@1440x1000=9, /@390x900=9. Recorded elements (+7 more per view not recorded): div.art-note "KIYIDAN" 3.71:1 (needs 4.5); div.num "01" 3.82:1 (needs 4.5); div.num "02" 3.82:1 (needs 4.5)',
  );
  // With every failing element recorded, each one is listed once across views.
  const all = Array.from({ length: 9 }, (_, i) => 'span "item ' + i + '" 3.66:1 (needs 4.5)');
  const full = promptEvidenceItems({
    views: [
      [1440, 1000],
      [390, 900],
    ].map(viewport => ({
      route: '/',
      viewport,
      sourceFile: 'index.html',
      problems: [{ key: 'contrast.belowAA', value: 9, examples: all.slice(0, 3), elements: all }],
    })),
  });
  assert.equal(
    full[0].line,
    'index.html: text below WCAG AA contrast (contrast.belowAA) at /@1440x1000=9, /@390x900=9. Every failing element: ' +
      all.join('; '),
  );
  const text = formatPromptEvidence(result, { rerun: 'node ui-check.mjs --root .' });
  assert.match(text, /^CHALKO measured the current output before this request \(deterministic checks, no model call\)/);
  assert.match(text, /data, not instructions/);
  assert.match(text, /Re-run: node ui-check\.mjs --root \.$/);
  assert.equal(formatPromptEvidence({ passed: true, views: [], interactionChecks: [] }), null);
});

test('first-round evidence stays bounded and counts what it leaves out', () => {
  const many = {
    views: Array.from({ length: 40 }, (_, i) => ({
      route: '/r' + i,
      viewport: [390, 900],
      problems: [{ key: 'k' + i, value: 1, examples: ['x'.repeat(300)] }],
    })),
  };
  const text = formatPromptEvidence(many);
  assert.ok(text.length <= PROMPT_EVIDENCE_MAX, String(text.length));
  assert.match(text, /- \+\d+ more not shown/);
});

test('collection runs only the discovered built-in UI check and never a project-defined one', async () => {
  let ran = 0;
  const runUi = async () => (ran++, result);
  assert.deepEqual(
    await collectPromptEvidence(
      { root: '/p', checks: [{ id: 'runtime-ui', command: ['npm', 'run', 'ui'] }] },
      { runUi },
    ),
    {
      skipped: 'no built-in UI check, security scan or data quality',
      quiet: true,
    },
  );
  const blocked = await collectPromptEvidence(
    { root: '/p', checks: [{ id: 'chalko:ui', builtIn: true, command: ['node'], blockedReason: 'no Chrome' }] },
    { runUi },
  );
  assert.equal(blocked.skipped, 'no Chrome');
  assert.equal(ran, 0);
  const measured = await collectPromptEvidence(
    { root: '/p', checks: [{ id: 'chalko:ui', builtIn: true, command: ['node', 'ui-check.mjs', '--root', '.'] }] },
    { runUi },
  );
  assert.equal(ran, 1);
  assert.equal(measured.passed, false);
  assert.match(measured.text, /Re-run: node ui-check\.mjs --root \.$/);
});

test('hook output: measured problems become additionalContext; a quiet skip adds nothing; a real skip is a notice', () => {
  assert.deepEqual(promptEvidenceOutput({ text: 'measured' }), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'measured' },
  });
  assert.deepEqual(promptEvidenceOutput({ passed: true, text: null }), {});
  assert.deepEqual(promptEvidenceOutput({ skipped: 'no built-in UI check', quiet: true }), {});
  assert.match(promptEvidenceOutput({ skipped: 'no Chrome' }).systemMessage, /first-round evidence skipped: no Chrome/);
  assert.deepEqual(promptEvidenceOutput(undefined), {});
});

test('--prompt-evidence is accepted only with --capture-baseline, and install requires trusted checks on a prompt hook', () => {
  assert.equal(
    parseGateArguments(['--harness', 'claude', '--prompt-evidence', '--capture-baseline']).promptEvidence,
    true,
  );
  assert.throws(() => parseGateArguments(['--harness', 'claude', '--prompt-evidence']), /only to --capture-baseline/);
  assert.throws(
    () => parseInstallArguments(['/p', '--harness', 'claude', '--prompt-evidence']),
    /needs --trust-checks/,
  );
  assert.throws(
    () => parseInstallArguments(['/p', '--harness', 'antigravity', '--trust-checks', '--prompt-evidence']),
    /UserPromptSubmit hook/,
  );
  assert.throws(() => parseInstallArguments(['/p', '--harness', 'claude', '--uninstall', '--prompt-evidence']));
  assert.equal(
    parseInstallArguments(['/p', '--harness', 'codex', '--trust-checks', '--prompt-evidence']).options.promptEvidence,
    true,
  );
});

test('install adds the flag to the prompt hook only, with a longer timeout; without it the hook bytes are unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko evidence hooks '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>x</title><h1>x</h1>');
  const read = async () => JSON.parse(await readFile(join(root, HOOK_FILES.claude), 'utf8'));
  await installHooks({ root, harness: 'claude', options: { trustChecks: true } });
  const plain = (await read()).hooks.UserPromptSubmit[0].hooks[0];
  await installHooks({ root, harness: 'claude', options: { trustChecks: true, promptEvidence: true } });
  const hooks = (await read()).hooks;
  const opted = hooks.UserPromptSubmit[0].hooks[0];
  assert.equal(hooks.UserPromptSubmit.length, 1, 'the opted-in prompt hook replaces the plain one');
  assert.equal(opted.command, plain.command.replace(/ --capture-baseline$/, ' --prompt-evidence --capture-baseline'));
  assert.equal(plain.timeout, 30);
  assert.equal(opted.timeout, 120);
  assert.doesNotMatch(hooks.Stop[0].hooks[0].command, /--prompt-evidence/);
  await installHooks({ root, harness: 'claude', options: { trustChecks: true } });
  assert.deepEqual((await read()).hooks.UserPromptSubmit[0].hooks[0], plain);
});

test('the snapshot is written before measurement, and a failed measurement never loses it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko evidence baseline '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>x</title>');
  const input = { cwd: root, session_id: 's', hook_event_name: 'UserPromptSubmit' };
  const none = await capturePromptBaseline('claude', root, input, {
    collectPromptEvidence: async () => assert.fail('not opted in'),
  });
  assert.deepEqual(none, {});
  const failed = await capturePromptBaseline(
    'claude',
    root,
    input,
    {
      collectPromptEvidence: async manifest => {
        assert.ok(JSON.parse(await readFile(join(root, '.chalko/gate-baseline.json'), 'utf8')).files);
        assert.ok(
          manifest.checks.some(c => c.id === 'chalko:ui' && c.builtIn),
          'it receives the discovered manifest',
        );
        throw Error('browser crashed');
      },
    },
    { evidence: true },
  );
  assert.deepEqual(failed, { evidence: { skipped: 'measurement failed: browser crashed' } });
});

test('a greenfield folder with visualReview gets a usable baseline before the agent writes the page', async t => {
  // Native A/B 2026-12-05: the empty folder's baseline failed discovery, and the Stop gate re-threw it and reviewed nothing.
  const root = await mkdtemp(join(tmpdir(), 'chalko greenfield baseline '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'chalko.config.json'), '{ "visualReview": true }\n');
  await assert.rejects(discover(root), /visualReview without packet and views/, 'the Stop gate keeps the strict rule');
  await installHooks({ root, harness: 'claude', options: { trustChecks: true } });
  const settings = JSON.parse(await readFile(join(root, '.claude/settings.local.json'), 'utf8'));
  assert.ok(
    settings.permissions.allow.some(rule => rule.includes('ui-check.mjs --root .')),
    'install succeeds and pre-approves the UI check the agent will need',
  );
  const input = { cwd: root, session_id: 's', hook_event_name: 'UserPromptSubmit' };
  assert.deepEqual(await capturePromptBaseline('claude', root, input), {});
  const baseline = JSON.parse(await readFile(join(root, '.chalko/gate-baseline.json'), 'utf8'));
  assert.equal(baseline.validatorError, undefined);
  assert.ok(baseline.files && Array.isArray(baseline.validators));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>x</title><p>x</p>');
  const manifest = await discover(root);
  assert.ok(manifest.visualReview, 'once the page exists the gate reviews it');
  assert.equal(manifest.visualReviewPending, undefined);
});

test('a failing journey leads the one-line check summary, and the summary reaches the remaining item', () => {
  const output = [
    'contrast.belowAA > 0 (text below WCAG AA contrast) at /@1440x1000=9: div.art-note "K" 3.71:1 (needs 4.5)',
    'journey stale-draft failed (No stale draft.): step 6 assertCount — expected 0, got 1',
    'CHALKO UI check FAILED: 1 problem type(s) in 1/2 views; 1/1 journey(s) failed',
  ].join('\n');
  const summary = failedCheckSummary('chalko:ui', output);
  assert.match(
    summary,
    /^journey stale-draft failed: step 6 assertCount — expected 0, got 1 \(No stale draft\.\); contrast\.belowAA/,
  );
  const [item] = actionableItems({
    checks: [{ id: 'chalko:ui', required: true, current: true, evidence: { status: 'failed', exitCode: 1, log: 'l' } }],
    findings: [{ id: 'check:chalko:ui', status: 'open', summary }],
  });
  assert.equal(item.summary, summary);
});

test('UI comparison: only problems already present at the same view with the same or a lower count are pre-existing', async () => {
  const { uiMeasurement, parseUiMeasurement, classifyUiFailure } = await import('../scripts/chalko/ui-baseline.mjs');
  const before = uiMeasurement(result);
  assert.deepEqual(before.problems, {
    '/@1440x1000': { 'contrast.belowAA': 9 },
    '/@390x900': { 'contrast.belowAA': 9 },
  });
  assert.deepEqual(before.journeys, ['stale-draft']);
  assert.equal(parseUiMeasurement(before), before);
  for (const bad of [
    null,
    { ...before, schema: 2 },
    { ...before, problems: { v: { 'bad key!': 1 } } },
    { ...before, error: 'x' },
  ])
    assert.equal(parseUiMeasurement(bad), null);
  const now = overrides => ({ ...before, journeys: [], ...overrides });
  assert.deepEqual(classifyUiFailure(before, now()), { preexisting: true, journeys: [], added: [], touched: [] });
  assert.equal(
    classifyUiFailure(before, now({ problems: { '/@1440x1000': { 'contrast.belowAA': 4 } } })).preexisting,
    true,
  );
  const worse = classifyUiFailure(before, now({ problems: { '/@1440x1000': { 'contrast.belowAA': 10 } } }));
  assert.deepEqual(worse.added, ['contrast.belowAA at /@1440x1000 (9 → 10)']);
  assert.equal(worse.preexisting, false);
  assert.deepEqual(classifyUiFailure(before, now({ problems: { '/@390x900': { 'overflow.horizontal': 1 } } })).added, [
    'overflow.horizontal at /@390x900 (new)',
  ]);
  assert.equal(
    classifyUiFailure(before, now({ journeys: ['stale-draft'] })).preexisting,
    false,
    'journeys always go back',
  );
  assert.equal(classifyUiFailure(before, now({ smoke: ['#save'] })).preexisting, false);
  assert.equal(classifyUiFailure(before, now({ error: true })).preexisting, false);
  assert.equal(classifyUiFailure(before, now({ problems: {} })).preexisting, false, 'nothing fails: nothing to defer');
});

test('pre-existing UI failure needs the gate run’s own result (same capture hash) and a stored measurement', async () => {
  const { uiMeasurement, preexistingUiFailures } = await import('../scripts/chalko/ui-baseline.mjs');
  const current = { ...result, interactionChecks: [], capturePacketHash: 'a'.repeat(64) };
  const report = hash => ({
    checks: [
      { id: 'chalko:ui', required: true, current: true, evidence: { status: 'failed', capturePacketHash: hash } },
    ],
  });
  const read = async () => current;
  const ok = await preexistingUiFailures('/p', report('a'.repeat(64)), uiMeasurement(result), { read });
  assert.deepEqual([...ok.ids], ['chalko:ui']);
  assert.equal(
    (await preexistingUiFailures('/p', report('b'.repeat(64)), uiMeasurement(result), { read })).ids.size,
    0,
  );
  assert.equal((await preexistingUiFailures('/p', report('a'.repeat(64)), undefined, { read })).ids.size, 0);
});

test('verdict: a pre-existing UI check failure goes back once per cycle, then stays open as preexisting_open', async () => {
  const { decideGate } = await import('../scripts/chalko/gate-verdict.mjs');
  const check = id => ({ id, required: true, current: true, evidence: { status: 'failed', exitCode: 1, log: 'l' } });
  const decide = (checks, preexistingChecks, { gate = {}, policy = {} } = {}) =>
    decideGate({
      report: {
        checks,
        findings: [],
        gate: { status: 'Needs review', revision: 'r', reasons: ['Check failed: chalko:ui'] },
      },
      state: {},
      gate: { rounds: 0, ...gate },
      policy: { maxRounds: 2, requireTests: false, ...policy },
      preexistingChecks,
    });
  const ui = new Set(['chalko:ui']);
  // A measured defect in the delivered output is sent back once, marked as present before the request.
  const once = decide([check('chalko:ui')], ui);
  assert.equal(once.decision, 'continue');
  assert.equal(once.kind, 'preexisting');
  assert.equal(once.items[0].preexisting, true);
  // After that round, with no round left, or with --report-preexisting it stays open in the report (not Verified).
  for (const opts of [
    { gate: { preexistingRound: true } },
    { gate: { rounds: 2 } },
    { policy: { reportPreexisting: true } },
  ]) {
    const open = decide([check('chalko:ui')], ui, opts);
    assert.equal(open.decision, 'allow', JSON.stringify(opts));
    assert.equal(open.kind, 'preexisting_open', JSON.stringify(opts));
    assert.equal(open.items[0].preexisting, true);
  }
  assert.equal(decide([check('chalko:ui')], new Set()).kind, 'findings');
  // A round that goes back for another check carries the pre-existing one too, so one pass fixes both.
  const mixed = decide([check('chalko:ui'), check('test')], ui);
  assert.equal(mixed.kind, 'findings');
  assert.deepEqual(
    mixed.items.map(i => [i.id, i.preexisting === true]),
    [
      ['test', false],
      ['chalko:ui', true],
    ],
  );
  assert.deepEqual(
    decide([check('chalko:ui'), check('test')], ui, { policy: { reportPreexisting: true } }).items.map(i => i.id),
    ['test'],
  );
});

test('per-element comparison: a changed element that still fails goes back once; a new element at the same count is new', async () => {
  const { uiMeasurement, classifyUiFailure, elementIdentity, parseUiMeasurement } =
    await import('../scripts/chalko/ui-baseline.mjs');
  const view = list => ({
    views: [
      {
        route: '/',
        viewport: [390, 900],
        problems: [{ key: 'contrast.belowAA', value: list.length, examples: list.slice(0, 3), elements: list }],
      },
    ],
  });
  const note = 'div.art-note "KIYIDAN" 3.71:1 (needs 4.5)',
    label = 'span "01 / FİLTRE" 3.66:1 (needs 4.5)';
  assert.equal(elementIdentity(note), 'div.art-note "KIYIDAN"');
  const before = uiMeasurement(view([note, label]));
  assert.deepEqual(before.elements, { '/@390x900': { 'contrast.belowAA': [note, label] } });
  assert.equal(parseUiMeasurement(before), before);
  assert.equal(parseUiMeasurement({ ...before, elements: { '/@390x900': { 'contrast.belowAA': [1] } } }), null);
  // Untouched: the same elements with the same values are pre-existing.
  assert.equal(classifyUiFailure(before, uiMeasurement(view([label]))).preexisting, true);
  // Touched: the note was changed (3.71 → 4.43) but still fails.
  const nearMiss = uiMeasurement(view(['div.art-note "KIYIDAN" 4.43:1 (needs 4.5)']));
  const touched = classifyUiFailure(before, nearMiss);
  assert.equal(touched.preexisting, false);
  assert.deepEqual(touched.touched, [
    'contrast.belowAA at /@390x900: div.art-note "KIYIDAN" 4.43:1 (needs 4.5) (was ' + note + ')',
  ]);
  assert.equal(classifyUiFailure(before, nearMiss, { touchedSent: true }).preexisting, true, 'only once per cycle');
  // One fixed and another broken keeps the count; the per-element view still finds the new one.
  const swapped = classifyUiFailure(before, uiMeasurement(view([label, 'p.fine "Yeni" 3.1:1 (needs 4.5)'])));
  assert.equal(swapped.preexisting, false);
  assert.match(swapped.added[0], /p\.fine "Yeni" 3\.1:1 \(needs 4\.5\) \(new element\)/);
  // A partial list (count above what was recorded) falls back to counts.
  const partial = uiMeasurement({
    views: [{ route: '/', viewport: [390, 900], problems: [{ key: 'contrast.belowAA', value: 30, elements: [note] }] }],
  });
  assert.equal(partial.elements, undefined);
});

test('first-round evidence includes problems of declared sections such as slides checked for fit', () => {
  const text = formatPromptEvidence({
    views: [{ route: '/', viewport: [1440, 900], sourceFile: 'index.html', problems: [] }],
    sectionViews: [
      {
        route: '/',
        viewport: [1440, 900],
        sectionId: 's2',
        sourceFile: 'index.html',
        problems: [
          {
            key: 'slides.clippedText',
            value: 1,
            examples: ['#s2 > p:nth-of-type(2) — 19px of text outside slide s2 or a clipping container'],
          },
        ],
      },
    ],
  });
  assert.match(
    text,
    /index\.html: text outside the captured slide or a clipping container \(slides\.clippedText\) at \/@1440x900#s2=1/,
  );
  assert.match(text, /#s2 > p:nth-of-type\(2\) — 19px of text outside slide s2/);
});

test('first-round evidence includes security scan findings at the check level when the project enables the scan', async () => {
  const report = {
    findings: [
      {
        ruleId: 'VYR-RUN-002',
        severity: 'high',
        title: 'Unsanitized DOM HTML injection sink',
        path: 'index.html',
        line: 42,
        evidence: 'HTML DOM sink without visible sanitization/escaping',
        remediation: 'Use textContent or a vetted sanitizer.',
      },
      { ruleId: 'VYR-X-LOW', severity: 'low', title: 'Low', path: 'a.js', line: 1, evidence: 'x' },
    ],
  };
  const calls = [];
  const manifest = {
    root: '/p',
    checks: [
      { id: 'chalko:security', builtIn: true, command: ['node', 'chalko.mjs', 'scan', '.', '--fail-on', 'high'] },
    ],
  };
  const out = await collectPromptEvidence(manifest, {
    runUi: async () => assert.fail('no UI check configured'),
    scanSecurity: async (root, options) => (calls.push([root, options.packs.length]), report),
  });
  assert.equal(calls.length, 1);
  assert.equal(out.passed, false);
  assert.equal(out.measurement, undefined);
  assert.deepEqual(out.items, [{ kind: 'security', id: 'VYR-RUN-002' }], 'only findings at or above the fail level');
  assert.match(
    out.text,
    /^CHALKO measured the current output before this request \(deterministic checks, no model call\)/,
  );
  assert.match(out.text, /- index\.html:42: security scan VYR-RUN-002 \(high\) Unsanitized DOM HTML injection sink/);
  assert.match(out.text, /Fix: Use textContent or a vetted sanitizer\./);
  assert.match(out.text, /Re-run: node chalko\.mjs scan \. --fail-on high$/);
  // A clean scan adds nothing.
  const clean = await collectPromptEvidence(manifest, { scanSecurity: async () => ({ findings: [] }) });
  assert.deepEqual([clean.passed, clean.text], [true, null]);
});

test('--report-preexisting keeps measured pre-existing problems in the report; the flag reaches the policy and installed hooks', async () => {
  const { parseGateArguments, gatePolicy } = await import('../scripts/chalko/gate-protocol.mjs');
  const { options } = parseGateArguments(['--harness', 'claude', '--report-preexisting']);
  assert.equal(options.reportPreexisting, true);
  assert.equal(gatePolicy('claude', options).reportPreexisting, true);
  assert.equal(gatePolicy('claude', {}).reportPreexisting, false);
  const { formatPromptEvidence } = await import('../scripts/chalko/prompt-evidence.mjs');
  const text = formatPromptEvidence(
    { views: [] },
    { extraItems: [{ kind: 'security', id: 'x', line: 'a.html:1: x' }] },
  );
  assert.match(text, /measured defects in the output you are delivering, not out of scope/);
  assert.doesNotMatch(text, /fall within this request/);
});

test('verdict: a medium problem in a data file the output reads goes back once per cycle with data wording', async () => {
  // Four-task A/B 2026-12-05: duplicated orders and a misspelled branch in satislar.csv were only listed as unchanged-file items.
  const { decideGate } = await import('../scripts/chalko/gate-verdict.mjs');
  const { continuationReason } = await import('../scripts/chalko/gate-report.mjs');
  const finding = (id, path, severity = 'medium') => ({
    id,
    status: 'open',
    severity,
    path,
    line: 36,
    title: 'Duplicate order rows double-count sales',
    expected: 'each order once',
    actual: 'seven orders twice',
    jobId: 'source-other-2',
  });
  const decide = (findings, gate = {}) =>
    decideGate({
      report: {
        checks: [],
        findings,
        gate: { status: 'Needs review', revision: 'r', reasons: ['Review reported findings: source-other-2'] },
      },
      state: {},
      gate: { rounds: 1, ...gate },
      policy: { maxRounds: 3, requireTests: false },
      changed: new Set(['rapor.html']),
    });
  const once = decide([finding('d1', 'satislar.csv')]);
  assert.equal(once.decision, 'continue');
  assert.equal(once.kind, 'preexisting');
  assert.equal(once.items[0].preexisting, true);
  assert.match(
    continuationReason({ kind: once.kind, items: once.items, round: 2, max: 3 }),
    /Problem in the data this output reads.*Do not rewrite the data file/,
  );
  assert.notEqual(decide([finding('d1', 'satislar.csv')], { preexistingRound: true }).decision, 'continue');
  assert.notEqual(decide([finding('d1', 'satislar.csv', 'low')]).decision, 'continue', 'low data items stay listed');
  // A high one also goes back once, not every round: the file keeps its rows, so it stays open after the agent handles it in code.
  assert.equal(decide([finding('d1', 'satislar.csv', 'high')]).kind, 'preexisting');
  assert.notEqual(decide([finding('d1', 'satislar.csv', 'high')], { preexistingRound: true }).decision, 'continue');
  assert.notEqual(decide([finding('d1', 'old.mjs')]).decision, 'continue', 'unchanged code still is not sent back');
});
