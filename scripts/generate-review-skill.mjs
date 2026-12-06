// Embeds skills/harness-review/SKILL.md into the marked block of src/exports.mjs.
// The browser panel and npm package need the text without Node fs, so it is generated, never hand-edited.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
export const BEGIN =
  '// BEGIN GENERATED SKILL (from skills/harness-review/SKILL.md by scripts/generate-review-skill.mjs; do not edit)';
export const END = '// END GENERATED SKILL';
// Anchored full-line markers; the embedded text is one JSON line starting with spaces, so it can never match.
const BEGIN_LINE = /^\/\/ BEGIN GENERATED SKILL[^\r\n]*$/gm,
  END_LINE = /^\/\/ END GENERATED SKILL$/gm;
export const normalizeSkill = text => text.replace(/\r\n?/g, '\n');
export function renderSkillBlock(skillText, eol = '\n') {
  return [
    BEGIN,
    '// prettier-ignore',
    'export const SKILL =',
    '  ' + JSON.stringify(normalizeSkill(skillText)) + ';',
    END,
  ].join(eol);
}
export function replaceSkillBlock(exportsText, skillText) {
  const begins = [...exportsText.matchAll(BEGIN_LINE)],
    ends = [...exportsText.matchAll(END_LINE)];
  if (begins.length !== 1 || ends.length !== 1 || ends[0].index < begins[0].index)
    throw Error(
      'src/exports.mjs must contain exactly one generated skill block (one BEGIN line followed by one END line)',
    );
  const eol = exportsText.includes('\r\n') ? '\r\n' : '\n';
  return (
    exportsText.slice(0, begins[0].index) +
    renderSkillBlock(skillText, eol) +
    exportsText.slice(ends[0].index + ends[0][0].length)
  );
}
export async function syncReviewSkill(root, { check = false } = {}) {
  const exportsPath = resolve(root, 'src/exports.mjs'),
    skill = await readFile(resolve(root, 'skills/harness-review/SKILL.md'), 'utf8'),
    current = await readFile(exportsPath, 'utf8'),
    next = replaceSkillBlock(current, skill);
  if (next === current) return 'unchanged';
  if (!check) await writeFile(exportsPath, next);
  return check ? 'stale' : 'updated';
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('Review skill in src/exports.mjs: ' + (await syncReviewSkill(process.cwd())));
}
