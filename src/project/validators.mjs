// Validators are the files that decide whether work passes: tests, check scripts, criteria, lint and build configuration,
// dependency manifests. An edit to one by the agent being gated is reported, since it could make failing work pass.
import { checkTargetFiles, protectedValidationFiles } from './protection.mjs';
import { isDependencyFile } from './dependency-files.mjs';
import { isSnapshotPath, TEST_FILE } from './regression.mjs';

// Repair protection also covers application code imported beside a validator; naming it here would forbid the product fix.
// checkTargets (protection.mjs checkTargetFiles) adds the files npm scripts run: `npm run test` → checks/public.mjs.
export const JOURNEY_FILE = /^checks\/added\/[^/]+\.journey\.json$/;

export function validatorPaths(paths, manifest, items = [], checkTargets = []) {
  const commands = new Set([
      ...(manifest?.checks ?? [])
        .flatMap(c => c.command ?? [])
        .map(a => String(a).replaceAll('\\', '/').replace(/^\.\//, '')),
      ...checkTargets,
      ...(manifest?.criteriaFiles ?? []),
    ]),
    targets = new Set(items.filter(i => i.type !== 'check' && i.type !== 'protected').map(i => i.path));
  return paths.filter(
    p =>
      !targets.has(p) &&
      (JOURNEY_FILE.test(p) ||
        commands.has(p) ||
        /(?:^|\/)(?:test|tests|__tests__|qa|spec)\/|\.(?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|TASK|SKILL|ACCEPTANCE(?:-CRITERIA)?)\.md$|(?:package(?:-lock)?\.json|chalko\.config\.json|tsconfig[^/]*\.json)$|(?:eslint|prettier|vitest|jest|playwright|pytest|ruff)[^/]*$/i.test(
          p,
        ) ||
        isDependencyFile(p)),
  );
}

export async function validatorInventory(manifest) {
  const checkTargets = await checkTargetFiles(manifest),
    protectedFiles = await protectedValidationFiles(manifest),
    protectedInputs = new Set(manifest.checks?.flatMap(check => check.protectedInputs ?? []) ?? []);
  return {
    checkTargets,
    protectedFiles,
    protectedInputs,
    paths: validatorPaths(protectedFiles, manifest, [], checkTargets),
  };
}

/** The hashes an install pin records: line-ending-normalized review hashes, plus raw hashes of dependency files too large to review. */
export function installHashes(manifest) {
  return {
    ...(manifest.dependencyReviewHashes ?? manifest.dependencyHashes ?? {}),
    ...(manifest.fileReviewHashes ?? manifest.fileHashes),
  };
}

/** True when a complete pre-prompt snapshot matches the current inventory exactly: same files, same content hashes. */
export function snapshotUnchanged(snapshot, hashes) {
  if (!snapshot?.files || typeof snapshot.files !== 'object' || !hashes || typeof hashes !== 'object') return false;
  const now = Object.keys(hashes).filter(isSnapshotPath),
    before = Object.keys(snapshot.files);
  return now.length === before.length && now.every(path => snapshot.files[path] === hashes[path]);
}

export function editedValidators(paths, hashes, snapshot, changed, baseJourneys = null, protectedInputs = new Set()) {
  // Journeys that existed before are listed too, so a deleted or renamed one (no longer in paths) is still examined.
  const priorJourneys = snapshot?.files
    ? Object.keys(snapshot.files).filter(p => JOURNEY_FILE.test(p))
    : [...(baseJourneys ?? [])];
  return [...new Set([...paths, ...(snapshot?.validators ?? []), ...priorJourneys])]
    .filter(path => {
      if ((!protectedInputs.has(path) && TEST_FILE.test(path)) || path === 'chalko.config.json') return false;
      // A journey that existed before the prompt is protected; one this session added stays editable. Without a pre-prompt snapshot,
      // Git decides: a journey present at the session's base commit that the session changed or removed.
      if (JOURNEY_FILE.test(path))
        return snapshot?.files
          ? Object.hasOwn(snapshot.files, path) && snapshot.files[path] !== hashes[path]
          : Boolean(baseJourneys?.has(path) && (changed?.has(path) || !Object.hasOwn(hashes, path)));
      // A snapshot or pin written before dependency files were protected says nothing about one it lacks: Git decides for that file.
      const known =
        snapshot?.dependencies === 1 || Object.hasOwn(snapshot?.files ?? {}, path) || !isDependencyFile(path);
      if (snapshot && known && (snapshot.validators || Object.hasOwn(snapshot.files, path)))
        return snapshot.files[path] !== hashes[path];
      return changed?.has(path);
    })
    .sort();
}
