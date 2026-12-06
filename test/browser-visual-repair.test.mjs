import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createTask, runTask, loadTask, statusReport, saveTask } from '../scripts/chalko/harness.mjs';
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  ),
  sha = s => createHash('sha256').update(s).digest('hex');
// A changed synthetic capture gets its own receipt after the fixture repair.
const repairedPng = Buffer.concat([png, Buffer.from([0])]);
const original = '.action-secondary { transform: translateX(-80px); }\n',
  fixed = '.action-secondary { transform: translateX(0px); }\n';
async function fixture(t, { mode = 'fix', style = original, ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'style.css'), style);
  await writeFile(join(root, 'app.mjs'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: {
        packet: '.chalko/captures/review.json',
        views: ['desktop'],
        criteria: 'Both action buttons must remain distinct.',
      },
    }),
  );
  return createTask(root, mode, { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 20, ...options });
}
function boundaries(s, { diagnosisVariant, repairContent = fixed, diagnosisHook, freezeCapture = false } = {}) {
  const currentCapture = async () =>
    !freezeCapture && (await readFile(join(s.root, 'style.css'), 'utf8')) === fixed ? repairedPng : png;
  const counts = { source: 0, visual: 0, diagnosis: 0, proposal: 0, check: 0 };
  const deps = {
    executeCheck: async ({ command }) => {
      counts.check++;
      const startedAt = new Date().toISOString();
      await mkdir(join(s.root, '.chalko/captures'), { recursive: true });
      const image = await currentCapture();
      await writeFile(join(s.root, '.chalko/captures/desktop.png'), image);
      const captureText = JSON.stringify({
        schema: 1,
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        views: [{ id: 'desktop', path: '.chalko/captures/desktop.png', sha256: sha(image) }],
      });
      await writeFile(join(s.root, '.chalko/captures/review.json'), captureText);
      return {
        command,
        status: 'passed',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
        output:
          'Synthetic fixture capture. No actual browser/model observation.' +
          '\n' +
          'CHALKO_CAPTURE_SHA256 ' +
          createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      const usage = { inputTokens: 10, outputTokens: 5 };
      if (o.purpose === 'visual-review') {
        counts.visual++;
        const broken = (await readFile(join(s.root, 'style.css'), 'utf8')) !== fixed,
          image = await currentCapture();
        return {
          status: 'completed',
          usage,
          imageCleanup: { complete: true },
          imageReceipts: [{ id: 'desktop', sha256: sha(image), width: 1, height: 1, bytes: image.length }],
          text: JSON.stringify({
            reviewedImages: ['desktop'],
            improvementReviews: [
              { imageId: 'desktop', status: 'reviewed', observation: 'Synthetic improvement coverage.' },
            ],
            opportunities: [],
            assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
              dimension => ({
                imageId: 'desktop',
                dimension,
                status: broken && dimension === 'layout' ? 'finding' : 'pass',
                observation: 'Synthetic visual response for pipeline testing.',
              }),
            ),
            findings: broken
              ? [
                  {
                    imageId: 'desktop',
                    dimension: 'layout',
                    severity: 'high',
                    title: 'Secondary action overlaps primary',
                    expected: 'Separate action targets',
                    actual: 'Secondary action covers the primary',
                    reproduction: ['Open declared desktop view', 'Inspect action row'],
                  },
                ]
              : [],
            summary: 'Synthetic inspection result',
            limits: ['Not a real provider or browser judgment.'],
          }),
        };
      }
      if (o.purpose === 'visual-diagnosis') {
        counts.diagnosis++;
        assert.equal(o.readOnly, true);
        assert.equal(o.imageInputs, undefined);
        if (diagnosisHook) {
          const r = await diagnosisHook(o);
          if (r) return r;
        }
        const issues = JSON.parse(o.prompt.split('Visual findings: ')[1].split('\n')[0]),
          code = await readFile(join(s.root, 'style.css'), 'utf8');
        const d = {
          visualFindingId: issues[0].id,
          path: 'style.css',
          line: 1,
          sourceHash: sha(code),
          anchor: code.trim(),
          reason: 'The negative horizontal translation moves the secondary action into the primary target.',
          reproduction: ['Inspect the translated secondary action'],
          evidence: ['style.css:1 contains the horizontal transform'],
        };
        if (diagnosisVariant === 'omit-hash') delete d.sourceHash;
        if (diagnosisVariant === 'hash') d.sourceHash = 'a'.repeat(64);
        if (diagnosisVariant === 'anchor') d.anchor = 'an invented source anchor';
        if (diagnosisVariant === 'line') {
          d.line = 99;
          delete d.sourceHash;
        }
        if (diagnosisVariant === 'miscounted-line') d.line = 99;
        if (diagnosisVariant === 'foreign') d.path = '../outside.css';
        if (diagnosisVariant === 'protected') {
          d.path = 'chalko.config.json';
          const b = await readFile(join(s.root, d.path));
          d.sourceHash = sha(b);
          d.anchor = b.toString();
        }
        const unmapped =
          diagnosisVariant === 'unmapped'
            ? [
                {
                  visualFindingId: issues[0].id,
                  reason: 'Insufficient causal evidence for an authorized source change.',
                },
              ]
            : [];
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            diagnoses: unmapped.length ? [] : [d],
            unmapped,
            reviewedFiles: [d.path],
            reviewedCriteria: [],
            summary: 'Synthetic source-grounded diagnosis',
          }),
        };
      }
      if (o.purpose === 'edit-proposal') {
        counts.proposal++;
        const code = await readFile(join(s.root, 'style.css'), 'utf8');
        return {
          status: 'completed',
          usage,
          text: JSON.stringify({
            edits: [{ path: 'style.css', expectedHash: sha(code), content: repairContent }],
            summary: 'Synthetic authorized source repair',
          }),
        };
      }
      counts.source++;
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
      return {
        status: 'completed',
        usage,
        text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'Synthetic clean source response' }),
      };
    },
  };
  return { deps, counts };
}
test('a visual-only defect is source-grounded, repaired and rechecked in new captures before verification', async t => {
  const s = await fixture(t),
    { deps, counts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), fixed);
  assert.equal(counts.diagnosis, 1);
  assert.equal(counts.proposal, 1);
  assert.equal(counts.check, 2);
  assert.equal(counts.visual, 2);
  assert.equal(s.visualDiagnoses.length, 1);
  const finding = s.findings.find(f => f.origin === 'visual');
  assert.ok(finding);
  assert.equal(finding.status, 'resolved');
  assert.equal(finding.path, 'style.css');
  assert.equal(finding.sourceAnchor, original.trim());
  assert.equal((await statusReport(s)).metrics.verifiedResolvedFindings, 1);
  const calls = s.calls;
  await runTask(s, deps);
  assert.equal(s.calls, calls);
});
test('a clean raw visual response on unchanged pixels cannot close the mapped defect', async t => {
  const s = await fixture(t, { maxIterations: 1 }),
    { deps, counts } = boundaries(s, { freezeCapture: true });
  await runTask(s, deps);
  const report = await statusReport(s),
    finding = s.findings.find(f => f.origin === 'visual');
  assert.equal(counts.proposal, 1);
  assert.equal(counts.visual, 2);
  assert.equal(report.gate.status, 'Needs review');
  assert.equal(report.visualReview.status, 'findings');
  assert.ok(finding && finding.status !== 'resolved');
  assert.equal(finding.visualResolvedBy, undefined);
  assert.equal(report.metrics.verifiedResolvedFindings, 0);

  s.options.maxIterations = 2;
  await runTask(s, deps);
  assert.equal(counts.visual, 2, 'diagnosis can reuse the settled capture without another model review');
  const [originalReport, cleanReport] = s.visualReviews;
  const diagnosed = s.visualDiagnoses.at(-1)?.parsed.findings[0];
  assert.equal(diagnosed?.visualLogHash, originalReport.logHash);
  assert.notEqual(diagnosed?.visualLogHash, cleanReport.logHash);
  assert.ok(diagnosed.evidence.some(line => line.includes('Current visual settlement: ' + cleanReport.log)));
});
test('audit reports visual findings without requesting diagnosis or changing source', async t => {
  const s = await fixture(t, { mode: 'audit' }),
    { deps, counts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(s.status, 'needs_review');
  assert.equal(counts.diagnosis, 0);
  assert.equal(counts.proposal, 0);
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), original);
});
test('invented, stale, foreign or protected diagnosis locations cannot authorize a repair', async t => {
  for (const diagnosisVariant of ['hash', 'anchor', 'line', 'foreign', 'protected']) {
    const s = await fixture(t),
      { deps, counts } = boundaries(s, { diagnosisVariant });
    await runTask(s, deps);
    assert.equal(counts.diagnosis, 1);
    assert.equal(counts.proposal, 0);
    assert.equal(s.status, 'blocked');
    assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), original);
  }
});
test('a wrong provider line with an attested unique source anchor completes the real repair pipeline', async t => {
  const s = await fixture(t),
    { deps, counts } = boundaries(s, { diagnosisVariant: 'miscounted-line' });
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(counts.proposal, 1);
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), fixed);
  const f = s.findings.find(v => v.origin === 'visual');
  assert.equal(f.line, 1);
  assert.equal(f.sourceLocation.reportedLine, 99);
  assert.equal(f.sourceLocation.verifiedLine, 1);
  assert.equal(f.sourceLocation.method, 'unique-anchor');
});

test('an explicitly unmapped visual finding is durable and does not cause repeated diagnosis calls', async t => {
  const s = await fixture(t),
    { deps, counts } = boundaries(s, { diagnosisVariant: 'unmapped' });
  await runTask(s, deps);
  assert.equal(s.status, 'needs_review');
  assert.equal(counts.diagnosis, 1);
  assert.equal(counts.proposal, 0);
  const calls = s.calls;
  await runTask(s, deps);
  assert.equal(s.calls, calls);
  assert.equal(counts.diagnosis, 1);
  assert.equal((await statusReport(s)).visualDiagnosis.unmapped.length, 1);
});
test('a source-only clean rereview cannot close a visual issue while fresh visual evidence still reports it', async t => {
  const s = await fixture(t, { maxIterations: 1 }),
    { deps, counts } = boundaries(s, { repairContent: '.action-secondary { transform: translateX(-40px); }\n' });
  await runTask(s, deps);
  assert.equal(counts.proposal, 1);
  assert.equal(counts.visual, 2);
  assert.notEqual(s.status, 'verified');
  assert.ok(s.findings.some(f => f.origin === 'visual' && f.status !== 'resolved'));
  assert.equal((await statusReport(s)).metrics.verifiedResolvedFindings, 0);
});
test('host hashes the actual source even when a tool-read diagnosis has no supplied hash', async t => {
  const s = await fixture(t),
    { deps } = boundaries(s, { diagnosisVariant: 'omit-hash' });
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(s.findings.find(f => f.origin === 'visual').sourceHash, sha(original));
});
test('a diagnosis quota wait preserves its source session and exact selected profile', async t => {
  let s = await fixture(t);
  s.options.models = { deep: { model: 'gpt-6-astra', effort: 'medium' } };
  const id = '12345678-1234-1234-1234-123456789012';
  let wait = true;
  const { deps, counts } = boundaries(s, {
    diagnosisHook: async o => {
      if (!wait) return null;
      wait = false;
      await o.onSession(id);
      return {
        status: 'quota',
        providerInvoked: false,
        sessionId: id,
        retryAt: new Date(Date.now() + 60000).toISOString(),
        reason: 'Synthetic diagnosis quota',
      };
    },
  });
  await runTask(s, deps);
  assert.equal(s.status, 'waiting_limit');
  assert.equal(s.pendingMutation, false);
  assert.equal(counts.proposal, 0);
  const restored = await loadTask(s.root),
    later = boundaries(restored);
  let resumed;
  const before = restored.calls;
  await runTask(restored, {
    executeCheck: () => {
      throw Error('No early check');
    },
    invokeAgent: () => {
      throw Error('No early diagnosis dispatch');
    },
  });
  assert.equal(restored.calls, before);
  assert.equal(restored.status, 'waiting_limit');
  restored.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(restored);
  await runTask(restored, {
    ...later.deps,
    invokeAgent: async o => {
      if (o.purpose === 'visual-diagnosis') {
        resumed = o;
        assert.equal(o.sessionId, id);
        assert.equal(o.model, 'gpt-6-astra');
        assert.equal(o.effort, 'medium');
      }
      return later.deps.invokeAgent(o);
    },
  });
  assert.ok(resumed);
  assert.equal(restored.status, 'verified');
  assert.equal(later.counts.source, 2);
  assert.equal(later.counts.visual, 1);
});
test('pause during diagnosis prevents repair and preserves the user pause', async t => {
  const s = await fixture(t),
    { deps, counts } = boundaries(s, {
      diagnosisHook: async () => {
        s.status = 'paused';
        return null;
      },
    });
  await runTask(s, deps);
  assert.equal(s.status, 'paused');
  assert.equal(counts.proposal, 0);
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), original);
});
test('an altered diagnosis log is re-diagnosed before a saved candidate may be repaired', async t => {
  const s = await fixture(t),
    first = boundaries(s);
  let hold = true;
  await runTask(s, {
    ...first.deps,
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal' && hold) {
        hold = false;
        return {
          status: 'quota',
          providerInvoked: false,
          retryAt: new Date(Date.now() + 60000).toISOString(),
          reason: 'Synthetic planning quota',
        };
      }
      return first.deps.invokeAgent(o);
    },
  });
  assert.equal(s.status, 'waiting_limit');
  assert.equal(s.findings.filter(f => f.origin === 'visual').length, 1);
  await writeFile(join(s.root, s.visualDiagnoses[0].log), '{}');
  const restored = await loadTask(s.root),
    later = boundaries(restored);
  const before = restored.calls;
  await runTask(restored, {
    executeCheck: () => {
      throw Error('No early check');
    },
    invokeAgent: () => {
      throw Error('No early planning dispatch');
    },
  });
  assert.equal(restored.calls, before);
  assert.equal(restored.status, 'waiting_limit');
  restored.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(restored);
  await runTask(restored, later.deps);
  assert.equal(later.counts.diagnosis, 1);
  assert.equal(later.counts.proposal, 1);
  assert.equal(restored.status, 'verified');
});
test('diagnosis and planned repair/final reviews must fit the saved call budget before another model is dispatched', async t => {
  const s = await fixture(t, { maxAgentCalls: 5 }),
    { deps, counts } = boundaries(s);
  await runTask(s, deps);
  assert.equal(s.calls, 3);
  assert.equal(counts.diagnosis, 0);
  assert.equal(counts.proposal, 0);
  assert.equal(s.status, 'needs_review');
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), original);
});

test('failed product assertions do not preempt source diagnosis of demonstrated visual defects', async t => {
  const s = await fixture(t),
    config = JSON.parse(await readFile(join(s.root, 'chalko.config.json'), 'utf8'));
  config.checks.push({ id: 'product-contracts', command: ['node', 'contracts.mjs'] });
  await writeFile(join(s.root, 'chalko.config.json'), JSON.stringify(config));
  const { deps, counts } = boundaries(s),
    capture = deps.executeCheck;
  let native = 0;
  const invoke = deps.invokeAgent;
  await runTask(s, {
    ...deps,
    executeCheck: async o => {
      if (o.command[1] !== 'contracts.mjs') return capture(o);
      const broken = (await readFile(join(s.root, 'style.css'), 'utf8')) !== fixed,
        at = new Date().toISOString();
      return {
        command: o.command,
        status: broken ? 'failed' : 'passed',
        exitCode: broken ? 1 : 0,
        startedAt: at,
        finishedAt: at,
        output: 'Synthetic assertion boundary; actual capture/model inspection is not established.',
      };
    },
    invokeAgent: async o => {
      if (o.readOnly === false) {
        native++;
        return {
          status: 'blocked',
          providerInvoked: false,
          reason: 'A validator placeholder is not an authorized source diagnosis',
        };
      }
      return invoke(o);
    },
  });
  assert.equal(
    counts.diagnosis,
    1,
    'Visual evidence must reach the source diagnosis phase even while product checks fail',
  );
  assert.equal(counts.proposal, 1);
  assert.equal(native, 0);
  assert.equal(s.status, 'verified', s.stopReason);
  assert.ok(s.evidence.some(e => e.checkId === 'product-contracts' && e.status === 'failed'));
  assert.ok(
    s.evidence.some(
      e =>
        e.checkId === 'product-contracts' &&
        e.status === 'passed' &&
        e.revision === s.revision &&
        e.endRevision === s.revision,
    ),
  );
});

function improvementBoundaries(
  s,
  { repairContent = '.action-secondary { transform: translateX(0px); min-height: 44px; }\n' } = {},
) {
  const enhanced = '.action-secondary { transform: translateX(0px); min-height: 44px; }\n';
  const originalDeps = boundaries(s, {
    repairContent,
    diagnosisHook: async o => {
      const issues = JSON.parse(o.prompt.split('Visual findings: ')[1].split('\n')[0]),
        code = await readFile(join(s.root, 'style.css'), 'utf8');
      return {
        status: 'completed',
        usage: { inputTokens: 10, outputTokens: 5 },
        text: JSON.stringify({
          diagnoses: [
            {
              visualFindingId: issues[0].id,
              path: 'style.css',
              line: 1,
              sourceHash: sha(code),
              anchor: code.trim(),
              reason:
                'The existing action style has no explicit minimum target height; the proposed touch-target improvement is anchored here.',
              reproduction: ['Inspect the action styling'],
              evidence: ['The supplied CSS anchor lacks min-height.'],
            },
          ],
          unmapped: [],
          reviewedFiles: ['style.css'],
          reviewedCriteria: [],
          summary: 'Synthetic source-grounded improvement diagnosis.',
        }),
      };
    },
  });
  const invoke = originalDeps.deps.invokeAgent;
  originalDeps.deps.invokeAgent = async o => {
    const r = await invoke(o);
    if (o.purpose !== 'visual-review') return r;
    const data = JSON.parse(r.text),
      done = (await readFile(join(s.root, 'style.css'), 'utf8')) === enhanced;
    data.assessments.forEach(a => (a.status = 'pass'));
    data.findings = [];
    data.opportunities = done
      ? []
      : [
          {
            imageId: 'desktop',
            area: 'efficiency',
            priority: 'medium',
            title: 'Make action targets easier to tap',
            observation: 'The action remains distinct but can have a larger visible target.',
            userImpact: 'Larger targets may help touch use; benefit is not measured.',
            proposal: 'Set a 44px minimum action height while preserving separate actions.',
            verification: {
              method: 'render-check',
              criterion: 'Current captured actions have the requested height without overlap.',
            },
            tradeoff: 'Uses slightly more vertical space.',
          },
        ];
    return { ...r, text: JSON.stringify(data) };
  };
  return originalDeps;
}
test('authorized UX improvements enter one grounded bounded repair cycle and remain separate from defect-resolution metrics', async t => {
  const s = await fixture(t, { style: fixed, improveUX: true }),
    { deps, counts } = improvementBoundaries(s);
  await runTask(s, deps);
  assert.equal(counts.diagnosis, 1);
  assert.equal(counts.proposal, 1);
  assert.equal(counts.visual, 4, 'two reviewers before and after the repair');
  assert.equal(counts.check, 2);
  assert.equal(s.status, 'verified');
  const improvement = s.findings.find(f => f.improvementId);
  assert.ok(improvement);
  assert.equal(improvement.status, 'resolved');
  const report = await statusReport(s);
  assert.equal(report.metrics.verifiedResolvedFindings, 0);
  assert.equal(report.metrics.improvementAttempts, 1);
  const calls = s.calls;
  await runTask(s, deps);
  assert.equal(s.calls, calls);
});
test('without UX authorization an optional proposal is retained and no source mutation is requested', async t => {
  const s = await fixture(t, { style: fixed }),
    { deps, counts } = improvementBoundaries(s);
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(counts.diagnosis, 0);
  assert.equal(counts.proposal, 0);
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), fixed);
  assert.equal((await statusReport(s)).visualReview.opportunities.length, 1);
});
test('a reserved budget cannot silently certify pending authorized improvement work', async t => {
  const s = await fixture(t, { style: fixed, improveUX: true, maxAgentCalls: 4 }),
    { deps, counts } = improvementBoundaries(s);
  await runTask(s, deps);
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
  assert.equal(counts.proposal, 0);
  assert.ok(s.calls <= 4);
});
test('a no-change improvement attempt stops without a verified improvement claim', async t => {
  const s = await fixture(t, { style: fixed, improveUX: true }),
    { deps, counts } = improvementBoundaries(s, { repairContent: fixed });
  await runTask(s, deps);
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
  assert.equal(counts.proposal, 1);
  assert.equal((await statusReport(s)).metrics.verifiedResolvedFindings, 0);
});
// A diagnosis with missing or extra entries is retried once with the coverage error included; a second malformed answer
// blocks repair.
test('a diagnosis with an extra or missing entry is asked for again once; a second bad answer still blocks', async t => {
  let prompts = [];
  const extra = async o => {
    prompts.push(o.prompt);
    if (prompts.length > 1) return null;
    const issues = JSON.parse(o.prompt.split('Visual findings: ')[1].split('\n')[0]);
    return {
      status: 'completed',
      usage: { inputTokens: 10, outputTokens: 5 },
      text: JSON.stringify({
        diagnoses: [
          {
            visualFindingId: issues[0].id + '-dup-guard',
            path: 'style.css',
            line: 1,
            anchor: 'x',
            reason: 'Placeholder ID not supplied. Ignore.',
            reproduction: ['x'],
            evidence: ['x'],
          },
        ],
        unmapped: [{ visualFindingId: issues[0].id, reason: 'r' }],
        reviewedFiles: ['style.css'],
        reviewedCriteria: [],
        summary: 's',
      }),
    };
  };
  const s = await fixture(t),
    { deps, counts } = boundaries(s, { diagnosisHook: extra });
  await runTask(s, deps);
  assert.equal(counts.diagnosis, 2, 'one retry');
  assert.match(
    prompts[1],
    /previous answer was rejected: Visual diagnosis entries do not match the supplied issues \(2 for 1\)/,
  );
  assert.equal(s.status, 'verified');
  assert.equal(await readFile(join(s.root, 'style.css'), 'utf8'), fixed);
  prompts = [];
  const always = async o => {
    prompts.push(o.prompt);
    return {
      status: 'completed',
      usage: { inputTokens: 10, outputTokens: 5 },
      text: '{"diagnoses":[],"unmapped":[],"reviewedFiles":[],"summary":"s"}',
    };
  };
  const b = await fixture(t),
    bad = boundaries(b, { diagnosisHook: always });
  await runTask(b, bad.deps);
  assert.equal(bad.counts.diagnosis, 2, 'no third attempt');
  assert.equal(b.status, 'blocked');
  assert.match(b.stopReason, /Visual source diagnosis incomplete/);
  assert.equal(await readFile(join(b.root, 'style.css'), 'utf8'), original);
});
