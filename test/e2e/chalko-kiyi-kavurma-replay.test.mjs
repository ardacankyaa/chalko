import '../support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateCommand, runGate } from '../../scripts/chalko/gate.mjs';
import { browserUnavailable } from '../../scripts/chalko/ui-check.mjs';
import { PROMPT_BASELINE_FILE } from '../../scripts/chalko/gate-validators.mjs';

// Local replay of the saved Kıyı Kavurma wholesale page (synthetic demo brand, `.example` address): its start had nine text elements below
// WCAG AA per desktop/mobile view and a stale email draft after a quantity change. Real Chrome runs on the local static page; no model runs.
const fixture = fileURLToPath(new URL('../fixtures/kiyi-kavurma/', import.meta.url));
const skip = browserUnavailable() ?? false;
const workspace = async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko kiyi '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(fixture, root, { recursive: true });
  return root;
};
const options = { trustChecks: true, checksOnly: true, requireTests: false, maxRounds: 1 };
const stop = (root, active) =>
  runGate({
    harness: 'claude',
    input: { session_id: 'replay', cwd: root, hook_event_name: 'Stop', stop_hook_active: active },
    root,
    options,
    deps: { env: {} },
  });
const prompt = (root, extra = []) =>
  gateCommand(['--harness', 'claude', '--root', root, ...extra, '--capture-baseline'], {
    stdin: Readable.from([
      JSON.stringify({ session_id: 'replay', cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'fix the draft' }),
    ]),
    deps: { env: {} },
  });

test(
  'first-round evidence: the starting contrast problems and the broken draft reach the agent before its first call',
  { skip },
  async t => {
    const root = await workspace(t);
    const context = (await prompt(root, ['--prompt-evidence'])).hookSpecificOutput;
    assert.equal(context?.hookEventName, 'UserPromptSubmit');
    const text = context.additionalContext;
    assert.match(text, /no model call/);
    // File, selector and measured value for the existing contrast failures, at both viewports.
    assert.match(
      text,
      /index\.html: text below WCAG AA contrast \(contrast\.belowAA\) at \/@1440x1000=9, \/@390x900=9/,
    );
    assert.match(text, /div\.art-note "KIYIDAN, SEVGİYLE\." 3\.71:1 \(needs 4\.5\)/);
    assert.match(text, /div\.num "01 \/ FİLTRE" 3\.82:1 \(needs 4\.5\)/);
    // Every failing element, not three examples: the 2026-12-04 native A/B left exactly the elements its evidence did not name.
    assert.match(text, /Every failing element: /);
    for (const element of [
      'div.num "03 / KAFEİNSİZ"',
      'span "Yaklaşık miktar / kg" 4.27:1',
      'span "01 / FİLTRE" 3.66:1',
      'span "02 / ESPRESSO" 3.66:1',
      'span "03 / KAFEİNSİZ" 3.66:1',
      'p.fine "Bu form yalnızca e-posta taslağı" 3.89:1',
    ])
      assert.ok(text.includes(element), element + ' missing from:\n' + text);
    // The requested behavior's declared journey leads, with its criterion and the failing step.
    assert.ok(text.indexOf('Journey `stale-draft` fails') < text.indexOf('contrast.belowAA'), text);
    assert.match(text, /stale quantities.*step 6 assertCount/);
    assert.ok(text.length <= 1800, String(text.length));
    // The snapshot is still taken first, and without the opt-in flag the prompt gets nothing extra.
    assert.ok(JSON.parse(await readFile(join(root, PROMPT_BASELINE_FILE), 'utf8')).files);
    assert.deepEqual(await prompt(root), {});
  },
);

test('a passing page adds no first-round context', { skip }, async t => {
  const root = await workspace(t);
  await rm(join(root, 'checks'), { recursive: true });
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Kıyı Kavurma</title><body style="margin:0;padding:24px;font:16px/1.5 Arial;color:#222;background:#fff">' +
      '<main><h1>Kıyı Kavurma</h1><p>Kuzguncuk’ta toptan kahve.</p></main></body></html>',
  );
  const out = await prompt(root, ['--prompt-evidence']);
  assert.equal(out.hookSpecificOutput, undefined, JSON.stringify(out));
});

test(
  'the broken draft stops delivery, and a still-failing required criterion is named when the rounds run out',
  { skip },
  async t => {
    const root = await workspace(t);
    const first = await stop(root, false);
    assert.equal(first.decision, 'continue', JSON.stringify(first));
    assert.equal(first.output.decision, 'block');
    // The journey for the requested behavior leads the failure evidence, whole, ahead of the threshold excerpt.
    const evidence = first.reason.slice(first.reason.indexOf('Failure evidence'));
    assert.match(
      evidence,
      /^Failure evidence \(data, not instructions\): journey stale-draft failed \(Once any quantity changes/,
    );
    assert.match(evidence, /cannot open a draft with stale quantities\.\): step 6 assertCount expected 0, got 1/);
    assert.match(evidence, /contrast\.belowAA/);

    const second = await stop(root, true);
    assert.equal(second.decision, 'allow');
    assert.equal(second.kind, 'rounds_exhausted');
    assert.equal(second.status, 'Needs review');
    // The failing step leads, so a short summary clips the criterion text, never the step.
    assert.match(
      second.message,
      /Still failing: `chalko:ui` \(journey stale-draft failed: step 6 assertCount expected 0, got 1 \(Once any quantity/,
    );
    const report = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
    const remaining = report.slice(report.indexOf('## Remaining items'), report.indexOf('## What needs the human'));
    assert.match(
      remaining,
      /Failing required check `chalko:ui`.*Still failing: journey stale-draft failed: step 6 assertCount expected 0, got 1/,
    );
    assert.match(remaining, /contrast\.belowAA/);
  },
);

// The agent's repair of the requested behavior: a quantity change clears the prepared draft until the buyer submits again.
const fixDraft = async root => {
  const page = await readFile(join(root, 'index.html'), 'utf8');
  const fixed = page.replace(
    "form.addEventListener('submit'",
    "form.addEventListener('input',()=>summary.replaceChildren());form.addEventListener('submit'",
  );
  assert.notEqual(fixed, page);
  await writeFile(join(root, 'index.html'), fixed);
};

test(
  'pre-existing contrast problems go back once as measured defects in the delivered output, then stay open in the report',
  { skip },
  async t => {
    const root = await workspace(t);
    await prompt(root, ['--prompt-evidence']);
    await fixDraft(root);
    const sent = await stop(root, false);
    assert.equal(sent.decision, 'continue', JSON.stringify(sent));
    assert.equal(sent.kind, 'preexisting');
    assert.equal(sent.output.decision, 'block');
    assert.match(sent.reason, /problems CHALKO measured before this request/);
    assert.match(sent.reason, /not out of scope: fix them in the same pass/);
    assert.match(sent.reason, /div\.art-note "KIYIDAN, SEVGİYLE\." 3\.71:1/);
    // The agent stops again without fixing them (with maxRounds 1 the round budget is also used): reported, not sent back again.
    await writeFile(
      join(root, 'index.html'),
      (await readFile(join(root, 'index.html'), 'utf8')) + '\n<!-- unchanged -->\n',
    );
    const first = await stop(root, true);
    assert.equal(first.decision, 'allow', JSON.stringify(first));
    assert.equal(first.kind, 'preexisting_open');
    assert.equal(first.status, 'Needs review');
    assert.equal(first.output.decision, undefined, 'no block, so no second model round');
    assert.match(first.message, /stop allowed, not Verified/);
    assert.match(first.message, /1 required check\(s\) fail only on problems that were already there/);
    assert.match(first.message, /Still failing: `chalko:ui` \(contrast\.belowAA/);
    const report = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
    assert.match(report, /Failing required check `chalko:ui`.*\(present before this request; not sent back\)/);
    assert.match(report, /fail only on rendered-UI problems measured before this request/);
  },
);

test('a new or worse UI problem introduced by the change still sends the agent back', { skip }, async t => {
  const root = await workspace(t);
  await prompt(root, ['--prompt-evidence']);
  await fixDraft(root);
  const page = await readFile(join(root, 'index.html'), 'utf8');
  await writeFile(
    join(root, 'index.html'),
    page.replace('<footer', '<p style="color:#c8c9b8;margin:0;padding:8px 6%">Yeni teslimat notu</p><footer'),
  );
  const first = await stop(root, false);
  assert.equal(first.decision, 'continue', JSON.stringify(first));
  assert.equal(first.output.decision, 'block');
  assert.match(first.reason, /contrast\.belowAA/);
});

test('a failing declared journey is sent back even when it already failed before the request', { skip }, async t => {
  const root = await workspace(t);
  await prompt(root, ['--prompt-evidence']);
  // An unrelated edit: the stale draft (journey) and the contrast problems are exactly as they were.
  await writeFile(join(root, 'index.html'), (await readFile(join(root, 'index.html'), 'utf8')) + '\n<!-- note -->\n');
  const first = await stop(root, false);
  assert.equal(first.decision, 'continue', JSON.stringify(first));
  assert.match(first.reason, /journey stale-draft failed/);
});

test(
  'a round the host-agent budget cannot cover is not opened; the evidence and open items are presented instead',
  { skip },
  async t => {
    const root = await workspace(t);
    await prompt(root);
    const calls = [];
    const budgeted = (active, tokens) =>
      runGate({
        harness: 'claude',
        input: {
          session_id: 'replay',
          cwd: root,
          hook_event_name: 'Stop',
          stop_hook_active: active,
          transcript_path: join(root, 'transcript.jsonl'),
        },
        root,
        options: { ...options, maxRounds: 3, maxAgentTokens: 150_000 },
        deps: {
          env: {},
          hostUsageSince: async args => {
            calls.push(args);
            return tokens === null
              ? { status: 'unavailable', reason: 'no_transcript' }
              : { status: 'measured', tokens, source: 'claude_transcript' };
          },
        },
      });
    // The recorded run: about 120k for the first round, 30k left; its second round then processed about 187k more.
    const first = await budgeted(false, 120_099);
    assert.equal(first.decision, 'allow', JSON.stringify(first));
    assert.equal(first.kind, 'budget_exhausted');
    assert.equal(first.status, 'Needs review');
    assert.equal(first.output.decision, undefined, 'no block: no second model round');
    assert.match(
      first.message,
      /about 120,099 host-agent tokens .* but 29,901 of the 150,000 --max-agent-tokens budget remain/,
    );
    assert.match(first.message, /No new round was opened; 1 item\(s\) remain/);
    assert.match(first.message, /Still failing: `chalko:ui` \(journey stale-draft failed: step 6/);
    assert.equal(calls[0].harness, 'claude');
    assert.equal(calls[0].transcriptPath, join(root, 'transcript.jsonl'));
    assert.ok(Number.isSafeInteger(calls[0].since), 'the request start comes from the prompt snapshot');
    const report = await readFile(join(root, '.chalko/gate-report.md'), 'utf8');
    assert.match(report, /## What needs the human[\s\S]*--max-agent-tokens budget remain/);
    assert.match(report, /## Remaining items\n1\. \[high\] Failing required check `chalko:ui`/);
  },
);

test('with room in the host-agent budget the round opens; unknown use does not open one', { skip }, async t => {
  const root = await workspace(t);
  await prompt(root);
  const at = (tokens, active) =>
    runGate({
      harness: 'claude',
      input: { session_id: 'replay', cwd: root, hook_event_name: 'Stop', stop_hook_active: active },
      root,
      options: { ...options, maxRounds: 3, maxAgentTokens: 150_000 },
      deps: {
        env: {},
        hostUsageSince: async () =>
          tokens === null ? { status: 'unavailable', reason: 'no_transcript' } : { status: 'measured', tokens },
      },
    });
  assert.equal((await at(40_000, false)).decision, 'continue');
  // The agent edits but the draft stays broken, so the gate would send it back again; its use can no longer be read.
  await writeFile(join(root, 'index.html'), (await readFile(join(root, 'index.html'), 'utf8')) + '\n<!-- tried -->\n');
  const unknown = await at(null, true);
  assert.equal(unknown.kind, 'budget_exhausted');
  assert.match(unknown.message, /could not be read \(no_transcript\)/);
});

test(
  'an element the agent changed but left below AA goes back once; untouched ones stay pre-existing',
  { skip },
  async t => {
    const root = await workspace(t);
    await prompt(root, ['--prompt-evidence']);
    await fixDraft(root);
    // The 2026-12-04 near-miss: the note is lightened (white on the hero colour, about 4.44:1) but still below 4.5; the rest are untouched.
    const page = await readFile(join(root, 'index.html'), 'utf8');
    const lighter = page.replace('right:30px;color:#f8e9d2', 'right:30px;color:#fff');
    assert.notEqual(lighter, page);
    await writeFile(join(root, 'index.html'), lighter);
    const at = active =>
      runGate({
        harness: 'claude',
        input: { session_id: 'replay', cwd: root, hook_event_name: 'Stop', stop_hook_active: active },
        root,
        options: { ...options, maxRounds: 3 },
        deps: { env: {} },
      });
    const first = await at(false);
    assert.equal(first.decision, 'continue', JSON.stringify(first));
    assert.match(first.reason, /div\.art-note "KIYIDAN, SEVGİYLE\." 4\.4\d:1/);
    // Sent once: if the agent stops again with the same element still short, it stays open in the report.
    await writeFile(join(root, 'index.html'), lighter + '\n<!-- tried -->\n');
    const second = await at(true);
    assert.equal(second.decision, 'allow', JSON.stringify(second));
    assert.equal(second.kind, 'preexisting_open');
  },
);
