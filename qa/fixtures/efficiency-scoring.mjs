// A narrow, explicit rubric for the three seeded contracts. This is not a
// general semantic evaluator; retain findings for independent inspection.
const rubrics = {
  'src/cart.mjs': f => /quantity/.test(f.expected) && /only|ignor|without/.test(f.actual),
  'src/auth.mjs': f =>
    /ownerId|ownership|owner/.test(f.expected) && /truthy|regardless|differ|non.owner/.test(f.actual),
  'src/paths.mjs': f => /descendant|slash|separat/.test(f.expected) && /sibling|prefix/.test(f.actual),
};
export function scoreReview(review, status = 'completed') {
  const findings = Array.isArray(review?.findings) ? review.findings : [];
  const paths = Object.keys(rubrics);
  const structured = f =>
    Number.isInteger(f.line) &&
    f.line > 0 &&
    typeof f.expected === 'string' &&
    typeof f.actual === 'string' &&
    Array.isArray(f.reproduction) &&
    f.reproduction.some(x => typeof x === 'string' && x.trim()) &&
    Array.isArray(f.evidence) &&
    f.evidence.some(x => typeof x === 'string' && x.trim());
  const found = paths.filter(path => findings.some(f => f.path === path && structured(f) && rubrics[path](f)));
  const coverageComplete = paths.every(path => review?.reviewedFiles?.includes(path)) && !review?.unreviewed?.length;
  return {
    knownDefectsFound: found.length,
    expectedDefects: paths.length,
    findings: findings.length,
    coverageComplete,
    qualityPassed:
      status === 'completed' &&
      coverageComplete &&
      found.length === paths.length &&
      findings.every(f => paths.includes(f.path) && structured(f)),
  };
}
