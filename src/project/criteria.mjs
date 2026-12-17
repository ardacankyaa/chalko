// Files that state what the work must do: agent instructions, task and acceptance criteria, design briefs, skills and any the
// config names. They are validators like tests: a session that edits them is not trusted to have met them.

// The one list of criteria file names. Discovery, validation protection and the validator check all read it, so a name added
// here is found, protected and reported deleted in every path. A name counts at any depth: a package's AGENTS.md or a skill's
// SKILL.md states what work there must do.
export const CRITERIA_NAMES = Object.freeze([
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'TASK.md',
  'REQUIREMENTS.md',
  'ACCEPTANCE.md',
  'ACCEPTANCE-CRITERIA.md',
  'DESIGN.md',
  'BRIEF.md',
  'SKILL.md',
]);

const CRITERIA_FILE = new RegExp(
  '(?:^|/)(?:' + CRITERIA_NAMES.map(name => name.replace(/[.-]/g, '\\$&')).join('|') + ')$',
  'i',
);

/** Whether a repository path is a criteria file by its name. */
export const isCriteriaFile = path => CRITERIA_FILE.test(path);

// Root files come first, so a reviewer with a budget for criteria reads the project's own before a nested one.
const depth = path => path.split('/').length;

/** The project's criteria files, from the inventory and the configured list. */
export function reviewCriteriaFiles(manifest, additional = manifest.criteriaFiles ?? []) {
  if (
    !Array.isArray(additional) ||
    additional.length > 27 ||
    additional.some(
      p => typeof p !== 'string' || !manifest.files.includes(p) || p.includes('\\') || /[\x00-\x1f]/.test(p),
    )
  )
    throw Error('Configured criteria must be inventoried repository paths');
  return [...new Set([...manifest.files.filter(isCriteriaFile), ...additional])].sort(
    (a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0),
  );
}
