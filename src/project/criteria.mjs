// Files that state what the work must do: agent instructions, task and acceptance criteria, design briefs and any the config
// names. They are validators like tests: a session that edits them is not trusted to have met them.

/** The project's criteria files, from the inventory and the configured list. */
export function reviewCriteriaFiles(manifest, additional = manifest.criteriaFiles ?? []) {
  const designCriteria = (manifest.visualContextFiles ?? []).filter(
    p => /^(?:BRIEF|DESIGN)\.md$/i.test(p) && manifest.files.includes(p),
  );
  if (
    !Array.isArray(additional) ||
    additional.length > 27 + designCriteria.filter(p => additional.includes(p)).length ||
    additional.some(
      p => typeof p !== 'string' || !manifest.files.includes(p) || p.includes('\\') || /[\x00-\x1f]/.test(p),
    )
  )
    throw Error('Configured criteria must be inventoried repository paths');
  return [
    ...new Set([
      ...manifest.files.filter(p =>
        /^(?:AGENTS|CLAUDE|GEMINI|TASK|REQUIREMENTS|ACCEPTANCE(?:-CRITERIA)?)\.md$/i.test(p),
      ),
      ...designCriteria,
      ...additional,
    ]),
  ].sort();
}
