import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, loadTask, statusReport, saveTask } from '../scripts/chalko/harness.mjs';
import { runAgent } from '../scripts/chalko/agents.mjs';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const sha = b => createHash('sha256').update(b).digest('hex');
const policy = {
  packet: '.chalko/captures/review.json',
  views: ['desktop', 'mobile'],
  criteria: 'Check distinct controls and readable hierarchy in both declared views.',
};
async function fixture(t, visualReview = policy, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-visual-phase-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({ checks: [{ id: 'runtime-ui', command: ['node', 'ui-check.mjs'] }], visualReview }),
  );
  return createTask(root, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 12,
    ...options,
  });
}
async function capture(s, { command }) {
  const startedAt = new Date().toISOString();
  await mkdir(join(s.root, '.chalko/captures'), { recursive: true });
  await writeFile(join(s.root, '.chalko/captures/desktop.png'), png);
  await writeFile(join(s.root, '.chalko/captures/mobile.png'), png);
  const captureText = JSON.stringify({
    schema: 1,
    revision: s.revision,
    capturedAt: new Date().toISOString(),
    views: policy.views.map(id => ({ id, path: '.chalko/captures/' + id + '.png', sha256: sha(png) })),
  });
  await writeFile(join(s.root, policy.packet), captureText);
  return {
    command,
    status: 'passed',
    exitCode: 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    output:
      'fixture runtime capture' +
      '\n' +
      'CHALKO_CAPTURE_SHA256 ' +
      createHash('sha256').update(captureText).digest('hex'),
  };
}
function response(o, { finding = false, unreviewed = false } = {}) {
  const imageReceipts = o.imageInputs.map(i => ({
    id: i.id,
    sha256: sha(i.data),
    width: 1,
    height: 1,
    bytes: i.data.length,
    mediaType: 'image/png',
  }));
  const assessments = imageReceipts.flatMap(i =>
    ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
      imageId: i.id,
      dimension,
      status: 'pass',
      observation: 'Fixture static view examined.',
    })),
  );
  if (finding) assessments[0].status = 'finding';
  if (unreviewed) assessments[1].status = 'unreviewed';
  return {
    status: 'completed',
    imageReceipts,
    imageCleanup: { complete: true },
    text: JSON.stringify({
      reviewedImages: imageReceipts.map(i => i.id),
      improvementReviews: imageReceipts.map(i => ({
        imageId: i.id,
        status: 'reviewed',
        observation: 'Synthetic static improvement coverage.',
      })),
      opportunities: [],
      assessments,
      findings: finding
        ? [
            {
              imageId: 'desktop',
              dimension: 'layout',
              severity: 'high',
              title: 'Controls overlap',
              expected: 'Separate controls',
              actual: 'Primary control obscured',
              reproduction: ['Open desktop view', 'Inspect action row'],
            },
          ]
        : [],
      summary: 'Fixture static coverage',
      limits: ['No live interaction is established.'],
    }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
}
function source(o) {
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    text: JSON.stringify({ findings: [], reviewedFiles: paths, summary: 'Fixture source coverage' }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
}
test('configured visual phase attaches pixels, checkpoints evidence, reuses unchanged review and invalidates changed source', async t => {
  const s = await fixture(t);
  let visuals = 0,
    checks = 0;
  const deps = {
    executeCheck: async o => {
      checks++;
      return capture(s, o);
    },
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        visuals++;
        assert.equal(o.readOnly, true);
        assert.equal(o.imageInputs.length, 2);
        return response(o);
      }
      return source(o);
    },
  };
  await runTask(s, deps);
  assert.equal(visuals, 1);
  assert.equal(s.status, 'verified');
  assert.equal(s.visualReviews.length, 1);
  const calls = s.calls,
    restored = await loadTask(s.root);
  await runTask(restored, { ...deps, executeCheck: o => capture(restored, o) });
  assert.equal(visuals, 1);
  assert.equal(restored.calls, calls);
  assert.equal((await statusReport(restored)).visualReview.status, 'passed');
  await writeFile(join(s.root, 'app.js'), 'export const answer=43;\n');
  assert.equal((await statusReport(restored)).gate.status, 'Needs review');
  await runTask(restored, { ...deps, executeCheck: o => capture(restored, o) });
  assert.equal(visuals, 2);
  assert.equal(restored.status, 'verified');
  assert.equal(checks, 1);
  const checkpoint = await readFile(join(s.root, '.chalko/task.json'), 'utf8');
  assert.ok(!checkpoint.includes(png.toString('base64')));
  assert.ok(!checkpoint.includes('"type":"Buffer"'));
});
test('API visual phase records real transport receipts and verifies complete coverage', async t => {
  const s = await fixture(t, policy, {
    adapter: 'api',
    apiEndpoint: 'https://api.deepseek.com/chat/completions',
    models: { standard: { model: 'fixture-vision' } },
  });
  let visualCalls = 0;
  await runTask(s, {
    executeCheck: o => capture(s, o),
    invokeAgent: o => {
      if (o.purpose !== 'visual-review') {
        const r = source(o);
        return { ...r, text: JSON.stringify({ ...JSON.parse(r.text), reviewedObjectives: o.reviewObjectives ?? [] }) };
      }
      return runAgent(o, {
        env: { CHALKO_API_KEY: 'fixture-only' },
        fetchApi: async (url, request) => {
          visualCalls++;
          assert.equal(url, 'https://api.deepseek.com/chat/completions');
          const images = JSON.parse(request.body).messages[0].content.filter(block => block.type === 'image_url');
          assert.deepEqual(
            images.map(block => block.image_url.url),
            ['desktop', 'mobile'].map(() => 'data:image/png;base64,' + png.toString('base64')),
          );
          return Response.json({
            choices: [{ finish_reason: 'stop', message: { content: response(o).text } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        },
      });
    },
  });
  assert.equal(visualCalls, 1);
  assert.equal(s.status, 'verified', s.stopReason);
  const record = s.visualReviews[0],
    log = JSON.parse(await readFile(join(s.root, record.log), 'utf8'));
  assert.equal(log.imageTransport, 'api-base64');
  assert.deepEqual(log.imageCleanup, { complete: true });
  assert.equal((await statusReport(await loadTask(s.root))).visualReview.status, 'passed');
});
test('visual findings and unreviewed dimensions block Verified despite passing source and commands', async t => {
  for (const variant of [{ finding: true }, { unreviewed: true }]) {
    const s = await fixture(t);
    await runTask(s, {
      executeCheck: o => capture(s, o),
      invokeAgent: async o => (o.purpose === 'visual-review' ? response(o, variant) : source(o)),
    });
    assert.notEqual(s.status, 'verified');
    assert.equal((await statusReport(s)).gate.status, 'Needs review');
  }
});
test('a visual quota wait preserves session/profile and resumes without redispatching current source jobs', async t => {
  const s = await fixture(t);
  let visuals = 0;
  const session = '12345678-1234-1234-1234-123456789012';
  s.options.models = {
    standard: { model: 'gpt-6-astra', effort: 'medium' },
    deep: { model: 'gpt-6-astra', effort: 'medium' },
  };
  await runTask(s, {
    executeCheck: o => capture(s, o),
    invokeAgent: async o => {
      if (o.purpose !== 'visual-review') return source(o);
      visuals++;
      await o.onSession(session);
      return {
        status: 'quota',
        providerInvoked: false,
        sessionId: session,
        retryAt: new Date(Date.now() + 60000).toISOString(),
        reason: 'fixture limit',
      };
    },
  });
  assert.equal(s.status, 'waiting_limit');
  assert.equal(visuals, 1);
  const before = s.calls,
    restored = await loadTask(s.root);
  await runTask(restored, {
    executeCheck: () => {
      throw Error('No early check');
    },
    invokeAgent: () => {
      throw Error('No provider dispatch before deadline');
    },
  });
  assert.equal(restored.calls, before);
  assert.equal(restored.status, 'waiting_limit');
  restored.retryAt = new Date(Date.now() - 1000).toISOString();
  await saveTask(restored);
  await runTask(restored, {
    executeCheck: () => {
      throw Error('Unchanged check should be cached');
    },
    invokeAgent: async o => {
      assert.equal(o.purpose, 'visual-review');
      assert.equal(o.sessionId, session);
      assert.equal(o.model, 'gpt-6-astra');
      assert.equal(o.effort, 'medium');
      return response(o);
    },
  });
  assert.equal(restored.calls, before + 1);
  assert.equal(restored.status, 'verified');
});
test('changed capture bytes or provider log revoke visual evidence without inference', async t => {
  const s = await fixture(t);
  await runTask(s, {
    executeCheck: o => capture(s, o),
    invokeAgent: async o => (o.purpose === 'visual-review' ? response(o) : source(o)),
  });
  assert.equal(s.status, 'verified');
  await writeFile(join(s.root, '.chalko/captures/desktop.png'), Buffer.from('changed'));
  assert.equal((await statusReport(s)).gate.status, 'Needs review');
  await writeFile(join(s.root, '.chalko/captures/desktop.png'), png);
  assert.equal((await statusReport(s)).gate.status, 'Verified');
  assert.equal(s.visualReviews.length, 1);
  await writeFile(join(s.root, s.visualReviews[0].log), '{}');
  assert.equal((await statusReport(s)).gate.status, 'Needs review');
});
test('missing, stale or foreign capture packets stop before visual provider invocation', async t => {
  for (const variant of ['missing', 'stale', 'foreign', 'symlink', 'replaced', 'no-receipt', 'ambiguous']) {
    const s = await fixture(t);
    let visuals = 0;
    await runTask(s, {
      executeCheck: async o => {
        const result = await capture(s, o),
          p = join(s.root, policy.packet);
        if (variant === 'missing') await rm(p);
        else {
          const d = JSON.parse(await readFile(p, 'utf8'));
          if (variant === 'stale') d.revision = 'a'.repeat(64);
          if (variant === 'foreign') d.views[0].path = '../outside.png';
          await writeFile(p, JSON.stringify(d));
        }
        if (variant === 'symlink') {
          const dest = join(s.root, '.chalko/captures/link');
          await symlink(tmpdir(), dest, process.platform === 'win32' ? 'junction' : 'dir');
          const d = JSON.parse(await readFile(p, 'utf8'));
          d.views[0].path = '.chalko/captures/link/outside.png';
          await writeFile(p, JSON.stringify(d));
        }
        if (['stale', 'foreign', 'symlink'].includes(variant))
          result.output = 'CHALKO_CAPTURE_SHA256 ' + sha(await readFile(p));
        if (variant === 'replaced') await writeFile(p, (await readFile(p, 'utf8')) + '\n');
        if (variant === 'no-receipt') result.output = 'Capture without a receipt';
        if (variant === 'ambiguous') result.output += '\nCHALKO_CAPTURE_SHA256 ' + '0'.repeat(64);
        return result;
      },
      invokeAgent: async o => {
        if (o.purpose === 'visual-review') {
          visuals++;
          return response(o);
        }
        return source(o);
      },
    });
    assert.equal(visuals, 0);
    assert.notEqual(s.status, 'verified');
  }
});
test('resuming with damaged cached captures regenerates them before one fresh visual call', async t => {
  const s = await fixture(t);
  let checks = 0,
    visuals = 0;
  const deps = {
    executeCheck: async o => {
      checks++;
      return capture(s, o);
    },
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        visuals++;
        return response(o);
      }
      return source(o);
    },
  };
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(checks, 1);
  assert.equal(visuals, 1);
  await writeFile(join(s.root, '.chalko/captures/desktop.png'), 'damaged cached capture');
  await runTask(s, deps);
  assert.equal(s.status, 'verified');
  assert.equal(checks, 2);
  assert.equal(visuals, 2);
});
test('UI/UX opportunities survive reload with current image/log evidence and never count as applied repairs', async t => {
  const s = await fixture(t);
  let calls = 0;
  await runTask(s, {
    executeCheck: o => capture(s, o),
    invokeAgent: async o => {
      calls++;
      if (o.purpose !== 'visual-review') return source(o);
      const r = response(o),
        d = JSON.parse(r.text);
      d.opportunities = [
        {
          imageId: 'desktop',
          area: 'feedback',
          priority: 'medium',
          title: 'Explain the next action',
          observation: 'The visible status gives no next-step explanation.',
          userImpact: 'An explanation may reduce uncertainty; not measured.',
          proposal: 'Add a concise next-action hint.',
          verification: {
            method: 'interaction-test',
            criterion: 'The hinted next action can be completed in the declared state.',
          },
          tradeoff: 'Additional text must remain readable.',
        },
      ];
      return { ...r, text: JSON.stringify(d) };
    },
  });
  assert.equal(s.status, 'verified');
  assert.equal(s.findings.length, 0);
  assert.equal(s.repairs.length, 0);
  const report = await statusReport(await loadTask(s.root)),
    item = report.visualReview.opportunities[0];
  assert.equal(item.status, 'proposed');
  assert.equal(item.verifiedBenefit, false);
  assert.equal(item.imageHash, sha(png));
  assert.equal(item.revision, s.revision);
  assert.ok(item.evidenceLogHash);
  const callCount = calls;
  assert.equal(report.metrics.verifiedResolvedFindings, 0);
  await writeFile(join(s.root, 'app.js'), 'export const answer=43;\n');
  const stale = await statusReport(s);
  assert.equal(stale.gate.status, 'Needs review');
  assert.equal(stale.visualReview.opportunities.length, 0);
  assert.equal(s.visualReviews[0].visualReview.opportunities.length, 1);
  assert.equal(calls, callCount);
});
test('missing new UI/UX coverage cannot retain Verified even when the five historical visual dimensions pass', async t => {
  const s = await fixture(t);
  await runTask(s, {
    executeCheck: o => capture(s, o),
    invokeAgent: async o => {
      if (o.purpose !== 'visual-review') return source(o);
      const r = response(o),
        d = JSON.parse(r.text);
      delete d.improvementReviews;
      delete d.opportunities;
      return { ...r, text: JSON.stringify(d) };
    },
  });
  const report = await statusReport(s);
  assert.equal(s.status, 'needs_review');
  assert.equal(report.visualReview.improvementReview.status, 'incomplete');
  assert.equal(report.gate.status, 'Needs review');
});
test('invalid visual policies are rejected during discovery instead of silently ignoring intended coverage', async t => {
  for (const p of [
    { ...policy, views: [] },
    { ...policy, views: ['same', 'same'] },
    { ...policy, packet: '../capture.json' },
    { ...policy, views: Array.from({ length: 17 }, (_, i) => 'v' + i) },
    { ...policy, criteria: '' },
  ]) {
    await assert.rejects(() => fixture(t, p), /visual/i);
  }
});

test('authorizing UX execution invalidates the old static-only review without redispatching unchanged source scopes', async t => {
  const s = await fixture(t);
  let visuals = 0,
    sources = 0;
  const deps = {
    executeCheck: o => capture(s, o),
    invokeAgent: async o => {
      if (o.purpose === 'visual-review') {
        visuals++;
        return response(o);
      }
      sources++;
      return source(o);
    },
  };
  await runTask(s, deps);
  const oldSources = sources;
  assert.equal(visuals, 1);
  s.mode = 'fix';
  s.options.improveUX = true;
  await runTask(s, deps);
  assert.equal(visuals, 3, 'the authorized UX task adds two independent reviewers');
  assert.equal(sources, oldSources);
  assert.equal(s.status, 'verified');
});

test('incomplete visual review coverage retries once in a fresh session and verifies on complete retry', async t => {
  const s = await fixture(t);
  s.mode = 'fix';
  s.options.improveUX = true;
  const visualSessions = [];
  let attempts = 0;
  const deps = {
    executeCheck: o => capture(s, o),
    invokeAgent: async o => {
      if (o.purpose !== 'visual-review') return source(o);
      attempts++;
      visualSessions.push(o.sessionId ?? null);
      if (attempts === 2) {
        const r = response(o);
        return {
          ...r,
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          text: JSON.stringify({
            reviewedImages: ['desktop', 'mobile'],
            assessments: [],
            findings: [],
            improvementReviews: [],
            opportunities: [],
            summary: 'See above.',
            limits: [],
          }),
        };
      }
      return response(o);
    },
  };
  await runTask(s, deps);
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(attempts, 3, 'first reviewer passes, second reviewer stubs once then passes on fresh retry');
  assert.deepEqual(visualSessions, [null, null, null]);
  assert.ok(s.events.some(e => e.type === 'visual-review-retried' && e.detail?.id === 'visual-review-second-1'));

  const s2 = await fixture(t);
  s2.mode = 'fix';
  s2.options.improveUX = true;
  let mismatchAttempts = 0;
  await runTask(s2, {
    executeCheck: o => capture(s2, o),
    invokeAgent: async o => {
      if (o.purpose !== 'visual-review') return source(o);
      mismatchAttempts++;
      const r = response(o);
      r.imageReceipts[0].sha256 = '0'.repeat(64);
      return r;
    },
  });
  assert.equal(s2.status, 'blocked');
  assert.equal(mismatchAttempts, 1, 'transport receipt mismatches are never retried');
  assert.match(s2.stopReason, /receipts or cleanup/i);
});

test('Polish cannot silently accept incompatible review or application settings', async t => {
  for (const options of [
    { polish: 'yes' },
    { polish: true, structuralContract: false },
    { polish: true, applyOpportunities: 'auto' },
  ])
    await assert.rejects(fixture(t, { ...policy, ...options }), /polish/i);
  const s = await fixture(t, { ...policy, polish: true });
  assert.equal(s.manifest.visualReview.structuralContract, true);
  assert.equal(s.manifest.visualReview.polish, true);
});

test('Polish keeps an authenticated defect on unchanged pixels even when a fresh reviewer overlooks it', async t => {
  const s = await fixture(t, { ...policy, polish: true, brief: 'Choose the primary action' });
  let calls = 0;
  const deps = {
    executeCheck: o => capture(s, o),
    invokeAgent: async o => {
      if (o.purpose !== 'visual-review') return source(o);
      calls++;
      assert.equal(o.readOnly, true);
      const reply = response(o, { finding: calls === 1 });
      const data = JSON.parse(reply.text);
      for (const r of data.improvementReviews)
        Object.assign(r, {
          task: 'Choose the primary action',
          outcome: calls === 1 && r.imageId === 'desktop' ? 'obstructed' : 'clear',
        });
      if (calls === 1)
        Object.assign(data.findings[0], {
          region: 'Action row',
          criterion: 'Separate controls',
          userImpact: 'Cannot reach action',
          structuralRevision: 'Stack controls',
        });
      if (calls === 1) {
        const finding = data.findings[0];
        data.findings.push(
          { ...finding, title: 'Unclear hierarchy', dimension: 'hierarchy' },
          { ...finding, title: 'Hidden status', dimension: 'readability', severity: 'medium' },
        );
      }
      return { ...reply, text: JSON.stringify(data) };
    },
  };
  await runTask(s, deps);
  assert.equal((await statusReport(s)).visualReview.status, 'findings');
  await writeFile(join(s.root, 'app.js'), 'export const answer=45;\n');
  await runTask(s, deps);
  assert.equal(calls, 2);
  const report = await statusReport(await loadTask(s.root));
  assert.equal(report.visualReview.status, 'findings');
  assert.ok(report.visualReview.findings[0].reviewConflict);
  assert.ok(report.visualReview.findings.some(f => f.title === 'Hidden status' && f.reviewConflict));
  assert.notEqual(report.gate.status, 'Verified');
});
