// Files that decide what a package manager installs: manifests, lockfiles and package-manager configuration that can run code at
// install time or redirect where packages come from. An agent edit to one changes the project's supply chain, so it is a protected
// validator (protection.mjs) and needs a person, like an edit to a check. `.npmrc` is left out on purpose: it can hold registry tokens,
// so the inventory never reads it (repository.mjs excludeFile) and nothing here can hash it.

const NAMES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'bun.lock',
  'bun.lockb',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnpmfile.cjs',
  'Pipfile',
  'Pipfile.lock',
  'poetry.lock',
  'uv.lock',
  'pdm.lock',
  'pyproject.toml',
  'setup.cfg',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'go.work',
  'go.work.sum',
  'Gemfile',
  'Gemfile.lock',
  'composer.json',
  'composer.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'gradle.lockfile',
  'packages.lock.json',
  'Package.resolved',
]);
const PYTHON_REQUIREMENTS = /^(?:requirements|constraints)(?:[-_.][A-Za-z0-9_.-]*)?\.txt$/i;

/** True for a repository-relative path (forward slashes) whose file decides installed dependencies. */
export function isDependencyFile(path) {
  if (typeof path !== 'string' || !path) return false;
  const parts = path.split('/'),
    name = parts.at(-1);
  // `requirements/base.txt` at any depth (Django keeps `backend/requirements/`), except inside documentation folders.
  return (
    NAMES.has(name) ||
    PYTHON_REQUIREMENTS.test(name) ||
    (parts.at(-2) === 'requirements' && /\.txt$/i.test(name) && !parts.slice(0, -2).some(p => /^docs?$/i.test(p)))
  );
}

/** Content hashes protection compares: reviewable files plus dependency files kept out of review for their size. A manifest written
 * before `dependencyHashes` existed has only fileHashes. */
export function validationHashes(manifest) {
  const files = manifest?.fileHashes ?? {};
  return manifest?.dependencyHashes && typeof manifest.dependencyHashes === 'object'
    ? { ...manifest.dependencyHashes, ...files }
    : files;
}
