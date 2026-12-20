import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askReviewer, readAnswer, reviewCommand } from '../src/review/agent.mjs';
import { reviewSource, sourcePrompt } from '../src/review/source.mjs';
import { renderedViews, reviewVisual } from '../src/review/visual.mjs';
import { evaluate } from '../src/evaluate/evaluate.mjs';
import { decide } from '../src/gate/decide.mjs';
import { parseGateOptions } from '../src/gate/options.mjs';

// No test here starts a real model: every reviewer is a stand-in for the CLI or for askReviewer.
const CART = 'export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n';
const { options: GATE } = parseGateOptions(['--harness', 'claude', '--agent', 'claude']);
const OPTIONS = { ...GATE, trustChecks: true, requireTests: false };

async function project(t, files = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-review-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}
const commit = root => {
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base'], {
    cwd: root,
  });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
};
const finding = extra => ({
  path: 'src/cart.js',
  anchor: 'return items.reduce((sum, item) => sum + item.price, 0);',
  severity: 'high',
  title: 'Quantity is ignored',
  expected: 'price times quantity',
  actual: 'price only',
  ...extra,
});
const answering = answer => {
  const calls = [];
  const ask = async (reviewer, request) => {
    calls.push(request);
    return typeof answer === 'function' ? answer(request) : answer;
  };
  return { ask, calls };
};

test('the reviewer gets no tools, a read-only sandbox and the prompt on standard input', () => {
  const claude = reviewCommand(
    { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    { schema: { type: 'object' } },
  );
  const at = flag => claude[claude.indexOf(flag) + 1];
  assert.equal(at('--tools'), '');
  assert.equal(at('--disallowedTools'), 'mcp__*');
  assert.equal(at('--mcp-config'), '{"mcpServers":{}}');
  assert.ok(claude.includes('--strict-mcp-config'));
  assert.match(at('--settings'), /"Read\(\.env\*\)"/);
  assert.deepEqual(
    [at('--json-schema'), at('--model'), at('--effort')],
    ['{"type":"object"}', 'claude-opus-5-5', 'high'],
  );
  const codex = reviewCommand({ agent: 'codex' }, { images: ['/shots/a.png'] });
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(codex.join(' ').includes('--disable shell_tool'));
  assert.deepEqual(codex.slice(-4), ['--image', '/shots/a.png', '--', '-']);
  assert.throws(() => reviewCommand({ agent: 'antigravity' }), /Unknown reviewer/);
});

test('an answer is read from the event stream only when the reviewer finished', () => {
  const lines = (...events) => events.map(event => JSON.stringify(event)).join('\n');
  const result = { type: 'result', subtype: 'success', structured_output: { findings: [] } };
  assert.deepEqual(readAnswer('claude', lines({ type: 'system' }, result)), { answer: { findings: [] } });
  const fenced = { ...result, structured_output: undefined, result: '```json\n{"findings":[1]}\n```' };
  assert.deepEqual(readAnswer('claude', lines(fenced)).answer, { findings: [1] });
  assert.match(readAnswer('claude', lines({ ...result, subtype: 'error_max_turns' })).reason, /error_max_turns/);
  const message = { type: 'item.completed', item: { type: 'agent_message', text: '{"findings":[]}' } };
  assert.deepEqual(readAnswer('codex', lines(message, { type: 'turn.completed' })).answer, { findings: [] });
  assert.match(readAnswer('codex', lines(message)).reason, /before it finished/);
  assert.match(
    readAnswer('codex', lines(message, { type: 'turn.failed', error: { message: 'quota' } })).reason,
    /quota/,
  );
  assert.match(
    readAnswer(
      'codex',
      lines({ ...message, item: { type: 'agent_message', text: 'sure!' } }, { type: 'turn.completed' }),
    ).reason,
    /JSON object/,
  );
});

test('askReviewer sends the prompt as input, keeps standard error apart and explains a failure', async () => {
  const seen = [];
  const run = output => async request => {
    seen.push(request);
    return { status: 'passed', exitCode: 0, output, errors: 'warning\nnot signed in', reason: null };
  };
  const good = JSON.stringify({ type: 'result', subtype: 'success', structured_output: { findings: [] } });
  assert.deepEqual(await askReviewer({ agent: 'claude' }, { root: '/p', prompt: 'review this', run: run(good) }), {
    answer: { findings: [] },
  });
  assert.deepEqual(
    [seen[0].input, seen[0].separateErrors, seen[0].command.includes('review this')],
    ['review this', true, false],
  );
  assert.equal(
    seen[0].env.CHALKO_GATE_ACTIVE,
    '1',
    'a reviewer called from outside the gate is still marked as inside it',
  );
  assert.match(
    (await askReviewer({ agent: 'claude' }, { root: '/p', prompt: 'x', run: run('') })).reason,
    /before it finished \(not signed in\)/,
  );
  const blocked = async () => ({ status: 'blocked', reason: 'Host executable unavailable' });
  assert.match(
    (await askReviewer({ agent: 'codex' }, { root: '/p', prompt: 'x', run: blocked })).reason,
    /codex CLI could not start/,
  );
});

test('a finding counts only when it quotes a line of a file it was given', async t => {
  const root = await project(t, { 'src/cart.js': CART, 'CRITERIA.md': 'Totals include quantity.\n' });
  const { ask, calls } = answering({
    answer: {
      findings: [
        finding(),
        finding({ anchor: 'return items.map(price);', title: 'Invented line' }),
        finding({ path: 'src/other.js', title: 'Unsent file' }),
        finding({
          anchor: '   2| return items.reduce((sum, item) => sum + item.price, 0);',
          title: 'Numbered \u001b[31mcopy',
        }),
      ],
      reviewedFiles: [],
      summary: '',
    },
  });
  const result = await reviewSource(
    { root, paths: ['src/cart.js'], criteria: ['CRITERIA.md'], base: null, reviewer: { agent: 'claude' } },
    { ask },
  );
  assert.deepEqual(
    result.findings.map(item => [item.kind, item.line, item.title]),
    [
      ['review', 2, 'src/cart.js:2: Quantity is ignored'],
      ['review', 2, 'src/cart.js:2: Numbered \\u{1b}[31mcopy'],
    ],
  );
  assert.equal(result.findings[0].key, result.findings[1].key, 'the same quoted line is the same finding');
  assert.deepEqual(result.coverage, [
    '2 source review finding(s) did not quote a line of a file they name and were left out.',
    'The reviewer did not confirm reading src/cart.js.',
  ]);
  const { prompt } = calls[0];
  assert.match(prompt, / {4}2\| {3}return items\.reduce/);
  assert.match(prompt, /criteria CRITERIA\.md\nTotals include quantity\./);
  const tag = prompt.match(/<<<([0-9a-f]{12}) file src\/cart\.js/)[1];
  assert.notEqual(
    tag,
    sourcePrompt({ sent: [], criteria: [] }).match(/<<<([0-9a-f]{12})/)[1],
    'each prompt has its own tag',
  );
});

test('a finding on a line the base commit already had is pre-existing, and keeps its key when lines move', async t => {
  const root = await project(t, { 'src/cart.js': CART });
  const base = commit(root);
  await writeFile(join(root, 'src/cart.js'), '// Cart totals.\n' + CART.replace('0);', '0) + shipping;'));
  const changed = finding({ anchor: 'return items.reduce((sum, item) => sum + item.price, 0) + shipping;' });
  const { ask } = answering({
    answer: {
      findings: [changed, finding({ anchor: 'export function total(items) {', title: 'Old signature' })],
      reviewedFiles: ['src/cart.js'],
      summary: '',
    },
  });
  const review = answer =>
    reviewSource({ root, paths: ['src/cart.js'], criteria: [], base, reviewer: { agent: 'claude' } }, { ask: answer });
  const first = await review(ask);
  assert.deepEqual(
    first.findings.map(item => [item.line, item.preexisting ?? false]),
    [
      [3, false],
      [2, true],
    ],
  );
  await writeFile(join(root, 'src/cart.js'), '// Cart totals.\n\n' + CART.replace('0);', '0) + shipping;'));
  const moved = await review(
    answering({ answer: { findings: [changed], reviewedFiles: ['src/cart.js'], summary: '' } }).ask,
  );
  const again = await review(
    answering({ answer: { findings: [changed], reviewedFiles: ['src/cart.js'], summary: '' } }).ask,
  );
  assert.equal(moved.findings[0].line, 4);
  assert.equal(moved.findings[0].key, again.findings[0].key);
  assert.equal(
    (await review(answering({ reason: 'the reviewer stopped before it finished' }).ask)).coverage[0],
    'Source review did not run: the reviewer stopped before it finished.',
  );
});

test('the gate reviews changed files once, waits for measured problems, reuses an unchanged answer and keeps to --max-calls', async t => {
  const root = await project(t, { 'src/cart.js': CART });
  const base = commit(root);
  await writeFile(join(root, 'src/cart.js'), CART.replace('item.price', 'item.price * item.qty'));
  const anchor = 'return items.reduce((sum, item) => sum + item.price * item.qty, 0);';
  const { ask, calls } = answering({
    answer: { findings: [finding({ anchor })], reviewedFiles: ['src/cart.js'], summary: '' },
  });
  const baseline = { head: base, files: null, validators: [] };
  const first = await evaluate({ root, baseline, options: OPTIONS }, { ask });
  assert.deepEqual([calls.length, first.findings.map(item => item.kind), first.review.calls], [1, ['review'], 1]);
  assert.equal(decide(first, { rounds: 0 }, GATE).decision, 'continue');
  const same = await evaluate({ root, baseline, options: OPTIONS, review: first.review }, { ask });
  assert.deepEqual([calls.length, same.findings.length], [1, 1]);
  await writeFile(join(root, 'src/cart.js'), CART.replace('item.price', 'item.price * item.quantity'));
  const spent = await evaluate({ root, baseline, options: { ...OPTIONS, maxCalls: 1 }, review: first.review }, { ask });
  assert.equal(calls.length, 1);
  assert.ok(
    spent.coverage.includes('The reviewer call budget of 1 for this prompt is used up; source review did not run.'),
  );
  const failing = await evaluate(
    { root, baseline, options: OPTIONS },
    {
      ask,
      discoverProject: async () => ({
        root,
        files: ['src/cart.js'],
        checks: [{ id: 'test', command: ['npm', 'test'] }],
      }),
      execute: async () => ({ status: 'failed', exitCode: 1, output: 'boom' }),
    },
  );
  assert.equal(calls.length, 1);
  assert.match(failing.coverage.join('\n'), /Source review waits until the problems sent back this round are fixed\./);
});

test('a reviewer’s opinion of older code is reported, never sent back, and a person can accept a review finding', async t => {
  const root = await project(t, { 'src/cart.js': CART });
  const base = commit(root);
  await writeFile(join(root, 'src/cart.js'), CART + 'export const empty = [];\n');
  const { ask } = answering({ answer: { findings: [finding()], reviewedFiles: ['src/cart.js'], summary: '' } });
  const result = await evaluate(
    { root, baseline: { head: base, files: null, validators: [] }, options: OPTIONS },
    { ask },
  );
  assert.equal(result.findings[0].preexisting, true);
  const verdict = decide(result, { rounds: 0 }, GATE);
  assert.deepEqual([verdict.decision, verdict.status, verdict.why], ['allow', 'Needs review', 'preexisting']);
  const accepted = await evaluate(
    {
      root,
      baseline: { head: base, files: null, validators: [] },
      options: OPTIONS,
      accepted: new Set([result.findings[0].key]),
    },
    { ask },
  );
  assert.deepEqual([accepted.findings.length, accepted.acceptedCount], [0, 1]);
});

test('neither reviewer reads a changed or criteria file through a link', async t => {
  const root = await project(t, { 'src/cart.js': CART, 'docs/ok.md': 'Shown criteria.\n' });
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'chalko-review-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'id_ed25519'), 'PRIVATE KEY MATERIAL\n');
  await symlink(outside, join(root, 'linked'), 'junction');
  const { ask, calls } = answering({ answer: { findings: [], reviewedFiles: ['src/cart.js'], summary: '' } });
  await reviewSource(
    {
      root,
      paths: ['src/cart.js', 'linked/id_ed25519'],
      criteria: ['linked/id_ed25519', 'docs/ok.md'],
      base: null,
      reviewer: { agent: 'claude' },
    },
    { ask },
  );
  assert.match(calls[0].prompt, /Shown criteria\./);
  assert.doesNotMatch(calls[0].prompt, /PRIVATE KEY MATERIAL|linked/);
  const visual = await renderedViews(root);
  assert.equal(visual, null);
  await mkdir(join(root, '.chalko'), { recursive: true });
  await symlink(outside, join(root, '.chalko', 'ui'), 'junction');
  await writeFile(join(outside, 'ui-check.json'), JSON.stringify({ views: [] }));
  assert.equal(await renderedViews(root), null, 'the UI record is not read through a linked folder');
});

test('a changed file over the size limit is named as not reviewed, however large it is', async t => {
  const root = await project(t, {
    'src/cart.js': CART,
    'src/big.js': 'x'.repeat(50000),
    'src/huge.js': 'x'.repeat(200000),
  });
  const { ask, calls } = answering({ answer: { findings: [], reviewedFiles: ['src/cart.js'], summary: '' } });
  const result = await reviewSource(
    {
      root,
      paths: ['src/cart.js', 'src/big.js', 'src/huge.js'],
      criteria: [],
      base: null,
      reviewer: { agent: 'claude' },
    },
    { ask },
  );
  assert.deepEqual(result.coverage, ['Source review did not read src/big.js, src/huge.js: over its size limit.']);
  assert.doesNotMatch(calls[0].prompt, /xxxxxxxx/);
});

test('a criteria file left out of the prompt is named, and a malformed answer clears nothing', async t => {
  // Non-ASCII text near the limit: the limit counts what the reviewer reads.
  const root = await project(t, {
    'src/cart.js': CART,
    'CRITERIA.md': 'Totals include quantity.\n',
    'docs/STYLE.md': 'Ünïcödé çritéria. '.repeat(1800),
  });
  const read = { findings: [], reviewedFiles: ['src/cart.js'], summary: '' };
  const source = answer =>
    reviewSource(
      {
        root,
        paths: ['src/cart.js'],
        criteria: ['CRITERIA.md', 'docs/STYLE.md'],
        base: null,
        reviewer: { agent: 'claude' },
      },
      { ask: answering({ answer }).ask },
    );
  const sent = await source(read);
  assert.deepEqual(sent.findings, []);
  assert.deepEqual(sent.coverage, ['Source review did not get the criteria file docs/STYLE.md: over its size limit.']);

  for (const answer of [
    { ...read, findings: 'none found' },
    { ...read, findings: [finding(), 'and one more'] },
    { ...read, reviewedFiles: 'src/cart.js' },
    { findings: [], summary: '' },
  ]) {
    const result = await source(answer);
    assert.deepEqual(result.findings, [], JSON.stringify(answer));
    assert.ok(
      result.coverage.some(line => /^Source review gave an answer in another shape than asked for/.test(line)),
      JSON.stringify(result.coverage),
    );
  }

  const view = { id: 'home-1280x800', route: '/', viewport: [1280, 800], image: join(root, 'x.png'), hash: 'h' };
  const visual = answer =>
    reviewVisual(
      { root, views: [view], criteria: ['docs/STYLE.md'], reviewer: { agent: 'claude' } },
      { ask: answering({ answer }).ask },
    );
  assert.deepEqual((await visual({ findings: [], reviewedViews: [view.id], summary: '' })).coverage, [
    'Visual review did not get the criteria file docs/STYLE.md: over its size limit.',
  ]);
  const malformed = await visual({ findings: { view: view.id }, reviewedViews: [view.id], summary: '' });
  assert.ok(
    malformed.coverage.some(line => /^Visual review gave an answer in another shape than asked for/.test(line)),
  );
});

test('a review gets only the time left of the gate budget, and is skipped when too little is left', async t => {
  const root = await project(t, { 'src/cart.js': CART });
  const base = commit(root);
  await writeFile(join(root, 'src/cart.js'), CART.replace('item.price', 'item.price * item.qty'));
  const baseline = { head: base, files: null, validators: [] };
  const run = async checkMs => {
    let clock = 1_000_000;
    const { ask, calls } = answering({ answer: { findings: [], reviewedFiles: ['src/cart.js'], summary: '' } });
    const result = await evaluate(
      { root, baseline, options: { ...OPTIONS, maxMinutes: 1 } },
      {
        ask,
        now: () => clock,
        discoverProject: async () => ({
          root,
          files: ['src/cart.js'],
          checks: [{ id: 'test', command: ['npm', 'test'] }],
        }),
        // A slow check: the clock moves on while it runs.
        execute: async () => {
          clock += checkMs;
          return { status: 'passed', exitCode: 0, output: '' };
        },
      },
    );
    return { result, calls };
  };
  // With --max-minutes 1 the hook allows 180 s. The review must end within it, with time left to write the report.
  const quick = await run(10_000);
  assert.equal(quick.calls.length, 1);
  assert.ok(quick.calls[0].timeoutMs <= 110_000, String(quick.calls[0].timeoutMs));
  const slow = await run(100_000);
  assert.equal(slow.calls.length, 0);
  assert.match(slow.result.coverage.join('\n'), /too little of the time budget was left for source review/);
});
