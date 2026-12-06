import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, loadTask, saveTask, statusReport, failureKey } from '../scripts/chalko/harness.mjs';
import { failedCheckParts, failedCheckDetail } from '../scripts/chalko/check-output.mjs';
import { withVerdicts, suppliedPriorFindings } from './support/prior-verdicts.mjs';
// A local failure that a repair leaves as it was is retried once with a different, narrower strategy instead of the same batch the same
// way again; after that focused retry also leaves it unchanged, the stall stop applies. Synthetic fixtures only.
const usage = { inputTokens: 1, outputTokens: 1 };
test('the failure identity survives a reworded finding and ignores volatile check output', () => {
  const a = {
    id: 'a1',
    path: 'app.mjs',
    line: 3,
    title: 'Wrong answer',
    expected: '43',
    actual: '42',
    jobId: 'source-architecture',
  };
  const b = {
    ...a,
    id: 'b2',
    title: 'Answer constant is off by one',
    expected: 'answer is 43',
    actual: 'answer is 42',
  };
  assert.equal(failureKey(a), failureKey(b), 'same file and line is the same failure, whatever the wording');
  assert.notEqual(failureKey(a), failureKey({ ...a, line: 4 }));
  assert.notEqual(failureKey(a), failureKey({ ...a, path: 'other.mjs' }));
  const report = n =>
    '{"checks":[{"id":"total","passed":false,"criterion":"Shows the total","actual":"took ' +
    n +
    ' ms"},{"id":"header","passed":true}]}';
  assert.deepEqual(failedCheckParts(report(12)), ['total']);
  assert.equal(failedCheckParts('plain text failure'), null);
  const check = parts => ({
    id: 'check:product',
    path: 'package.json',
    line: 1,
    actual: 'Nonzero exit: 1',
    detail: 'took ' + Math.random(),
    failureParts: parts,
  });
  assert.equal(
    failureKey(check(['total'])),
    failureKey(check(['total'])),
    'timing noise in the detail does not change the identity',
  );
  assert.notEqual(
    failureKey(check(['total'])),
    failureKey(check(['header', 'total'])),
    'a different set of failing parts is a different failure',
  );
  assert.equal(
    failureKey({ ...a, origin: 'visual' }),
    null,
    'design and visual findings are not narrowed to a single-file retry',
  );
  assert.equal(failureKey({ ...a, origin: 'uiux' }), null);
  assert.equal(
    failureKey({ ...a, jobId: 'architecture-security' }),
    null,
    'cross-module architecture findings are not narrowed',
  );
});
async function fixture(
  t,
  {
    maxIterations = 4,
    checks = [{ id: 'contract', command: [process.execPath, '-e', 'process.exit(0)'] }],
    repairStrategy = 'native',
    app = 'export const answer=42;\n',
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-switch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.mjs'), app);
  await writeFile(join(root, 'notes.mjs'), 'export const note=1;\n');
  await writeFile(join(root, 'chalko.config.json'), JSON.stringify({ checks }));
  return createTask(root, 'fix', {
    adapter: 'claude',
    trustChecks: true,
    repairStrategy,
    concurrency: 1,
    maxAgentCalls: 40,
    maxIterations,
  });
}
// Each repair changes notes.mjs only, so the source changes but the defect in app.mjs never does. `findings` builds the review's findings
// from the current files and the round number.
const agent = (s, log, findings) => async o => {
  if (o.readOnly === false) {
    log.prompts.push(o.prompt);
    await writeFile(join(s.root, 'notes.mjs'), 'export const note=' + (log.prompts.length + 1) + ';\n');
    return { status: 'completed', providerInvoked: true, usage, exitCode: 0, text: 'done' };
  }
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
    code = await readFile(join(s.root, 'app.mjs'), 'utf8'),
    note = await readFile(join(s.root, 'notes.mjs'), 'utf8');
  const found = findings({ code, note, round: log.prompts.length }).filter(f => paths.includes(f.path));
  return withVerdicts(
    o.prompt,
    {
      status: 'completed',
      providerInvoked: true,
      usage,
      exitCode: 0,
      text: JSON.stringify({
        findings: found,
        reviewedFiles: paths,
        reviewedObjectives: ['source', 'architecture', 'security'],
        summary: 'x',
      }),
    },
    () => code.includes('42'),
  );
};
const wrong = (title = 'Wrong answer') => ({
  title,
  severity: 'high',
  path: 'app.mjs',
  line: 1,
  expected: '43',
  actual: '42',
  reproduction: ['run'],
  evidence: ['app.mjs:1'],
});
test('a failure left unchanged by a repair gets one focused retry with a different strategy, then the stall stop', async t => {
  const s = await fixture(t),
    log = { prompts: [] };
  await runTask(s, { invokeAgent: agent(s, log, ({ code }) => (code.includes('42') ? [wrong()] : [])) });
  assert.equal(log.prompts.length, 2, 'one normal repair and one focused retry, not four of the same');
  assert.doesNotMatch(log.prompts[0], /Strategy change \(focused retry\)/);
  assert.match(log.prompts[1], /Strategy change \(focused retry\): the previous repair left this failure unchanged/);
  assert.match(
    log.prompts[1],
    /That repair changed \["notes\.mjs"\]/,
    'the retry is told what the failed attempt changed',
  );
  assert.match(log.prompts[1], /report exactly what is missing as the blocker instead of guessing/);
  assert.match(s.stopReason, /^No progress: 1 finding\(s\) stayed unchanged after 2 repairs: Wrong answer/);
  assert.notEqual(s.status, 'verified');
  assert.deepEqual(
    s.repairs.map(r => [r.status, r.strategy ?? 'standard']),
    [
      ['applied', 'standard'],
      ['applied', 'focused-retry'],
    ],
    'the failed attempts stay recorded',
  );
  assert.deepEqual(s.repairs[0].changedFiles, ['notes.mjs']);
  const key = failureKey(s.findings[0]);
  assert.deepEqual(
    s.events
      .filter(e => /^(?:failure-repeated|strategy-switch)/.test(e.type))
      .map(e => [e.type, e.detail.status ?? null]),
    [
      ['failure-repeated', null],
      ['strategy-switch', null],
      ['strategy-switch-result', 'unchanged'],
    ],
  );
  const loop = (await statusReport(s)).loop;
  assert.deepEqual(
    loop.strategySwitches.map(x => [x.key, x.status, x.afterRepair, x.repair]),
    [[key, 'unchanged', 1, 2]],
  );
  assert.deepEqual(
    loop.rounds.map(r => r.repeated),
    [1, 1],
  );
});
test('a reviewer rewording the same defect still counts as the same failure, so the loop does not spend every round on it', async t => {
  const s = await fixture(t),
    log = { prompts: [] };
  const titles = [
    'Wrong answer',
    'Answer constant is off by one',
    'The exported value is incorrect',
    'Constant should be forty-three',
    'Bad value',
  ];
  await runTask(s, {
    invokeAgent: agent(s, log, ({ code, round }) => (code.includes('42') ? [wrong(titles[round])] : [])),
  });
  assert.equal(log.prompts.length, 2, 'a normal repair and one focused retry');
  assert.match(log.prompts[1], /Strategy change \(focused retry\)/);
  assert.match(s.stopReason, /^No progress: /);
  assert.notEqual(s.status, 'verified');
  assert.equal((await statusReport(s)).loop.strategySwitches[0].status, 'unchanged');
});
test('the focused retry is narrowed to the repeated failure; findings that changed keep the normal strategy', async t => {
  const s = await fixture(t),
    log = { prompts: [] };
  const note = n => ({
    title: 'Note mismatch',
    severity: 'medium',
    path: 'notes.mjs',
    line: 1,
    expected: 'note is 0',
    actual: 'note is ' + n,
    reproduction: ['read'],
    evidence: ['notes.mjs:1'],
  });
  await runTask(s, {
    invokeAgent: agent(s, log, ({ code, note: text }) => [
      ...(code.includes('42') ? [wrong()] : []),
      note(text.match(/\d+/)[0]),
    ]),
  });
  assert.match(log.prompts[0], /Note mismatch/);
  assert.match(log.prompts[1], /Strategy change \(focused retry\)/);
  assert.doesNotMatch(log.prompts[1], /Note mismatch/, 'the changed finding is not in the focused batch');
  const a = s.findings.find(f => f.title === 'Wrong answer'),
    b = s.findings.find(f => f.title === 'Note mismatch');
  assert.deepEqual(s.repairs[1].findings, [a.id]);
  assert.deepEqual(s.repairs[1].focusedFailures, [failureKey(a)]);
  assert.ok(
    s.repairs.slice(2).every(r => r.strategy === undefined && r.findings.includes(b.id) && !r.findings.includes(a.id)),
    'after the retry the stalled failure is not retried again',
  );
  assert.equal(Object.keys(s.strategySwitches).length, 1, 'the switch happens once, for the repeated failure only');
});
test('a required check failing with the same parts after a repair gets the focused retry, and the final gate still requires it', async t => {
  const report = '{"checks":[{"id":"total","passed":false,"criterion":"Shows the total","actual":"missing"}]}';
  const s = await fixture(t, {
      checks: [
        { id: 'product', command: [process.execPath, '-e', 'console.log(process.argv[1]);process.exit(1)', report] },
      ],
    }),
    log = { prompts: [] };
  await runTask(s, { invokeAgent: agent(s, log, () => []) });
  assert.equal(log.prompts.length, 2);
  assert.match(
    log.prompts[1],
    /Strategy change \(focused retry\): the previous repair left this failure unchanged: \["check:product"\]/,
  );
  const check = s.findings.find(f => f.id === 'check:product');
  assert.deepEqual(check.failureParts, ['total']);
  assert.equal(s.strategySwitches[failureKey(check)].status, 'unchanged');
  assert.match(s.stopReason, /^No progress: /);
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
});
// A reviewer that inspects current source: each prior stays open only while this round still reports a finding with its title.
const titled = (s, log, findings, write) => async o => {
  if (o.readOnly === false || /Produce a read-only edit proposal/.test(o.prompt)) return write(o);
  const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
    code = await readFile(join(s.root, 'app.mjs'), 'utf8');
  const found = findings({ code, round: log.prompts.length }).filter(f => paths.includes(f.path));
  const priorFindings = suppliedPriorFindings(o.prompt).map(p => {
    const open = found.some(f => f.title === s.findings.find(x => x.id === p.id)?.title);
    return {
      id: p.id,
      status: open ? 'unresolved' : 'resolved',
      evidence:
        p.path +
        ':' +
        p.line +
        (open ? ' still shows the reported defect' : ' inspected; the reported behavior is no longer present'),
    };
  });
  return {
    status: 'completed',
    providerInvoked: true,
    usage,
    exitCode: 0,
    text: JSON.stringify({
      findings: found,
      reviewedFiles: paths,
      reviewedObjectives: ['source', 'architecture', 'security'],
      summary: 'x',
      priorFindings,
    }),
  };
};
const nativeWrite =
  (s, log, content = n => 'export const note=' + (n + 1) + ';\n') =>
  async o => {
    log.prompts.push(o.prompt);
    await writeFile(join(s.root, 'notes.mjs'), content(log.prompts.length));
    return { status: 'completed', providerInvoked: true, usage, exitCode: 0, text: 'done' };
  };
test('a plain-text check that fails on fewer cases after each repair is progress, not a repeated failure', async t => {
  // Review finding 1: the identity of a check without a JSON report includes its output excerpt, so a shrinking failure list is progress.
  const script =
    "const n=+require('fs').readFileSync(require('path').join(process.argv[1],'notes.mjs'),'utf8').match(/[0-9]+/)[0];const left=5-n;for(let i=0;i<left;i++)console.log('not ok '+(i+1)+' - case '+(n+i));console.log('# fail '+left);process.exit(left>0?1:0)";
  const s = await fixture(t, {
      maxIterations: 6,
      checks: [{ id: 'unit', command: [process.execPath, '-e', script, '.'] }],
    }),
    log = { prompts: [] };
  await runTask(s, { invokeAgent: titled(s, log, () => [], nativeWrite(s, log)) });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(log.prompts.length, 4);
  assert.ok(log.prompts.every(p => !/Strategy change/.test(p)));
  assert.deepEqual((await statusReport(s)).loop.strategySwitches, []);
  const plain = detail =>
    failureKey({
      id: 'check:unit',
      path: 'package.json',
      line: 1,
      actual: 'Nonzero exit: 1',
      detail,
      failureParts: null,
    });
  assert.notEqual(
    plain('Output (3 lines): not ok 1 - case 2 | not ok 2 - case 3 | # fail 2'),
    plain('Output (2 lines): not ok 1 - case 3 | # fail 1'),
  );
});
test('a different defect reported on the same line after each fix gets normal repairs and is never stalled', async t => {
  // Review finding 2: a finding that was never in a repair batch, with its own evidence, is not a repeat of the one before it.
  const s = await fixture(t, { maxIterations: 6 }),
    log = { prompts: [] },
    defects = ['Missing input validation', 'Unhandled null', 'Off-by-one in total', 'Wrong rounding', 'Leaks handle'];
  const findings = ({ round }) =>
    round < defects.length
      ? [
          {
            title: defects[round],
            severity: 'high',
            path: 'app.mjs',
            line: 1,
            expected: 'no ' + defects[round],
            actual: defects[round] + ' present (round ' + round + ')',
            reproduction: ['run ' + round],
            evidence: ['app.mjs:1'],
          },
        ]
      : [];
  await runTask(s, {
    invokeAgent: titled(s, log, findings, async o => {
      log.prompts.push(o.prompt);
      await writeFile(join(s.root, 'app.mjs'), 'export const answer=42; // v' + log.prompts.length + '\n');
      return { status: 'completed', providerInvoked: true, usage, exitCode: 0, text: 'done' };
    }),
  });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(log.prompts.length, 5);
  // The harness keeps a prior finding open while any finding is reported at its location (settleReviewFindings), so the first defect is
  // still open and unchanged after the first repair and may get the retry; a retry never names a finding the previous repair was not given.
  for (const entry of Object.values(s.strategySwitches ?? {}))
    assert.ok(
      entry.findings.every(id => s.repairs[entry.afterRepair - 1].findings.includes(id)),
      'a retry names only findings the previous repair was given',
    );
  assert.ok(
    s.repairs.every((r, i) => r.strategy !== 'focused-retry' || s.repairs[i - 1].findings.includes(r.findings[0])),
  );
});
test('the failure-stall mark does not stall a new defect at the same place that was never repaired', async t => {
  const s = await fixture(t, { maxIterations: 5 }),
    log = { prompts: [] };
  const fresh = {
    title: 'Leaks handle',
    severity: 'high',
    path: 'app.mjs',
    line: 1,
    expected: 'handle closed',
    actual: 'handle left open',
    reproduction: ['open twice'],
    evidence: ['app.mjs:1'],
  };
  await runTask(s, {
    invokeAgent: titled(
      s,
      log,
      ({ code, round }) => [...(code.includes('42') ? [wrong()] : []), ...(round === 2 ? [fresh] : [])],
      nativeWrite(s, log),
    ),
  });
  assert.equal(log.prompts.length, 4, 'the new defect gets normal repairs instead of being stalled with none');
  const leak = s.findings.find(f => f.title === 'Leaks handle'),
    answer = s.findings.find(f => f.title === 'Wrong answer');
  // The new defect is repaired normally after the retried one stalls, instead of being stalled without a repair. The harness keeps it open
  // while the stalled defect is still reported at the same line (settleReviewFindings), so the older counter stalls it after its own two
  // normal repairs; it gets no second focused retry, because the identity's one retry is spent.
  assert.ok(
    s.repairs[2].findings.includes(leak.id) &&
      !s.repairs[2].findings.includes(answer.id) &&
      s.repairs[2].strategy === undefined,
    'the never-attempted defect gets a normal repair',
  );
  assert.ok(s.repairs.slice(2).every(r => r.strategy === undefined));
  assert.equal(log.prompts.length, 4);
  assert.deepEqual(s.findingStall[leak.id].unchanged, 2, 'it stalls on its own repairs, not on the earlier retry');
});
test('under proposal-only repair a pending check retry keeps the source findings the normal batch would send, so it never blocks', async t => {
  // Review finding 3: a check-only focus batch has no editable path, and the proposal policy blocked it on every resume.
  const report = '{"checks":[{"id":"total","passed":false,"criterion":"Shows the total","actual":"missing"}]}';
  const s = await fixture(t, {
      repairStrategy: 'proposal',
      app: 'export const a=1;\nexport const b=2;\nexport const c=3;\nexport const d=4;\n',
      checks: [
        { id: 'product', command: [process.execPath, '-e', 'console.log(process.argv[1]);process.exit(1)', report] },
      ],
    }),
    log = { prompts: [] };
  const findings = ({ round }) =>
    round < 3
      ? [
          {
            title: 'Defect at line ' + (round + 1),
            severity: 'high',
            path: 'app.mjs',
            line: round + 1,
            expected: 'ok ' + (round + 1),
            actual: 'bad ' + (round + 1),
            reproduction: ['run'],
            evidence: ['app.mjs:' + (round + 1)],
          },
        ]
      : [];
  const propose = async o => {
    log.prompts.push(o.prompt);
    const text = await readFile(join(s.root, 'app.mjs'), 'utf8');
    return {
      status: 'completed',
      providerInvoked: true,
      usage,
      exitCode: 0,
      text: JSON.stringify({
        edits: [
          {
            path: 'app.mjs',
            expectedHash: createHash('sha256').update(text).digest('hex'),
            content: text + '// r' + log.prompts.length + '\n',
          },
        ],
        summary: 'x',
      }),
    };
  };
  await runTask(s, { invokeAgent: titled(s, log, findings, propose) });
  assert.doesNotMatch(String(s.stopReason), /bounded proposal scope/);
  assert.equal(log.prompts.length, 3);
  assert.equal(s.repairs[1].strategy, 'focused-retry');
  assert.ok(
    s.repairs[1].findings.some(id => !id.startsWith('check:')) && s.repairs[1].findings.includes('check:product'),
  );
  assert.match(log.prompts[1], /Strategy change \(focused retry\)/);
  const again = await loadTask(s.root);
  await runTask(again, {
    invokeAgent: async () => {
      throw Error('no call expected');
    },
  });
  assert.doesNotMatch(String(again.stopReason), /bounded proposal scope/);
  assert.equal(again.repairs.length, 3);
});
test('a checkpoint from before the strategy switch and stall tracking resumes, and the strategy change starts from the first repair that records its failures', async t => {
  const s = await fixture(t, { maxIterations: 1 }),
    log = { prompts: [] },
    run = () => titled(s, log, ({ code }) => (code.includes('42') ? [wrong()] : []), nativeWrite(s, log));
  await runTask(s, { invokeAgent: run() });
  assert.equal(log.prompts.length, 1);
  for (const r of s.repairs)
    for (const k of ['failureKeys', 'failureEvidence', 'changedFiles', 'strategy', 'focusedFailures', 'progress'])
      delete r[k];
  for (const k of ['strategySwitches', 'findingStall', 'loopRounds', 'loopPhaseSeen']) delete s[k];
  s.options.maxIterations = 4;
  s.status = 'running';
  s.stopReason = null;
  await saveTask(s);
  const again = await loadTask(s.root);
  again.status = 'running';
  await runTask(again, {
    invokeAgent: titled(again, log, ({ code }) => (code.includes('42') ? [wrong()] : []), nativeWrite(again, log)),
  });
  assert.deepEqual(
    again.repairs.map(r => r.strategy ?? 'standard'),
    ['standard', 'standard', 'focused-retry'],
  );
  assert.match(again.stopReason, /^No progress: 1 finding\(s\) stayed unchanged after 2 repairs: Wrong answer/);
});
test('a focused retry that changes no source is recorded as unchanged and stops as no progress', async t => {
  const s = await fixture(t),
    log = { prompts: [] };
  const write = async o => {
    log.prompts.push(o.prompt);
    if (log.prompts.length === 1) await writeFile(join(s.root, 'notes.mjs'), 'export const note=2;\n');
    return { status: 'completed', providerInvoked: true, usage, exitCode: 0, text: 'done' };
  };
  await runTask(s, { invokeAgent: titled(s, log, ({ code }) => (code.includes('42') ? [wrong()] : []), write) });
  assert.equal(log.prompts.length, 2);
  assert.equal(s.stopReason, 'No progress: repair did not change source');
  assert.equal(s.repairs[1].strategy, 'focused-retry');
  const entry = Object.values(s.strategySwitches)[0];
  assert.equal(entry.status, 'unchanged');
  assert.ok(s.events.some(e => e.type === 'strategy-switch-result' && e.detail.reason === 'source unchanged'));
});
test('a scheduled retry whose finding stalls on the older counter first is closed with a reason, never left pending', async t => {
  // A pending entry left behind could later fire a retry note that no longer describes the batch.
  const s = await fixture(t, { maxIterations: 1 }),
    log = { prompts: [] };
  await runTask(s, {
    invokeAgent: titled(s, log, ({ code }) => (code.includes('42') ? [wrong()] : []), nativeWrite(s, log)),
  });
  assert.equal(Object.values(s.strategySwitches)[0].status, 'pending');
  const id = s.findings[0].id;
  s.findingStall[id].unchanged = 2;
  s.options.maxIterations = 4;
  s.status = 'running';
  s.stopReason = null;
  await saveTask(s);
  const again = await loadTask(s.root);
  again.status = 'running';
  await runTask(again, {
    invokeAgent: titled(again, log, ({ code }) => (code.includes('42') ? [wrong()] : []), nativeWrite(again, log)),
  });
  assert.equal(log.prompts.length, 1, 'no repair for a stalled finding');
  const entry = Object.values(again.strategySwitches)[0];
  assert.equal(entry.status, 'skipped');
  assert.match(entry.reason, /stalled|no longer repairable/);
});
// Plain-text test-runner output carries timings and timestamps that change on every run of the same failure.
const runnerOutput = ({
  t1 = '0.8395',
  t2 = '0.099',
  duration = '54.7503',
  at = '2026-11-15T10:21:07.123Z',
  elapsed = '1.2',
  fail = 1,
  got = 20,
}) =>
  [
    '✖ adds (' + t1 + 'ms)',
    '✔ ok (' + t2 + 'ms)',
    'ℹ tests 3',
    'ℹ fail ' + fail,
    'ℹ duration_ms ' + duration,
    '# fail ' + fail,
    'Run finished at ' + at + ' in ' + elapsed + 's',
    'AssertionError [ERR_ASSERTION]: expected 30, got ' + got,
    '    at TestContext.<anonymous> (file:///repo/test/total.test.mjs:2:25)',
    '  actual: ' + got + ',',
    '  expected: 30,',
    "  operator: 'strictEqual'",
  ].join('\n');
const plainKey = output =>
  failureKey({
    id: 'check:unit',
    path: 'package.json',
    line: 1,
    actual: 'Nonzero exit: 1',
    detail: failedCheckDetail(output),
    failureParts: failedCheckParts(output),
  });
test('two runs of the same plain-text failure that differ only in timings and timestamps have the same identity', () => {
  const a = runnerOutput({}),
    b = runnerOutput({
      t1: '1.5735',
      t2: '0.1283',
      duration: '61.2',
      at: '2026-11-15T10:24:59.870+03:00',
      elapsed: '0.98',
    });
  assert.notEqual(failedCheckDetail(a), failedCheckDetail(b), 'the excerpts differ');
  assert.equal(plainKey(a), plainKey(b));
  assert.equal(plainKey('Done in 1.2s, (2s) total'), plainKey('Done in 3.75s, (12s) total'));
});
test('a plain-text failure with fewer failing cases or different assertion values keeps a different identity', () => {
  assert.notEqual(
    plainKey(runnerOutput({ fail: 3 })),
    plainKey(runnerOutput({ fail: 2 })),
    '# fail 3 and # fail 2 differ',
  );
  assert.notEqual(
    plainKey(runnerOutput({ got: 20 })),
    plainKey(runnerOutput({ got: 25 })),
    'expected 30, got 20 and got 25 differ',
  );
});
test('a plain-text check that keeps failing with only timing noise gets one focused retry, then the stall stop', async t => {
  const script =
    "const r=n=>(Math.random()*n).toFixed(4);console.log('not ok 1 - adds ('+r(3)+'ms)');console.log('# fail 1');console.log('duration_ms '+r(90));console.log('finished at '+new Date().toISOString()+' in '+r(2)+'s');console.log('AssertionError: expected 30, got 20');process.exit(1)";
  const s = await fixture(t, { checks: [{ id: 'unit', command: [process.execPath, '-e', script] }] }),
    log = { prompts: [] };
  await runTask(s, { invokeAgent: titled(s, log, () => [], nativeWrite(s, log)) });
  assert.equal(log.prompts.length, 2, 'one normal repair and one focused retry');
  assert.match(
    log.prompts[1],
    /Strategy change \(focused retry\): the previous repair left this failure unchanged: \["check:unit"\]/,
  );
  assert.deepEqual(
    s.repairs.map(r => r.strategy ?? 'standard'),
    ['standard', 'focused-retry'],
  );
  assert.equal(Object.values(s.strategySwitches)[0].status, 'unchanged');
  assert.match(s.stopReason, /^No progress: 1 finding\(s\) stayed unchanged after 2 repairs: Validation failed: unit/);
  assert.notEqual((await statusReport(s)).gate.status, 'Verified');
});
test('focused retry includes co-located open findings sharing the same failure location and excludes unrelated unchanged source findings only when none remain', async t => {
  // Repair 1 fixed defect A at app.mjs:1, round 1 review reported new defect B at app.mjs:1,
  // settleReviewFindings kept A open because of B, and focused retry must include B alongside A instead of stopping with no source edits.
  const s = await fixture(t, { maxIterations: 5, app: 'export const mode="live";\nexport const crossRow=false;\n' }),
    log = { prompts: [] };
  const findingA = {
    title: 'Uses live select',
    severity: 'low',
    path: 'app.mjs',
    line: 1,
    expected: 'row mode',
    actual: 'reads live mode',
    reproduction: ['change select'],
    evidence: ['app.mjs:1'],
  };
  const findingB = {
    title: 'Per-row stock check',
    severity: 'critical',
    path: 'app.mjs',
    line: 1,
    expected: 'combined stock',
    actual: 'checks one row at a time',
    reproduction: ['add two rows'],
    evidence: ['app.mjs:1'],
  };
  const extraColocated = Array.from({ length: 12 }, (_, i) => ({
    title: 'Extra co-located issue ' + i,
    severity: 'high',
    path: 'app.mjs',
    line: 1,
    expected: 'clean ' + i,
    actual: 'bad ' + i,
    reproduction: ['r' + i],
    evidence: ['app.mjs:1'],
  }));
  await runTask(s, {
    invokeAgent: async o => {
      if (o.readOnly === false) {
        log.prompts.push(o.prompt);
        if (log.prompts.length === 1)
          await writeFile(join(s.root, 'app.mjs'), 'export const mode="row";\nexport const crossRow=false;\n');
        else if (o.prompt.includes('Per-row stock check'))
          await writeFile(join(s.root, 'app.mjs'), 'export const mode="row";\nexport const crossRow=true;\n');
        return { status: 'completed', providerInvoked: true, usage, exitCode: 0, text: 'done' };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        code = await readFile(join(s.root, 'app.mjs'), 'utf8');
      const found = [];
      if (paths.includes('app.mjs')) {
        if (code.includes('mode="live"')) found.push(findingA);
        else if (code.includes('crossRow=false')) found.push(findingB, ...extraColocated);
      }
      const priorFindings = suppliedPriorFindings(o.prompt).map(p => ({
        id: p.id,
        status:
          (p.title === 'Uses live select' && code.includes('mode="row"')) || !code.includes('crossRow=false')
            ? 'resolved'
            : 'unresolved',
        evidence: p.path + ':' + p.line + ' inspected; reported defect no longer occurs',
      }));
      return {
        status: 'completed',
        providerInvoked: true,
        usage,
        exitCode: 0,
        text: JSON.stringify({
          findings: found,
          reviewedFiles: paths,
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'x',
          priorFindings,
        }),
      };
    },
  });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(
    log.prompts.length,
    2,
    'repair 2 receives co-located Per-row stock check and resolves both in one focused retry',
  );
  assert.match(log.prompts[1], /Strategy change \(focused retry\)/);
  assert.match(log.prompts[1], /co-located findings at that location/);
  assert.match(log.prompts[1], /Per-row stock check/);
  assert.equal(s.repairs[1].findings[0], s.findings.find(f => f.title === 'Uses live select').id);
  assert.ok(
    s.repairs[1].findings.includes(s.findings.find(f => f.title === 'Per-row stock check').id),
    'higher-severity co-located critical finding is prioritized right behind primary without evicting low-severity primary',
  );
  assert.equal(s.repairs[1].findings.length, 12, 'batch stays bounded at 12 source items');
});
test('when a narrowed focused retry makes no edits while another file still has non-stalled source findings, runTask continues to repair the remaining findings', async t => {
  const s = await fixture(t, { maxIterations: 5, app: 'export const fixedA=true;\n' }),
    log = { prompts: [] };
  await runTask(s, {
    invokeAgent: async o => {
      if (o.readOnly === false) {
        log.prompts.push(o.prompt);
        if (log.prompts.length === 1)
          await writeFile(join(s.root, 'app.mjs'), 'export const fixedA=true; // touched\n');
        else if (o.prompt.includes('Notes bug')) await writeFile(join(s.root, 'notes.mjs'), 'export const note=0;\n');
        return { status: 'completed', providerInvoked: true, usage, exitCode: 0, text: 'done' };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        note = await readFile(join(s.root, 'notes.mjs'), 'utf8');
      const found = [];
      if (paths.includes('app.mjs') && log.prompts.length === 0) found.push(wrong());
      else if (paths.includes('app.mjs') && log.prompts.length === 1)
        found.push(wrong(), {
          title: 'Notes bug',
          severity: 'medium',
          path: 'notes.mjs',
          line: 1,
          expected: 'note 0',
          actual: 'note 1',
          reproduction: ['read'],
          evidence: ['notes.mjs:1'],
        });
      else if (paths.includes('notes.mjs') && !note.includes('note=0'))
        found.push({
          title: 'Notes bug',
          severity: 'medium',
          path: 'notes.mjs',
          line: 1,
          expected: 'note 0',
          actual: 'note 1',
          reproduction: ['read'],
          evidence: ['notes.mjs:1'],
        });
      const priorFindings = suppliedPriorFindings(o.prompt).map(p => ({
        id: p.id,
        status: p.title === 'Wrong answer' ? 'unresolved' : 'resolved',
        evidence: p.path + ':' + p.line + ' inspected; reported defect no longer occurs',
      }));
      return {
        status: 'completed',
        providerInvoked: true,
        usage,
        exitCode: 0,
        text: JSON.stringify({
          findings: found,
          reviewedFiles: paths,
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'x',
          priorFindings,
        }),
      };
    },
  });
  // Repair 1 fixed nothing on app.mjs (only notes bug isn't focused); focused retry runs on Wrong answer and edits nothing; then Notes bug still gets repaired!
  assert.equal(s.repairs.length, 3);
  assert.equal(s.repairs[1].strategy, 'focused-retry');
  assert.deepEqual(s.repairs[1].changedFiles, []);
  assert.ok(
    s.repairs[2].changedFiles.includes('notes.mjs'),
    'remaining Notes bug still gets repaired after narrowed no-edit retry',
  );
});
test('resolving the primary focused-retry finding clears the switch without stalling a co-located finding after only one repair', async t => {
  // Repair 2 (focused-retry on A with co-located B) fixed A, left B open after only 1 repair attempt,
  // and must mark A's switch cleared so B still gets its second repair (with unresolvedEvidence) instead of stalling at unchanged=1.
  const s = await fixture(t, { maxIterations: 5, app: 'export const a=false;\nexport const b=false;\n' }),
    log = { prompts: [] };
  const findingA = {
    title: 'Defect A',
    severity: 'medium',
    path: 'app.mjs',
    line: 1,
    expected: 'a is true',
    actual: 'a is false',
    reproduction: ['check a'],
    evidence: ['app.mjs:1'],
  };
  const findingB = {
    title: 'Defect B',
    severity: 'medium',
    path: 'app.mjs',
    line: 1,
    expected: 'b is true',
    actual: 'b is false',
    reproduction: ['check b'],
    evidence: ['app.mjs:1'],
  };
  const bEvidence = 'app.mjs:2 still keeps b=false on combined path';
  await runTask(s, {
    invokeAgent: async o => {
      if (o.readOnly === false) {
        log.prompts.push(o.prompt);
        if (log.prompts.length === 1)
          await writeFile(join(s.root, 'app.mjs'), 'export const a=false; // r1\nexport const b=false;\n');
        else if (log.prompts.length === 2)
          await writeFile(join(s.root, 'app.mjs'), 'export const a=true;\nexport const b=false; // r2\n');
        else if (log.prompts.length === 3 && o.prompt.includes(bEvidence))
          await writeFile(join(s.root, 'app.mjs'), 'export const a=true;\nexport const b=true;\n');
        return { status: 'completed', providerInvoked: true, usage, exitCode: 0, text: 'done' };
      }
      const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]),
        code = await readFile(join(s.root, 'app.mjs'), 'utf8');
      const found = [];
      if (paths.includes('app.mjs')) {
        if (code.includes('a=false')) found.push(findingA);
        if (log.prompts.length === 1 && code.includes('b=false')) found.push(findingB);
      }
      const priorFindings = suppliedPriorFindings(o.prompt).map(p => ({
        id: p.id,
        status:
          (p.title === 'Defect A' && code.includes('a=true')) || (p.title === 'Defect B' && code.includes('b=true'))
            ? 'resolved'
            : 'unresolved',
        evidence:
          p.title === 'Defect B' && code.includes('r2')
            ? bEvidence
            : p.path + ':' + p.line + ' inspected; reported defect no longer occurs',
      }));
      return {
        status: 'completed',
        providerInvoked: true,
        usage,
        exitCode: 0,
        text: JSON.stringify({
          findings: found,
          reviewedFiles: paths,
          reviewedObjectives: ['source', 'architecture', 'security'],
          summary: 'x',
          priorFindings,
        }),
      };
    },
  });
  assert.equal(s.status, 'verified', s.stopReason);
  assert.equal(s.repairs.length, 3);
  assert.equal(s.repairs[1].strategy, 'focused-retry');
  const entry = Object.values(s.strategySwitches)[0];
  assert.equal(entry.status, 'cleared');
  assert.deepEqual(entry.findingsAfter, []);
  assert.equal(s.repairs[2].strategy, undefined);
  assert.match(log.prompts[2], new RegExp(bEvidence));
});
