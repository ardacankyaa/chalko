import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL } from '../src/exports.mjs';
import {
  BEGIN,
  END,
  normalizeSkill,
  renderSkillBlock,
  replaceSkillBlock,
  syncReviewSkill,
} from '../scripts/generate-review-skill.mjs';
const root = new URL('../', import.meta.url);
async function temp(t, skill, exportsText) {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-skill-source-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'skills/harness-review'), { recursive: true });
  await writeFile(join(dir, 'skills/harness-review/SKILL.md'), skill);
  await writeFile(join(dir, 'src/exports.mjs'), exportsText);
  return dir;
}
test('the embedded review skill matches the distributed skill file', async () => {
  assert.equal(normalizeSkill(await readFile(new URL('skills/harness-review/SKILL.md', root), 'utf8')), SKILL);
});
test('the generated block in src/exports.mjs is in sync with the skill source', async () => {
  const state = await syncReviewSkill(fileURLToPath(root), { check: true });
  assert.equal(state, 'unchanged', 'Run: node scripts/generate-review-skill.mjs');
});
test('the project keeps no second copy of the review skill', async () => {
  await assert.rejects(readFile(new URL('.agents/skills/harness-review/SKILL.md', root), 'utf8'), { code: 'ENOENT' });
});
test('skill text containing the marker strings stays idempotent and well formed', async t => {
  const skill = `---\nname: x\n---\n${BEGIN}\n${END}\n// BEGIN GENERATED SKILL\n`,
    dir = await temp(t, skill, `import a from 'a';\n${renderSkillBlock('old')}\nexport const B = 1;\n`);
  assert.equal(await syncReviewSkill(dir), 'updated');
  const first = await readFile(join(dir, 'src/exports.mjs'), 'utf8');
  assert.equal(await syncReviewSkill(dir), 'unchanged');
  assert.equal(await readFile(join(dir, 'src/exports.mjs'), 'utf8'), first);
  assert.ok(first.endsWith('export const B = 1;\n') && first.startsWith("import a from 'a';\n"));
  assert.equal(replaceSkillBlock(first, skill), first);
});
test('missing, duplicated or reversed markers are an error', () => {
  const block = renderSkillBlock('x');
  for (const text of ['export const SKILL = 1;\n', block + '\n' + block, END + '\n' + BEGIN])
    assert.throws(() => replaceSkillBlock(text, 'x'), /exactly one generated skill block/);
});
test('CRLF skill source and CRLF exports file keep a normalized value and their line endings', async t => {
  const skill = '---\r\nname: x\r\n---\r\nbody\r\n',
    dir = await temp(t, skill, `import a from 'a';\r\n${renderSkillBlock('old', '\r\n')}\r\nexport const B = 1;\r\n`);
  assert.equal(await syncReviewSkill(dir), 'updated');
  const text = await readFile(join(dir, 'src/exports.mjs'), 'utf8');
  assert.ok(!/[^\r]\n/.test(text), 'every line ending stays CRLF');
  assert.ok(text.includes(JSON.stringify('---\nname: x\n---\nbody\n')));
  assert.equal(await syncReviewSkill(dir), 'unchanged');
});
