import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepositorySecurity } from '../scripts/chalko/security-scan.mjs';

async function mk(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-prompt-scan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const hits = (report, path) =>
  report.findings
    .filter(f => f.path === path && (f.ruleId === 'VYR-RUN-001' || f.ruleId === 'VYR-RUN-002'))
    .map(f => `${f.ruleId}:${f.line}`)
    .sort();

// Each line is a sink the runtime-hardening rules are designed to flag; the expected rule is the one that owns it.
const SINKS = [
  ['el.innerHTML = userInput;', 'VYR-RUN-002'],
  ['el.outerHTML = userInput;', 'VYR-RUN-002'],
  ['document.write(userInput);', 'VYR-RUN-002'],
  ['const props = { dangerouslySetInnerHTML: userInput };', 'VYR-RUN-002'],
  ['eval(code);', 'VYR-RUN-001'],
  ['const f = new Function(code);', 'VYR-RUN-001'],
  ["exec('ls ' + userInput);", 'VYR-RUN-001'],
  ['execSync(`ls ${userInput}`);', 'VYR-RUN-001'],
  ['spawn(cmd, { shell: true });', 'VYR-RUN-001'],
];

test('each runtime sink is still reported with its rule and line', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'code.js'), SINKS.map(([line]) => line).join('\n') + '\n');
  const report = await scanRepositorySecurity(dir);
  assert.deepEqual(hits(report, 'code.js'), SINKS.map(([, rule], i) => `${rule}:${i + 1}`).sort());
});

test('the real prompt and scanner sources scan clean without word splitting', async t => {
  const dir = await mk(t);
  await mkdir(join(dir, 'scripts/chalko'), { recursive: true });
  for (const name of ['prompts.mjs', 'security-scan.mjs']) {
    await copyFile(new URL('../scripts/chalko/' + name, import.meta.url), join(dir, 'scripts/chalko', name));
  }
  const report = await scanRepositorySecurity(dir);
  assert.deepEqual(
    report.findings.filter(f => f.path.startsWith('scripts/chalko/')),
    [],
  );
});

test('a sink at the exact prompt and scanner paths is still reported: no path is exempt', async t => {
  const dir = await mk(t);
  await mkdir(join(dir, 'scripts/chalko'), { recursive: true });
  const body = 'const note = 1;\nbox.innerHTML = untrusted;\neval(code);\n';
  await writeFile(join(dir, 'scripts/chalko/prompts.mjs'), body);
  await writeFile(join(dir, 'scripts/chalko/security-scan.mjs'), body);
  const report = await scanRepositorySecurity(dir);
  for (const path of ['scripts/chalko/prompts.mjs', 'scripts/chalko/security-scan.mjs']) {
    assert.deepEqual(hits(report, path), ['VYR-RUN-001:3', 'VYR-RUN-002:2'], path);
  }
});

test('the same words inside a string literal are not a finding anywhere', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'notes.js'), "const text = 'escape innerHTML, document.write and eval';\n");
  const report = await scanRepositorySecurity(dir);
  assert.deepEqual(hits(report, 'notes.js'), []);
});
