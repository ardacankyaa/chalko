// Validators are the files that decide whether work passes: tests, check scripts, criteria, lint and build configuration,
// dependency manifests. An edit to one by the agent being gated is reported, since it could make failing work pass.
import { isCriteriaFile } from './criteria.mjs';
import { checkEntries, checkTargetFiles, protectedValidationFiles } from './protection.mjs';
import { isDependencyFile } from './dependency-files.mjs';
import { TEST_FILE } from './test-files.mjs';

// Repair protection also covers application code imported beside a validator; naming it here would forbid the product fix.
// checkTargets (protection.mjs checkTargetFiles) adds the files npm scripts run: `npm run test` → checks/public.mjs.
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
      (commands.has(p) ||
        /(?:^|\/)(?:test|tests|__tests__|qa|spec)\/|\.(?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|(?:package(?:-lock)?\.json|chalko\.config\.json|tsconfig[^/]*\.json)$|(?:eslint|prettier|vitest|jest|playwright|pytest|ruff)[^/]*$/i.test(
          p,
        ) ||
        isCriteriaFile(p) ||
        isDependencyFile(p)),
  );
}

/** entries are the configured checks (protection.mjs checkEntries); runByCheck the files they name in their commands and npm
 * scripts (test-files.mjs). */
export async function validatorInventory(manifest) {
  const entries = await checkEntries(manifest),
    checkTargets = await checkTargetFiles(manifest, entries),
    protectedFiles = await protectedValidationFiles(manifest),
    protectedInputs = new Set(manifest.checks?.flatMap(check => check.protectedInputs ?? []) ?? []);
  return {
    entries,
    checkTargets,
    runByCheck: new Set(entries.flatMap(entry => entry.files)),
    protectedFiles,
    protectedInputs,
    paths: validatorPaths(protectedFiles, manifest, [], checkTargets),
  };
}

/** The hashes change accounting compares: line-ending-normalized hashes of the source files and of the data files too large to
 * review (dependency files among them), so a changed catalog counts as a change even though no reviewer reads it. */
export function installHashes(manifest) {
  return {
    ...(manifest.dataHashes ?? {}),
    ...(manifest.dependencyReviewHashes ?? manifest.dependencyHashes ?? {}),
    ...(manifest.fileReviewHashes ?? manifest.fileHashes),
  };
}

/**
 * The validators edited since the snapshot, or changed since the commit without one. Tests are left out, since an agent must add
 * and update them (test-expectations.mjs compares what they check), unless a check names one as an input it protects.
 * @param {(path: string) => boolean} [isTest] whether a path is a test; by default its name decides
 */
export function editedValidators(
  paths,
  hashes,
  snapshot,
  changed,
  protectedInputs = new Set(),
  isTest = path => TEST_FILE.test(path),
) {
  return [...new Set([...paths, ...(snapshot?.validators ?? [])])]
    .filter(path => {
      if ((!protectedInputs.has(path) && isTest(path)) || path === 'chalko.config.json') return false;
      // A snapshot or pin written before dependency files were protected says nothing about one it lacks: Git decides for that file.
      const known =
        snapshot?.dependencies === 1 || Object.hasOwn(snapshot?.files ?? {}, path) || !isDependencyFile(path);
      if (snapshot && known && (snapshot.validators || Object.hasOwn(snapshot.files, path)))
        return snapshot.files[path] !== hashes[path];
      return changed?.has(path);
    })
    .sort();
}
