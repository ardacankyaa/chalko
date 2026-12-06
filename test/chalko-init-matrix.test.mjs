import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { discover, readPolicy } from '../scripts/chalko/discovery.mjs';
import { protectedValidationFiles } from '../scripts/chalko/protection.mjs';
import { productJourney } from '../scripts/chalko/product-journeys.mjs';
import { parseArguments } from '../scripts/chalko.mjs';

const CLI = join(process.cwd(), 'scripts/chalko.mjs');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const sha = v => createHash('sha256').update(v).digest('hex');

function runCli(args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }), err: '' };
  } catch (e) {
    return { code: e.status ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
}

test('chalko init goal-to-evidence matrix links criteria to checks read-only across preview, verified, stale and tampered states', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-matrix-'));
  const ext = await mkdtemp(join(tmpdir(), 'chalko-init-counter-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(ext, { recursive: true, force: true });
  });
  const counterFile = join(ext, 'count.txt');
  await writeFile(counterFile, '0');
  await writeFile(join(dir, 'app.js'), 'export const total = 10;\n');
  await writeFile(join(dir, 'ACCEPTANCE.md'), '# Order rules\nTotal must equal 10.\n');
  await writeFile(join(dir, 'REQUIREMENTS.md'), '# Extra requirements\nNot mapped yet.\n');
  await writeFile(
    join(dir, 'run-check.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs';\nconst p = ${JSON.stringify(counterFile)};\nwriteFileSync(p, String(Number(readFileSync(p, 'utf8')) + 1));\nconsole.log('check passed');\n`,
  );
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify(
      {
        checks: [{ id: 'test', command: ['node', 'run-check.mjs'] }],
        criteria: [
          { id: 'order-total', goal: 'Order total equals 10', criteriaPath: 'ACCEPTANCE.md', checkId: 'test' },
          { id: 'manual-ux', goal: 'Manual accessibility walkthrough', criteriaPath: 'ACCEPTANCE.md' },
          { id: 'missing-link', goal: 'Missing check target', checkId: 'does-not-exist' },
        ],
      },
      null,
      2,
    ),
  );

  // 1. Preview before audit: strictly read-only, no .chalko created, check not executed
  const previewRes = runCli(['init', dir, '--json']);
  assert.equal(previewRes.code, 0, previewRes.err);
  assert.equal(await readFile(counterFile, 'utf8'), '0', 'init preview must never execute checks');
  await assert.rejects(readFile(join(dir, '.chalko', 'task.json')), { code: 'ENOENT' });

  const preview = JSON.parse(previewRes.out);
  assert.equal(preview.checkpointStatus, 'none');
  assert.match(preview.revision, /^[a-f0-9]{64}$/);
  const previewCriterion = preview.matrix.find(r => r.source === 'criterion' && r.id === 'order-total');
  assert.ok(previewCriterion);
  assert.equal(previewCriterion.status, 'registered_not_run');
  assert.equal(previewCriterion.checkId, 'test');
  assert.equal(previewCriterion.evidence, null);
  assert.equal(preview.matrix.find(r => r.id === 'manual-ux').status, 'unmapped');
  assert.equal(preview.matrix.find(r => r.id === 'missing-link').status, 'unmapped');
  // ACCEPTANCE.md is referenced by criteria, while REQUIREMENTS.md remains unmapped as a criteria document
  assert.ok(!preview.matrix.some(r => r.source === 'criteria' && r.criteriaPath === 'ACCEPTANCE.md'));
  assert.equal(
    preview.matrix.find(r => r.source === 'criteria' && r.criteriaPath === 'REQUIREMENTS.md').status,
    'unmapped',
  );

  // 2. Trusted audit runs the check once and saves verifiable log evidence
  const auditRes = runCli(['audit', dir, '--checks-only', '--trust-checks']);
  assert.equal(auditRes.code, 2, auditRes.err); // checks-only stays Needs review
  assert.equal(await readFile(counterFile, 'utf8'), '1');

  // 3. Init reads and verifies saved evidence without running the check again
  const afterRes = runCli(['init', dir, '--json']);
  assert.equal(afterRes.code, 0, afterRes.err);
  assert.equal(await readFile(counterFile, 'utf8'), '1', 'init must not re-run checks');
  const after = JSON.parse(afterRes.out);
  assert.equal(after.checkpointStatus, 'present');
  const verifiedCheck = after.matrix.find(r => r.source === 'check' && r.checkId === 'test');
  const verifiedCriterion = after.matrix.find(r => r.source === 'criterion' && r.id === 'order-total');
  assert.equal(verifiedCheck.status, 'verified');
  assert.equal(verifiedCriterion.status, 'verified');
  assert.equal(verifiedCriterion.evidence.checkId, 'test');
  assert.equal(verifiedCriterion.evidence.revision, preview.revision);
  assert.equal(verifiedCriterion.evidence.currentRevision, preview.revision);
  assert.equal(verifiedCriterion.evidence.revisionMatches, true);
  assert.equal(verifiedCriterion.evidence.commandMatches, true);
  assert.equal(verifiedCriterion.evidence.logVerified, true);
  assert.equal(after.matrix.find(r => r.id === 'manual-ux').status, 'unmapped');
  assert.equal(after.matrix.find(r => r.id === 'missing-link').status, 'unmapped');

  const textRes = runCli(['init', dir]);
  assert.equal(textRes.code, 0, textRes.err);
  assert.match(textRes.out, new RegExp('Source revision:\\s*' + preview.revision.slice(0, 12)));
  assert.match(textRes.out, /Order total equals 10 \[verified\].*check: test/);
  assert.match(textRes.out, /Validation requires separate trust/);

  // 4. Modifying source marks prior evidence stale cleanly
  await writeFile(join(dir, 'app.js'), 'export const total = 20;\n');
  const staleRes = runCli(['init', dir, '--json']);
  assert.equal(staleRes.code, 0, staleRes.err);
  assert.equal(await readFile(counterFile, 'utf8'), '1');
  const stale = JSON.parse(staleRes.out);
  assert.notEqual(stale.revision, preview.revision);
  const staleCriterion = stale.matrix.find(r => r.source === 'criterion' && r.id === 'order-total');
  assert.equal(staleCriterion.status, 'stale');
  assert.equal(staleCriterion.evidence.revision, preview.revision);
  assert.equal(staleCriterion.evidence.currentRevision, stale.revision);
  assert.equal(staleCriterion.evidence.revisionMatches, false);
  assert.match(staleCriterion.reason, /stale/i);

  // 5. Restoring source + tampering with log marks evidence unverified_evidence (never verified)
  await writeFile(join(dir, 'app.js'), 'export const total = 10;\n');
  const logFiles = await readdir(join(dir, '.chalko', 'logs'));
  assert.ok(logFiles.length >= 1);
  await writeFile(join(dir, '.chalko', 'logs', logFiles[0]), '{"tampered":true}\n');
  const tampered = JSON.parse(runCli(['init', dir, '--json']).out);
  const tamperedCriterion = tampered.matrix.find(r => r.source === 'criterion' && r.id === 'order-total');
  assert.equal(tamperedCriterion.status, 'unverified_evidence');
  assert.equal(tamperedCriterion.evidence.logVerified, false);

  // 6. Pending mutation or corrupt checkpoint stays unverified without crashing
  const taskPath = join(dir, '.chalko', 'task.json');
  const savedTask = JSON.parse(await readFile(taskPath, 'utf8'));
  savedTask.pendingMutation = true;
  await writeFile(taskPath, JSON.stringify(savedTask));
  const pending = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(pending.matrix.find(r => r.id === 'order-total').status, 'unverified_evidence');

  await writeFile(taskPath, '{not-json');
  const corrupt = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(corrupt.checkpointStatus, 'unreadable');
  assert.ok(corrupt.checkpointWarning);
  assert.equal(corrupt.matrix.find(r => r.id === 'order-total').status, 'unverified_evidence');

  // Trust flag remains refused on init
  assert.throws(() => parseArguments(['init', dir, '--trust-checks']), /Usage/);
});

test('chalko init checks supervisor blocks, policyHash drift, nested npm check IDs and criteriaPath protection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'packages', 'web'), { recursive: true });
  await mkdir(join(dir, 'docs'), { recursive: true });
  await writeFile(join(dir, 'docs', 'RULES.md'), '# Rules\n');
  await writeFile(join(dir, 'packages', 'web', 'ok.mjs'), 'console.log("ok");\n');
  await writeFile(
    join(dir, 'packages', 'web', 'package.json'),
    JSON.stringify({ name: 'web', scripts: { test: 'node ok.mjs' } }),
  );
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      criteria: [
        { id: 'web-ok', goal: 'Web test passes', criteriaPath: 'docs/RULES.md', checkId: 'packages/web:test' },
      ],
    }),
  );

  const manifest = await discover(dir);
  assert.ok((await protectedValidationFiles(manifest)).includes('docs/RULES.md'));

  // Untrusted audit records blocked rather than failed
  assert.equal(runCli(['audit', dir, '--checks-only']).code, 2);
  const blocked = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(blocked.matrix.find(r => r.id === 'web-ok').status, 'blocked');

  // Trusted audit passes
  assert.equal(runCli(['audit', dir, '--new', '--checks-only', '--trust-checks']).code, 2);
  const verified = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(verified.matrix.find(r => r.id === 'web-ok').status, 'verified');

  // Unresolved supervisor journal blocks verified
  await mkdir(join(dir, '.chalko', 'supervisor'), { recursive: true });
  await writeFile(
    join(dir, '.chalko', 'supervisor', 'state.json'),
    JSON.stringify({
      schema: 1,
      root: verified.root,
      nonce: 'n1',
      taskId: 't1',
      phase: 'stopped',
      childTermination: { confirmed: false },
    }),
  );
  const supBlocked = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(supBlocked.matrix.find(r => r.id === 'web-ok').status, 'unverified_evidence');
  await rm(join(dir, '.chalko', 'supervisor'), { recursive: true, force: true });

  // Policy change (e.g. when chalko.config.json is gitignored) makes saved evidence stale
  await writeFile(join(dir, '.gitignore'), 'chalko.config.json\n');
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'add', '.gitignore', 'docs', 'packages']);
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      criteria: [
        { id: 'web-ok', goal: 'Web test passes cleanly', criteriaPath: 'docs/RULES.md', checkId: 'packages/web:test' },
      ],
    }),
  );
  // Re-audit cleanly first on git repo, then change only gitignored chalko.config.json
  assert.equal(runCli(['audit', dir, '--new', '--checks-only', '--trust-checks']).code, 2);
  assert.equal(JSON.parse(runCli(['init', dir, '--json']).out).matrix.find(r => r.id === 'web-ok').status, 'verified');
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      ui: false,
      criteria: [
        { id: 'web-ok', goal: 'Web test passes cleanly', criteriaPath: 'docs/RULES.md', checkId: 'packages/web:test' },
      ],
    }),
  );
  const policyStale = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(policyStale.matrix.find(r => r.id === 'web-ok').status, 'stale');
});

test('chalko init scenario verification rejects tampered PNGs, duplicate records and non-journey checks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-scen-hardening-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journeyRaw = {
    schema: 1,
    id: 'checkout-flow',
    criterion: 'Pay works.',
    steps: [{ action: 'assertVisible', target: { selector: '#ok' }, expected: true }],
  };
  await mkdir(join(dir, 'checks', 'added'), { recursive: true });
  await writeFile(join(dir, 'checks', 'added', 'checkout-flow.journey.json'), JSON.stringify(journeyRaw));
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="en"><p id="ok">ok</p></html>');
  await writeFile(
    join(dir, 'ui-runner.mjs'),
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inspectRepository } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'scripts/chalko/repository.mjs')).href)};
import { productJourney } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'scripts/chalko/product-journeys.mjs')).href)};
const manifest = await inspectRepository(process.cwd());
const plan = productJourney(JSON.parse(readFileSync('checks/added/checkout-flow.journey.json', 'utf8')));
const png = Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64');
mkdirSync('.chalko/captures', { recursive: true });
writeFileSync('.chalko/captures/main.png', png);
const packet = {
  schema: 1,
  revision: manifest.revision,
  capturedAt: new Date().toISOString(),
  views: [{ id: 'main', path: '.chalko/captures/main.png', sha256: createHash('sha256').update(png).digest('hex') }],
  interactionChecks: [{
    schema: 1,
    id: plan.id,
    criterion: plan.criterion,
    scenarioHash: plan.scenarioHash,
    sourceRevision: manifest.revision,
    passed: true,
    blockedRequests: [],
    steps: [{ action: 'assertVisible', target: plan.steps[0].target, actual: true, expected: true, passed: true }],
  }],
};
if (process.argv.includes('--duplicate')) packet.interactionChecks.push({...packet.interactionChecks[0],passed:false});
const text = JSON.stringify(packet);
writeFileSync('.chalko/captures/review.json', text);
console.log('CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(text).digest('hex'));
`,
  );
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({
      checks: [
        { id: 'runtime-ui', command: ['node', 'ui-runner.mjs'], journeys: true },
        { id: 'unit', command: ['node', '-e', '0'] },
      ],
      visualReview: { packet: '.chalko/captures/review.json', views: ['main'], criteria: 'Keep readable.' },
      criteria: [
        { id: 'scen-ok', goal: 'Checkout works', checkId: 'runtime-ui', scenarioId: 'checkout-flow' },
        { id: 'scen-nonjourney', goal: 'Wrong check type', checkId: 'unit', scenarioId: 'checkout-flow' },
      ],
    }),
  );

  assert.equal(runCli(['audit', dir, '--checks-only', '--trust-checks']).code, 2);
  const ok = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(ok.matrix.find(r => r.id === 'scen-ok').status, 'verified');
  assert.equal(ok.matrix.find(r => r.id === 'scen-nonjourney').status, 'unmapped');

  // Tamper PNG screenshot -> unverified_evidence
  await writeFile(join(dir, '.chalko', 'captures', 'main.png'), Buffer.from('corrupt'));
  const badPng = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(badPng.matrix.find(r => r.id === 'scen-ok').status, 'unverified_evidence');

  // Restore PNG and duplicate interactionChecks entry -> unverified_evidence
  await writeFile(join(dir, '.chalko', 'captures', 'main.png'), png);
  const configPath = join(dir, 'chalko.config.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.checks[0].command.push('--duplicate');
  await writeFile(configPath, JSON.stringify(config));
  assert.equal(runCli(['audit', dir, '--new', '--checks-only', '--trust-checks']).code, 2);
  const dup = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(dup.matrix.find(r => r.id === 'scen-ok').status, 'unverified_evidence');
});

test('chalko init verifies scenario links from source-bound journey capture packets and detects staleness and failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-scenario-'));
  const ext = await mkdtemp(join(tmpdir(), 'chalko-init-scenario-mode-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(ext, { recursive: true, force: true });
  });
  const modeFile = join(ext, 'mode.txt');
  await writeFile(modeFile, 'pass');

  const journeyRaw = {
    schema: 1,
    id: 'checkout-flow',
    criterion: 'Clicking pay confirms the order total.',
    steps: [
      { action: 'click', target: { role: 'button', name: 'Pay' } },
      { action: 'assertText', target: { selector: '#status' }, expected: 'Paid' },
    ],
  };
  await mkdir(join(dir, 'checks', 'added'), { recursive: true });
  await writeFile(join(dir, 'checks', 'added', 'checkout-flow.journey.json'), JSON.stringify(journeyRaw, null, 2));
  await writeFile(
    join(dir, 'index.html'),
    '<!doctype html><html lang="en"><title>Pay</title><button>Pay</button><p id="status">Ready</p></html>',
  );
  await writeFile(
    join(dir, 'ui-runner.mjs'),
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inspectRepository } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'scripts/chalko/repository.mjs')).href)};
import { productJourney } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'scripts/chalko/product-journeys.mjs')).href)};
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const manifest = await inspectRepository(process.cwd());
const plan = productJourney(JSON.parse(readFileSync('checks/added/checkout-flow.journey.json', 'utf8')));
const png = Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64');
mkdirSync('.chalko/captures', { recursive: true });
writeFileSync('.chalko/captures/main.png', png);
const passed = mode === 'pass';
const packet = {
  schema: 1,
  revision: manifest.revision,
  capturedAt: new Date().toISOString(),
  views: [{ id: 'main', path: '.chalko/captures/main.png', sha256: createHash('sha256').update(png).digest('hex') }],
  ...(mode === 'omit-journey' ? {} : {
    interactionChecks: [{
      schema: 1,
      id: plan.id,
      criterion: plan.criterion,
      scenarioHash: plan.scenarioHash,
      sourceRevision: manifest.revision,
      passed,
      blockedRequests: [],
      steps: [
        { action: 'click', target: plan.steps[0].target, passed: true },
        { action: 'assertText', target: plan.steps[1].target, expected: 'Paid', actual: passed ? 'Paid' : 'Error', passed },
      ],
    }],
  }),
};
const text = JSON.stringify(packet);
writeFileSync('.chalko/captures/review.json', text);
console.log('CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(text).digest('hex'));
if (!passed && mode === 'fail-check') process.exit(1);
`,
  );
  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify(
      {
        checks: [{ id: 'runtime-ui', command: ['node', 'ui-runner.mjs'], journeys: true }],
        visualReview: { packet: '.chalko/captures/review.json', views: ['main'], criteria: 'Keep controls readable.' },
        criteria: [
          {
            id: 'checkout-scenario',
            goal: 'Checkout journey completes',
            checkId: 'runtime-ui',
            scenarioId: 'checkout-flow',
          },
          { id: 'unknown-scenario', goal: 'Missing journey link', checkId: 'runtime-ui', scenarioId: 'nope' },
        ],
      },
      null,
      2,
    ),
  );

  // Passing run -> scenario criterion verified
  assert.equal(runCli(['audit', dir, '--checks-only', '--trust-checks']).code, 2);
  const ok = JSON.parse(runCli(['init', dir, '--json']).out);
  const verifiedScenario = ok.matrix.find(r => r.id === 'checkout-scenario');
  assert.equal(verifiedScenario.status, 'verified');
  assert.equal(verifiedScenario.evidence.scenarioId, 'checkout-flow');
  assert.equal(verifiedScenario.evidence.scenarioHash, productJourney(journeyRaw).scenarioHash);
  assert.equal(verifiedScenario.evidence.scenarioPassed, true);
  assert.equal(verifiedScenario.evidence.packet, '.chalko/captures/review.json');
  assert.equal(ok.matrix.find(r => r.id === 'unknown-scenario').status, 'unmapped');

  const packetPath = join(dir, '.chalko/captures/review.json');
  const packetText = await readFile(packetPath, 'utf8');
  await writeFile(packetPath, packetText + '\n');
  const changedPacket = JSON.parse(runCli(['init', dir, '--json']).out).matrix.find(r => r.id === 'checkout-scenario');
  assert.equal(changedPacket.status, 'unverified_evidence');
  assert.match(changedPacket.reason, /linked check seal/);
  await writeFile(packetPath, packetText);

  // Editing journey invalidates scenario evidence as stale
  const updatedJourney = { ...journeyRaw, criterion: 'Updated expectation.' };
  await writeFile(join(dir, 'checks', 'added', 'checkout-flow.journey.json'), JSON.stringify(updatedJourney, null, 2));
  const stale = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(stale.matrix.find(r => r.id === 'checkout-scenario').status, 'stale');

  // Re-run with failing journey -> failed
  await writeFile(modeFile, 'fail-check');
  assert.equal(runCli(['audit', dir, '--new', '--checks-only', '--trust-checks']).code, 2);
  const failed = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(failed.matrix.find(r => r.id === 'checkout-scenario').status, 'failed');

  // Re-run with missing journey record inside packet -> unverified_evidence
  await writeFile(modeFile, 'omit-journey');
  assert.equal(runCli(['audit', dir, '--new', '--checks-only', '--trust-checks']).code, 2);
  const missingRecord = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.equal(missingRecord.matrix.find(r => r.id === 'checkout-scenario').status, 'unverified_evidence');
});

test('readPolicy and discover reject malformed or escaping criteria mappings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'app.js'), 'export const x = 1;\n');

  for (const criteria of [
    'not-an-array',
    [{ id: 'a', goal: 'ok', extra: 1 }],
    [{ id: 'bad id', goal: 'ok' }],
    [{ id: 'a', goal: '   ' }],
    [
      { id: 'a', goal: 'one' },
      { id: 'a', goal: 'duplicate' },
    ],
    [{ id: 'a', goal: 'escape', criteriaPath: '../secret.md' }],
    [{ id: 'a', goal: 'bad check', checkId: 'bad check!' }],
    [{ id: 'a', goal: 'bad scenario', scenarioId: 'bad:scenario' }],
  ]) {
    await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ criteria }));
    await assert.rejects(readPolicy(dir), /Invalid configured criteria/);
  }

  await writeFile(
    join(dir, 'chalko.config.json'),
    JSON.stringify({ criteria: [{ id: 'a', goal: 'Missing doc', criteriaPath: 'NONEXISTENT.md' }] }),
  );
  await assert.rejects(discover(dir), /inventoried repository path/);
});
