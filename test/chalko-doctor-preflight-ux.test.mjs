import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, parseArguments } from '../scripts/chalko.mjs';
import { inspectHookHealth, formatHookHealthText } from '../scripts/chalko/doctor.mjs';
import { installHooksCommand, parseInstallArguments } from '../scripts/chalko/hooks.mjs';

function parseCliCommand(line) {
  const cmdPart = line.slice(line.indexOf(': ') + 2);
  const tokens = cmdPart.match(/(?:"[^"]*"|'[^']*'|\S)+/g).map(tok => tok.replace(/^["'](.*)["']$/, '$1'));
  const scriptIdx = tokens.findIndex(tok => tok.endsWith('chalko.mjs'));
  return scriptIdx >= 0 ? parseArguments(tokens.slice(scriptIdx + 1)) : parseArguments(tokens.slice(1));
}

test('doctor --hooks-only reports not installed when zero harnesses have hooks, healthy when installed, and issues found when broken', async t => {
  const clean = await mkdtemp(join(tmpdir(), 'chalko-doc-ux-'));
  t.after(() => rm(clean, { recursive: true, force: true }));
  await writeFile(join(clean, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(clean, 'app.js'), 'export const x = 1;\n');

  const missingHealth = await inspectHookHealth(join(clean, 'does-not-exist'));
  assert.equal(missingHealth.exists, false);
  assert.equal(missingHealth.ok, false);
  assert.equal(missingHealth.status, 'issues');
  assert.match(formatHookHealthText(missingHealth), /CHALKO doctor \| hooks \(issues found\)/);

  const cleanHealth = await inspectHookHealth(clean);
  assert.equal(cleanHealth.ok, true, 'missing hooks must keep ok:true for backward compatibility');
  assert.equal(cleanHealth.status, 'not_installed');
  const cleanText = formatHookHealthText(cleanHealth);
  assert.match(cleanText, /CHALKO doctor \| hooks \(not installed\)/);
  assert.doesNotMatch(cleanText, /\(healthy\)/);

  // Legacy/partial health objects without installedHarnesses still infer installed state from status or harnesses.
  assert.match(
    formatHookHealthText({ ok: true, root: clean, harnesses: { claude: { installed: true, hooks: {} } } }),
    /\(healthy\)/,
  );
  assert.match(formatHookHealthText({ ok: true, root: clean, status: 'healthy', harnesses: {} }), /\(healthy\)/);

  const cliLogs = [];
  t.mock.method(console, 'log', v => cliLogs.push(v));
  assert.equal(await main(['doctor', clean, '--hooks-only']), 0);
  assert.match(cliLogs[0], /CHALKO doctor \| hooks \(not installed\)/);

  // After installing hooks, status becomes 'healthy' and text says (healthy).
  await installHooksCommand(parseInstallArguments([clean, '--harness', 'claude', '--trust-checks']));
  const installedHealth = await inspectHookHealth(clean);
  assert.equal(installedHealth.ok, true);
  assert.equal(installedHealth.status, 'healthy');
  assert.match(formatHookHealthText(installedHealth), /CHALKO doctor \| hooks \(healthy\)/);

  // Broken hook JSON yields status 'issues' and (issues found).
  await writeFile(join(clean, '.claude', 'settings.local.json'), '{broken');
  const brokenHealth = await inspectHookHealth(clean);
  assert.equal(brokenHealth.ok, false);
  assert.equal(brokenHealth.status, 'issues');
  assert.match(formatHookHealthText(brokenHealth), /CHALKO doctor \| hooks \(issues found\)/);
});

test('preflight Next steps command includes --max-calls when mandatory calls exceed budget, omits when fitting, and uses --partial-audit above 200', async t => {
  // Multi-scope repo: >12 files in distinct groups -> >2 scopes; pass --max-calls 1 to trigger mismatch.
  const multi = await mkdtemp(join(tmpdir(), 'chalko-preflight-ux-'));
  t.after(() => rm(multi, { recursive: true, force: true }));
  await writeFile(join(multi, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(multi, 'chalko.config.json'), JSON.stringify({ ui: false }));
  for (const folder of ['src/a', 'src/b', 'src/c', 'lib/x']) {
    await mkdir(join(multi, folder), { recursive: true });
    for (let i = 0; i < 3; i++) {
      await writeFile(join(multi, folder, `f${i}.js`), `export const v${i} = ${i};\n`);
    }
  }

  const out = [];
  t.mock.method(console, 'log', v => out.push(v));
  assert.equal(await main(['preflight', multi, '--agent', 'claude', '--max-calls', '1']), 0);
  const printed = out.join('\n');
  assert.match(printed, /Budget-scope mismatch: minimum mandatory completion needs (\d+) call\(s\)/);
  const needed = Number(/minimum mandatory completion needs (\d+) call\(s\)/.exec(printed)[1]);
  const nextLine = printed.split('\n').find(l => l.startsWith('- With agent (claude): '));
  assert.ok(nextLine, 'Expected next step line for claude');
  assert.match(
    nextLine,
    new RegExp(`--max-calls ${needed}\\b`),
    'Suggested command must include the required --max-calls: ' + nextLine,
  );
  const checksOnlyLine = printed.split('\n').find(l => l.startsWith('- Checks only: '));
  assert.ok(checksOnlyLine);
  assert.doesNotMatch(checksOnlyLine, /--max-calls|--partial-audit/);
  const parsed = parseCliCommand(nextLine);
  assert.equal(parsed.command, 'audit');
  assert.equal(parsed.options.maxAgentCalls, needed);

  // --smoke-calls reserve must be included in suggested --max-calls.
  out.length = 0;
  assert.equal(await main(['preflight', multi, '--agent', 'claude', '--max-calls', '1', '--smoke-calls', '2']), 0);
  const smokeLine = out
    .join('\n')
    .split('\n')
    .find(l => l.startsWith('- With agent (claude): '));
  const smokeParsed = parseCliCommand(smokeLine);
  assert.equal(smokeParsed.options.maxAgentCalls, needed + 2);

  // Small repo that fits within default 24 calls should NOT get --max-calls appended.
  out.length = 0;
  const small = await mkdtemp(join(tmpdir(), 'chalko-preflight-fit-'));
  t.after(() => rm(small, { recursive: true, force: true }));
  await writeFile(join(small, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(small, 'chalko.config.json'), JSON.stringify({ ui: false }));
  await writeFile(join(small, 'app.js'), 'export const a = 1;\n');
  assert.equal(await main(['preflight', small, '--agent', 'claude']), 0);
  const fitLine = out
    .join('\n')
    .split('\n')
    .find(l => l.startsWith('- With agent (claude): '));
  assert.ok(fitLine);
  assert.doesNotMatch(fitLine, /--max-calls|--partial-audit/);

  // Repo needing >200 scopes must suggest a cleanly parseable --partial-audit command (note in label, not trailing after flags).
  out.length = 0;
  const huge = await mkdtemp(join(tmpdir(), 'chalko-preflight-huge-'));
  t.after(() => rm(huge, { recursive: true, force: true }));
  await writeFile(join(huge, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(huge, 'chalko.config.json'), JSON.stringify({ ui: false }));
  for (let d = 0; d < 201; d++) {
    const dirName = `pkg${String(d).padStart(3, '0')}`;
    await mkdir(join(huge, dirName), { recursive: true });
    for (let f = 0; f < 3; f++) {
      await writeFile(join(huge, dirName, `m${f}.js`), `export const x = ${d * 3 + f};\n`);
    }
  }
  assert.equal(await main(['preflight', huge, '--agent', 'claude']), 0);
  const hugeOut = out.join('\n');
  const hugeLine = hugeOut.split('\n').find(l => l.startsWith('- With agent (claude)'));
  assert.ok(hugeLine);
  assert.match(hugeLine, /--partial-audit$/);
  assert.doesNotMatch(hugeLine, /--max-calls/);
  assert.match(hugeLine, /above the 200-call cap/);
  const hugeParsed = parseCliCommand(hugeLine);
  assert.equal(hugeParsed.command, 'audit');
  assert.equal(hugeParsed.options.partialAudit, true);
  assert.equal(hugeParsed.root, huge);
});

// Preflight must accept --second-review; otherwise the --max-calls it suggests leaves out the twins that audit/fix would plan.
test('preflight --second-review counts the twins in the calls it suggests and keeps the flag in the suggested command', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-preflight-second-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false }));
  await mkdir(join(dir, 'server'), { recursive: true });
  await writeFile(
    join(dir, 'server', 'auth.mjs'),
    'export function auth(req) { return Boolean(req?.headers?.authorization); }\n',
  );
  const out = [];
  t.mock.method(console, 'log', v => out.push(v));
  const needed = async extra => {
    out.length = 0;
    assert.equal(await main(['preflight', dir, '--agent', 'claude', '--max-calls', '1', ...extra]), 0);
    const printed = out.join('\n');
    return {
      calls: Number(/minimum mandatory completion needs (\d+) call\(s\)/.exec(printed)[1]),
      line: printed.split('\n').find(l => l.startsWith('- With agent (claude): ')),
    };
  };
  const plain = await needed([]);
  const second = await needed(['--second-review']);
  assert.ok(second.calls > plain.calls, `twins add calls: ${plain.calls} -> ${second.calls}`);
  const parsed = parseCliCommand(second.line);
  assert.equal(parsed.command, 'audit');
  assert.equal(parsed.options.maxAgentCalls, second.calls, 'the suggested --max-calls covers the twins');
  assert.equal(parsed.options.secondReview, true, 'the suggested command keeps --second-review: ' + second.line);
  const explicit = await needed(['--second-review-agent', 'codex']);
  assert.equal(explicit.calls, second.calls);
  assert.equal(parseCliCommand(explicit.line).options.secondReviewAdapter, 'codex');
  out.length = 0;
  assert.equal(await main(['preflight', dir, '--agent', 'claude', '--second-review', '--json']), 0);
  const json = JSON.parse(out.join(String.fromCharCode(10)));
  assert.equal(json.review.secondReviewAdapter, 'codex');
  assert.ok(
    json.review.scopeJobs.some(j => j.id.endsWith('~second')),
    'the JSON plan lists the twins',
  );
  const same = await needed([
    '--second-review-agent',
    'claude',
    '--second-review-model',
    'opus-test',
    '--second-review-effort',
    'high',
  ]);
  const sameParsed = parseCliCommand(same.line);
  assert.deepEqual(
    [sameParsed.options.secondReviewAdapter, sameParsed.options.secondReviewModels],
    ['claude', { standard: { model: 'opus-test', effort: 'high' } }],
    'a same-provider second review with its own model is previewed and kept: ' + same.line,
  );
  await assert.rejects(
    main(['preflight', dir, '--agent', 'claude', '--entry', 'gate', '--second-review']),
    /plans no second review/,
  );
  await assert.rejects(
    main(['preflight', dir, '--agent', 'claude', '--second-review-agent', 'claude']),
    /same provider and default model/,
  );
});

test('preflight next steps keep the selected native client mode, review policy and model tiers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-preflight-profile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "0"' } }));
  await writeFile(join(dir, 'app.mjs'), 'export const version = 1;\n');
  const output = [];
  t.mock.method(console, 'log', line => output.push(line));
  const next = async (args, label) => {
    output.length = 0;
    assert.equal(await main(['preflight', dir, ...args]), 0);
    const line = output.find(value => value.startsWith(label));
    assert.ok(line, output.join('\n'));
    return parseCliCommand(line);
  };
  const codex = await next(
    [
      '--agent',
      'codex',
      '--client-mode',
      'codex-interactive',
      '--mode',
      'fix',
      '--review-strategy',
      'combined-small',
      '--review-context',
      'inline-small',
      '--max-calls',
      '40',
      '--smoke-calls',
      '2',
      '--model',
      'codex-fixture',
      '--effort',
      'medium',
      '--deep-model',
      'codex-deep-fixture',
      '--deep-effort',
      'high',
    ],
    '- With agent (codex): ',
  );
  assert.equal(codex.command, 'fix');
  assert.equal(codex.options.clientMode, 'codex-interactive');
  assert.equal(codex.flags.background, undefined);
  assert.equal(codex.options.reviewStrategy, 'combined-small');
  assert.equal(codex.options.reviewContext, 'inline-small');
  assert.equal(codex.options.maxAgentCalls, 40);
  assert.equal(codex.options.smokeCalls, 2);
  assert.deepEqual(codex.options.models, {
    standard: { model: 'codex-fixture', effort: 'medium' },
    deep: { model: 'codex-deep-fixture', effort: 'high' },
  });
  const headless = await next(['--agent', 'codex-exec'], '- With Codex exec + supervisor: ');
  assert.equal(headless.options.clientMode, 'codex-exec');
  assert.equal(headless.flags.background, true);
  const antigravity = await next(
    ['--agent', 'antigravity', '--model', 'gemini-3.8-flash-low'],
    '- With agent (antigravity): ',
  );
  assert.equal(antigravity.options.models.standard.model, 'gemini-3.8-flash-low');
  const spaced = await next(['--agent', 'claude', '--client-mode', 'mode with spaces'], '- With agent (claude): ');
  assert.equal(spaced.options.clientMode, 'mode with spaces');
  for (const args of [
    ['--agent', 'claude', '--model', 'team\u202emode'],
    ...(process.platform === 'win32' ? [['--agent', 'claude', '--model', 'team“mode”']] : []),
    ['--agent', 'claude', '--improve-ux'],
    ['--agent', 'claude', '--mode', 'fix', '--improve-ux'],
  ]) {
    output.length = 0;
    assert.equal(await main(['preflight', dir, ...args]), 0);
    assert.ok(!output.some(value => value.startsWith('- With agent')), output.join('\n'));
    assert.match(output.join('\n'), /safely quote this profile|visualReview configured/);
  }
});
