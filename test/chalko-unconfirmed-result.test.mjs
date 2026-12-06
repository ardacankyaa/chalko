import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, loadTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
import { interruptionUnresolved } from '../scripts/chalko/process-recovery.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const termination = { pid: 99999998, confirmed: false, scope: 'process-tree', reason: 'descendants_unverified' };
const stopped = reason => ({
  status: 'blocked',
  reason,
  text: '',
  usage: { inputTokens: 2, outputTokens: 1 },
  termination: { ...termination },
});
const success = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'Injected command receipt',
});
async function fixture(t, { mode = 'audit', checks = 2, ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-unconfirmed-result-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  await writeFile(
    join(root, 'chalko.config.json'),
    JSON.stringify({
      checks: Array.from({ length: checks }, (_, i) => ({
        id: 'required-' + i,
        command: ['node', 'check-' + i + '.mjs'],
      })),
    }),
  );
  return createTask(root, mode, { adapter: 'codex', trustChecks: true, concurrency: 1, maxAgentCalls: 12, ...options });
}
function review(o, findings = []) {
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    text: JSON.stringify({
      findings: paths.includes('app.js') ? findings : [],
      reviewedFiles: paths,
      summary: 'Injected source coverage',
    }),
    usage: { inputTokens: 10, outputTokens: 5 },
    exitCode: 0,
  };
}
async function retained(s, origin) {
  const saved = JSON.parse(await readFile(join(s.root, '.chalko/task.json'), 'utf8'));
  assert.equal(saved.status, 'blocked');
  assert.equal(interruptionUnresolved(saved.interruption), true);
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
  const receipt = saved.interruption.processes.find(p => p.origin === origin);
  assert.ok(receipt);
  assert.deepEqual(Object.fromEntries(Object.keys(termination).map(k => [k, receipt[k]])), termination);
  assert.ok(receipt.log);
  assert.equal(sha(await readFile(join(s.root, receipt.log))), receipt.logHash);
  assert.deepEqual(JSON.parse(await readFile(join(s.root, receipt.log), 'utf8')).termination, termination);
  return saved;
}
for (const reason of ['Command timeout', 'Output budget exceeded'])
  test(
    'unconfirmed ' + reason + ' check stops the next check and every provider, retaining its receipt across resume',
    async t => {
      const s = await fixture(t);
      let checks = 0,
        calls = 0;
      await runTask(s, {
        executeCheck: async o => {
          checks++;
          return { ...(await success(o)), status: 'failed', reason, termination: { ...termination } };
        },
        invokeAgent: async o => {
          calls++;
          return review(o);
        },
      });
      assert.equal(checks, 1);
      assert.equal(calls, 0);
      await retained(s, 'check');
      const restored = await loadTask(s.root),
        original = JSON.stringify(restored.interruption);
      await runTask(restored, {
        executeCheck: async () => assert.fail('Inspection required before another check'),
        invokeAgent: async () => assert.fail('Inspection required before provider dispatch'),
      });
      assert.equal(JSON.stringify(restored.interruption), original);
      assert.equal(restored.status, 'blocked');
    },
  );
for (const reason of ['timeout', 'output_limit'])
  test('unconfirmed ' + reason + ' source provider stops queued jobs and timeout retry', async t => {
    const s = await fixture(t);
    let calls = 0;
    await runTask(s, {
      executeCheck: success,
      invokeAgent: async () => {
        calls++;
        return stopped(reason);
      },
    });
    assert.equal(calls, 1);
    assert.equal(s.reviews.length, 0);
    const saved = await retained(s, 'provider');
    assert.equal(saved.interruption.processes[0].readOnly, true);
    assert.equal(saved.interruption.processes[0].stage, 'source-review');
    const restored = await loadTask(s.root);
    await runTask(restored, {
      executeCheck: async () => assert.fail('Unresolved receipt must block required checks'),
      invokeAgent: async () => assert.fail('Unresolved receipt must block provider redispatch'),
    });
    assert.equal(restored.status, 'blocked');
  });
test('parallel source failures retain both process receipts and stop the next group', async t => {
  const s = await fixture(t, { concurrency: 2 });
  // The fixture has at least the source and architecture jobs; force a third source scope using the supported batching size.
  for (let i = 0; i < 30; i++) await writeFile(join(s.root, 'extra-' + i + '.js'), 'export const value=' + i + ';\n');
  let calls = 0,
    release;
  const bothStarted = new Promise(done => {
    release = done;
  });
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async () => {
      calls++;
      if (calls === 2) release();
      await bothStarted;
      return stopped('timeout');
    },
  });
  assert.equal(calls, 2);
  assert.equal(s.interruption.processes.length, 2);
  assert.equal(s.interruption.terminationUnconfirmed.length, 2);
  assert.ok(s.interruption.processes.every(p => p.log && p.logHash));
  assert.equal(s.status, 'blocked');
});
for (const receipt of [undefined, { ...termination, confirmed: true }])
  test(
    'ordinary missing termination metadata and confirmed cleanup preserve bounded source timeout recovery: ' +
      String(receipt?.confirmed),
    async t => {
      const s = await fixture(t);
      let calls = 0;
      await runTask(s, {
        executeCheck: success,
        invokeAgent: async o => {
          calls++;
          if (calls === 1)
            return {
              status: 'blocked',
              reason: 'timeout',
              usage: { inputTokens: 2, outputTokens: 1 },
              ...(receipt ? { termination: receipt } : {}),
            };
          return review(o);
        },
      });
      assert.equal(interruptionUnresolved(s.interruption), false);
      assert.ok(calls > 1);
      await runTask(s, {
        executeCheck: success,
        invokeAgent: async o => {
          calls++;
          return review(o);
        },
      });
      assert.equal(s.status, 'verified', s.stopReason);
    },
  );
const finding = {
  title: 'Wrong answer',
  severity: 'high',
  path: 'app.js',
  line: 1,
  expected: '43',
  actual: '42',
  reproduction: ['Inspect answer'],
  evidence: ['app.js:1'],
};
test('unconfirmed native repair retains pending mutation and never replays its uncertain writes', async t => {
  const s = await fixture(t, { mode: 'fix', repairStrategy: 'native' });
  let repairs = 0,
    checks = 0;
  await runTask(s, {
    executeCheck: async o => {
      checks++;
      return success(o);
    },
    invokeAgent: async o => {
      if (o.readOnly) return review(o, [finding]);
      repairs++;
      await writeFile(join(s.root, 'app.js'), 'export const answer=43;\n');
      return stopped('timeout');
    },
  });
  assert.equal(repairs, 1);
  assert.equal(checks, 2);
  assert.equal(s.pendingMutation, true);
  assert.ok(s.checkpoint);
  const saved = await retained(s, 'provider');
  assert.equal(saved.interruption.processes[0].readOnly, false);
  const restored = await loadTask(s.root);
  await runTask(restored, {
    executeCheck: async () => assert.fail('Uncertain write requires inspection'),
    invokeAgent: async () => assert.fail('Never replay an uncertain write'),
  });
  assert.equal(restored.pendingMutation, true);
  assert.equal(repairs, 1);
  assert.equal(await readFile(join(s.root, 'app.js'), 'utf8'), 'export const answer=43;\n');
});
test('a completed proposal with unconfirmed termination cannot apply edits or fall back to native repair', async t => {
  const s = await fixture(t, { mode: 'fix', repairStrategy: 'auto' });
  let proposals = 0,
    applications = 0;
  await runTask(s, {
    executeCheck: success,
    applyEdits: async () => {
      applications++;
      assert.fail('Unconfirmed proposal process must not apply edits');
    },
    invokeAgent: async o => {
      if (o.purpose === 'edit-proposal') {
        proposals++;
        return {
          ...stopped('output_limit'),
          status: 'completed',
          text: '{"needsNative":true,"reason":"fixture fallback"}',
        };
      }
      assert.equal(o.readOnly, true, 'No native fallback may dispatch');
      return review(o, [finding]);
    },
  });
  assert.equal(proposals, 1, s.stopReason);
  assert.equal(applications, 0);
  assert.equal(s.pendingMutation, false);
  await retained(s, 'provider');
});
test('unconfirmed visual provider termination blocks later view groups and completed-result acceptance', async t => {
  const s = await fixture(t, { checks: 0 }),
    views = ['one', 'two', 'three', 'four', 'five'];
  await writeFile(
    join(s.root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: { packet: '.chalko/captures/review.json', views, criteria: 'Inspect each declared view.' },
    }),
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  let visuals = 0;
  await runTask(s, {
    executeCheck: async o => {
      const startedAt = new Date().toISOString();
      await mkdir(join(s.root, '.chalko/captures'), { recursive: true });
      for (const id of views) await writeFile(join(s.root, '.chalko/captures/' + id + '.png'), png);
      const captureText = JSON.stringify({
        schema: 1,
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        views: views.map(id => ({ id, path: '.chalko/captures/' + id + '.png', sha256: sha(png) })),
      });
      await writeFile(join(s.root, '.chalko/captures/review.json'), captureText);
      return {
        ...(await success(o)),
        startedAt,
        output: 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
      };
    },
    invokeAgent: async o => {
      if (o.purpose !== 'visual-review') return review(o);
      visuals++;
      return { ...stopped('output_limit'), status: 'completed', text: '{}' };
    },
  });
  assert.equal(visuals, 1, s.stopReason);
  assert.equal(s.visualReviews?.length ?? 0, 0);
  await retained(s, 'provider');
  assert.equal(s.interruption.processes[0].stage, 'visual-reviewer');
});
// Receipts and dispatch control are checked independently of the result status and of a previous inspection.
test('a newly unconfirmed process receipt starts a fresh inspection episode after earlier reconciliation', async t => {
  const s = await fixture(t);
  s.interruption = {
    termination: 'unconfirmed',
    reconciledAt: new Date().toISOString(),
    processes: [{ confirmed: false, pid: 99999997 }],
  };
  await runTask(s, { executeCheck: success, invokeAgent: async () => stopped('timeout') });
  const saved = await retained(s, 'provider');
  assert.equal(saved.interruption.reconciledAt, undefined);
  assert.equal(saved.interruption.processes.length, 1);
});
test('an unconfirmed provider exception retains process evidence and blocks parallel queued work', async t => {
  const s = await fixture(t);
  let calls = 0;
  await runTask(s, {
    executeCheck: success,
    invokeAgent: async () => {
      calls++;
      throw Object.assign(Error('fixture provider exit failure'), { termination: { ...termination } });
    },
  });
  assert.equal(calls, 1);
  await retained(s, 'provider');
  assert.equal(s.usage.unknownCalls, 1);
});
test('confirmed command termination can continue required checks without creating an inspection episode', async t => {
  const s = await fixture(t, { checksOnly: true });
  let checks = 0;
  await runTask(s, {
    executeCheck: async o => {
      checks++;
      return {
        ...(await success(o)),
        status: 'failed',
        reason: 'Command timeout',
        termination: { ...termination, confirmed: true },
      };
    },
    invokeAgent: async () => assert.fail('Checks-only fixture must not invoke a provider'),
  });
  assert.equal(checks, 2);
  assert.equal(interruptionUnresolved(s.interruption), false);
  assert.equal(s.evidence.length, 2);
});

test('a completed source result with unconfirmed cleanup and a late successful sibling cannot produce clean coverage', async t => {
  const s = await fixture(t, { concurrency: 2 });
  for (let i = 0; i < 30; i++) await writeFile(join(s.root, 'scope-' + i + '.js'), 'export const value=' + i + ';\n');
  let calls = 0,
    releaseBoth,
    releaseLate;
  const bothStarted = new Promise(done => {
      releaseBoth = done;
    }),
    late = new Promise(done => {
      releaseLate = done;
    });
  const running = runTask(s, {
    executeCheck: success,
    invokeAgent: async o => {
      const index = ++calls;
      if (calls === 2) releaseBoth();
      await bothStarted;
      if (index === 1) return { ...review(o), termination: { ...termination } };
      await late;
      return review(o);
    },
  });
  try {
    const deadline = Date.now() + 5000;
    while (!interruptionUnresolved(s.interruption) && Date.now() < deadline)
      await new Promise(done => setTimeout(done, 10));
    assert.equal(interruptionUnresolved(s.interruption), true);
    assert.equal(s.status, 'blocked');
  } finally {
    releaseLate();
    await running;
  }
  assert.equal(calls, 2);
  assert.equal(s.status, 'blocked');
  assert.equal(s.reviews.length, 0);
  const receipt = s.interruption.processes[0];
  assert.equal(s.reviewJobs.find(j => j.id === receipt.jobId).completedLog, undefined);
  assert.equal(
    JSON.parse(await readFile(join(s.root, receipt.log), 'utf8')).status,
    'completed',
    'Original provider receipt remains truthful',
  );
  await retained(s, 'provider');
});

test('a legacy completed-log candidate with unconfirmed termination is retained for inspection instead of adopted', async t => {
  const s = await fixture(t);
  await runTask(s, { executeCheck: success, invokeAgent: async o => review(o) });
  assert.equal(s.status, 'verified');
  const record = s.reviews[0],
    job = s.reviewJobs.find(j => j.id === record.jobId),
    logPath = join(s.root, record.log),
    raw = JSON.parse(await readFile(logPath, 'utf8'));
  raw.termination = { ...termination };
  const text = JSON.stringify(raw);
  await writeFile(logPath, text);
  job.completedLog = { ...raw.invocation, log: record.log, logHash: sha(text), route: raw.invocation.route };
  s.reviews = s.reviews.filter(r => r !== record);
  await saveTask(s);
  await runTask(s, {
    executeCheck: async () => assert.fail('Current checks remain cached'),
    invokeAgent: async () => assert.fail('Unconfirmed saved process requires inspection before dispatch'),
  });
  assert.equal(s.status, 'blocked');
  assert.equal(
    s.reviews.some(r => r.jobId === job.id),
    false,
  );
  await retained(s, 'provider');
  assert.equal(s.interruption.processes[0].adopted, true);
});

test('current clean evidence cannot report Verified while process termination remains unresolved', async t => {
  const s = await fixture(t);
  await runTask(s, { executeCheck: success, invokeAgent: async o => review(o) });
  assert.equal((await statusReport(s)).gate.status, 'Verified');
  s.interruption = {
    signal: 'process-termination',
    termination: 'unconfirmed',
    processes: [{ ...termination }],
    terminationUnconfirmed: [{ ...termination }],
  };
  s.status = 'blocked';
  await saveTask(s);
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Blocked');
  assert.match(report.gate.reasons.join(' '), /Process termination remains unconfirmed/);
  assert.equal(report.status, 'blocked');
});

async function legacyTermination(s, record) {
  const path = join(s.root, record.log),
    raw = JSON.parse(await readFile(path, 'utf8'));
  raw.termination = { ...termination };
  const bytes = JSON.stringify(raw);
  await writeFile(path, bytes);
  record.logHash = sha(bytes);
  await saveTask(s);
  return bytes;
}
function inspected(s) {
  const receipt = {
    ...s.interruption,
    reconciledAt: new Date().toISOString(),
    reconciliation: 'Explicit injected operator inspection',
  };
  s.interruption = receipt;
  s.interruptionHistory = [...(s.interruptionHistory ?? []), receipt];
  return receipt;
}
test('accepted legacy source receipts block read-only status and resumed execution without modifying saved evidence', async t => {
  const s = await fixture(t);
  await runTask(s, { executeCheck: success, invokeAgent: async o => review(o) });
  const record = s.reviews[0],
    bytes = await legacyTermination(s, record),
    before = await readFile(join(s.root, '.chalko/task.json'), 'utf8');
  const report = await statusReport(s);
  assert.equal(report.gate.status, 'Blocked');
  assert.equal(interruptionUnresolved(s.interruption), true);
  assert.equal(
    await readFile(join(s.root, '.chalko/task.json'), 'utf8'),
    before,
    'Status must not save checkpoint state',
  );
  assert.equal(
    await readFile(join(s.root, record.log), 'utf8'),
    bytes,
    'Original termination receipt stays byte-identical',
  );
  const first = JSON.stringify(s.interruption);
  await statusReport(s);
  assert.equal(JSON.stringify(s.interruption), first, 'Repeated inspection does not duplicate the receipt');
  const resumed = await loadTask(s.root);
  let dispatches = 0;
  await runTask(resumed, {
    executeCheck: async () => {
      dispatches++;
      assert.fail('No checks before process inspection');
    },
    invokeAgent: async () => {
      dispatches++;
      assert.fail('No calls before process inspection');
    },
  });
  assert.equal(dispatches, 0);
  await retained(resumed, 'provider');
  const receipt = inspected(resumed);
  delete resumed.interruption;
  await saveTask(resumed);
  let calls = 0;
  await runTask(resumed, {
    executeCheck: success,
    invokeAgent: async o => {
      calls++;
      return review(o);
    },
  });
  assert.equal(resumed.status, 'verified', resumed.stopReason);
  assert.ok(calls > 0);
  assert.equal(resumed.interruption, undefined);
  assert.equal(resumed.interruptionHistory.at(-1), receipt);
  assert.equal(
    await readFile(join(s.root, record.log), 'utf8'),
    bytes,
    'Acknowledgment invalidates the cache without rewriting its log',
  );
  await writeFile(join(s.root, 'app.js'), 'export const answer=43;\n');
  await runTask(resumed, { executeCheck: success, invokeAgent: async () => stopped('timeout') });
  assert.equal(
    interruptionUnresolved(resumed.interruption),
    true,
    'A new live receipt must still start a new inspection episode',
  );
  assert.notEqual(resumed.interruption, receipt);
  assert.equal(resumed.interruptionHistory.at(-1), receipt);
});
test('a current passed legacy check with false cleanup cannot dispatch its replacement before inspection', async t => {
  const s = await fixture(t);
  await runTask(s, { executeCheck: success, invokeAgent: async o => review(o) });
  const record = s.evidence[0],
    bytes = await legacyTermination(s, record);
  let checks = 0;
  await runTask(s, {
    executeCheck: async o => {
      checks++;
      return success(o);
    },
    invokeAgent: async () => assert.fail('Unknown check process blocks review'),
  });
  assert.equal(checks, 0);
  await retained(s, 'check');
  const receipt = inspected(s);
  await saveTask(s);
  await runTask(s, {
    executeCheck: async o => {
      checks++;
      return success(o);
    },
    invokeAgent: async o => review(o),
  });
  assert.equal(checks, 1);
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(s.interruption, receipt);
  assert.equal(await readFile(join(s.root, record.log), 'utf8'), bytes);
});
const legacyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
async function visualFixture(t) {
  const s = await fixture(t, { checks: 0 }),
    views = ['one', 'two', 'three', 'four', 'five'];
  await writeFile(
    join(s.root, 'chalko.config.json'),
    JSON.stringify({
      checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
      visualReview: { packet: '.chalko/captures/review.json', views, criteria: 'Inspect each declared view.' },
    }),
  );
  return {
    s,
    capture: async o => {
      const startedAt = new Date().toISOString();
      await mkdir(join(s.root, '.chalko/captures'), { recursive: true });
      for (const id of views) await writeFile(join(s.root, '.chalko/captures/' + id + '.png'), legacyPng);
      const captureText = JSON.stringify({
        schema: 1,
        revision: s.revision,
        capturedAt: new Date().toISOString(),
        views: views.map(id => ({ id, path: '.chalko/captures/' + id + '.png', sha256: sha(legacyPng) })),
      });
      await writeFile(join(s.root, '.chalko/captures/review.json'), captureText);
      return {
        ...(await success(o)),
        startedAt,
        output: 'CHALKO_CAPTURE_SHA256 ' + createHash('sha256').update(captureText).digest('hex'),
      };
    },
  };
}
function visualResponse(o) {
  const imageReceipts = o.imageInputs.map(i => ({
    id: i.id,
    sha256: sha(i.data),
    width: 1,
    height: 1,
    bytes: i.data.length,
    mediaType: 'image/png',
  }));
  return {
    status: 'completed',
    imageReceipts,
    imageCleanup: { complete: true },
    usage: { inputTokens: 10, outputTokens: 5 },
    text: JSON.stringify({
      reviewedImages: imageReceipts.map(i => i.id),
      improvementReviews: imageReceipts.map(i => ({
        imageId: i.id,
        status: 'reviewed',
        observation: 'Injected improvement coverage',
      })),
      opportunities: [],
      assessments: imageReceipts.flatMap(i =>
        ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(dimension => ({
          imageId: i.id,
          dimension,
          status: 'pass',
          observation: 'Injected view coverage',
        })),
      ),
      findings: [],
      summary: 'Injected visual review',
      limits: ['Synthetic images only'],
    }),
  };
}
test('a saved legacy visual group blocks the next group until inspected, then invalidates only its cached result', async t => {
  const { s, capture } = await visualFixture(t);
  let visuals = 0;
  await runTask(s, {
    executeCheck: capture,
    invokeAgent: async o => {
      if (o.purpose !== 'visual-review') return review(o);
      visuals++;
      if (visuals === 2)
        return {
          status: 'quota',
          providerInvoked: false,
          reason: 'injected quota',
          retryAt: new Date(Date.now() + 60000).toISOString(),
        };
      return visualResponse(o);
    },
  });
  assert.equal(s.status, 'waiting_limit');
  const record = s.visualGroupProgress.done[0],
    bytes = await legacyTermination(s, record);
  s.retryAt = new Date(0).toISOString();
  await saveTask(s);
  const resumed = await loadTask(s.root);
  let calls = 0;
  await runTask(resumed, {
    executeCheck: async () => assert.fail('Capture is current'),
    invokeAgent: async o => {
      calls++;
      return o.purpose === 'visual-review' ? visualResponse(o) : review(o);
    },
  });
  assert.equal(calls, 0, 'Unknown completed group must not fall through to next dispatch');
  await retained(resumed, 'provider');
  const receipt = inspected(resumed);
  await saveTask(resumed);
  await runTask(resumed, {
    executeCheck: capture,
    invokeAgent: async o => {
      calls++;
      return o.purpose === 'visual-review' ? visualResponse(o) : review(o);
    },
  });
  assert.equal(calls, 2, 'Inspected invalid group is rerun, followed by the outstanding group');
  assert.equal(resumed.status, 'verified', resumed.stopReason);
  assert.equal(resumed.interruption, receipt);
  assert.equal(await readFile(join(s.root, record.log), 'utf8'), bytes);
});

test('completed grouped visual evidence inspects its linked original process logs before certifying quality', async t => {
  const { s, capture } = await visualFixture(t);
  await runTask(s, {
    executeCheck: capture,
    invokeAgent: async o => (o.purpose === 'visual-review' ? visualResponse(o) : review(o)),
  });
  assert.equal(s.status, 'verified', s.stopReason);
  const record = s.visualReviews[0],
    combinedPath = join(s.root, record.log),
    combined = JSON.parse(await readFile(combinedPath, 'utf8'));
  const child = combined.groups[0],
    bytes = await legacyTermination(s, child);
  const combinedBytes = JSON.stringify(combined);
  await writeFile(combinedPath, combinedBytes);
  record.logHash = sha(combinedBytes);
  await saveTask(s);
  const before = await readFile(join(s.root, '.chalko/task.json'), 'utf8'),
    report = await statusReport(s);
  assert.equal(report.gate.status, 'Blocked');
  assert.equal(await readFile(join(s.root, '.chalko/task.json'), 'utf8'), before);
  const receipt = s.interruption.processes.find(p => p.log === child.log);
  assert.ok(receipt);
  assert.equal(receipt.logHash, child.logHash);
  assert.equal(receipt.confirmed, false);
  assert.equal(await readFile(join(s.root, child.log), 'utf8'), bytes);
  const resumed = await loadTask(s.root);
  await runTask(resumed, {
    executeCheck: async () => assert.fail('Linked unknown process blocks checks'),
    invokeAgent: async () => assert.fail('Linked unknown process blocks provider dispatch'),
  });
  assert.equal(resumed.status, 'blocked');
});

test('legacy unconfirmed source cannot be erased by direct task replacement', async t => {
  const s = await fixture(t);
  await runTask(s, { executeCheck: success, invokeAgent: async o => review(o) });
  await legacyTermination(s, s.reviews[0]);
  const before = await readFile(join(s.root, '.chalko/task.json'), 'utf8');
  await assert.rejects(
    createTask(s.root, 'audit', { checksOnly: true, trustChecks: true }),
    /termination|unconfirmed|recovery/i,
  );
  assert.equal(await readFile(join(s.root, '.chalko/task.json'), 'utf8'), before);
});
test('CLI new task inspects legacy process logs before archiving and only explicit trusted inspection can replace it', async t => {
  const s = await fixture(t);
  await runTask(s, { executeCheck: success, invokeAgent: async o => review(o) });
  const record = s.reviews[0],
    bytes = await legacyTermination(s, record);
  const { execFile } = await import('node:child_process'),
    { promisify } = await import('node:util'),
    { fileURLToPath } = await import('node:url'),
    exec = promisify(execFile);
  const cli = new URL('../scripts/chalko.mjs', import.meta.url),
    args = ['audit', s.root, '--new', '--checks-only', '--trust-checks', '--json'];
  await exec(process.execPath, [fileURLToPath(cli), ...args], { windowsHide: true, timeout: 15000 }).catch(
    error => error,
  );
  const prior = await loadTask(s.root);
  assert.equal(prior.id, s.id);
  assert.equal(interruptionUnresolved(prior.interruption), true);
  const driver =
    'import{main}from' +
    JSON.stringify(cli.href) +
    ';process.exitCode=await main(' +
    JSON.stringify([...args, '--reconcile']) +
    ',{stdin:{isTTY:true}});';
  await exec(process.execPath, ['--input-type=module', '-e', driver], { windowsHide: true, timeout: 15000 }).catch(
    error => error,
  );
  const next = await loadTask(s.root);
  assert.notEqual(next.id, s.id, 'Explicit inspected old receipt permits replacement');
  assert.equal(await readFile(join(s.root, record.log), 'utf8'), bytes);
});
test('gate inspects accepted legacy process evidence before any task replacement or dispatch', async t => {
  const s = await fixture(t);
  await runTask(s, { executeCheck: success, invokeAgent: async o => review(o) });
  await legacyTermination(s, s.reviews[0]);
  const { runGate } = await import('../scripts/chalko/gate.mjs');
  let dispatches = 0;
  const result = await runGate({
    harness: 'claude',
    root: s.root,
    input: { cwd: s.root, session_id: 'legacy-replacement', hook_event_name: 'Stop' },
    options: { checksOnly: true, requireTests: false },
    deps: {
      env: {},
      runTask: async state => {
        dispatches++;
        return state;
      },
    },
  });
  assert.equal(result.kind, 'human');
  assert.match(result.message, /process|termination/i);
  assert.equal(dispatches, 0);
  assert.equal((await loadTask(s.root)).id, s.id);
});
