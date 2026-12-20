// The project model the gate works from: the repository inventory (repository.mjs) with the checks a person configured in
// chalko.config.json merged in, Chalko's own rendered UI check, and the criteria files that act as validators.
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseSecurityConfig } from '../checks/security/scan.mjs';
import { builtInUiCheck } from '../checks/ui/run.mjs';
import { readConfig } from './config.mjs';
import { MAX_CRITERIA_FILES, reviewCriteriaFiles } from './criteria.mjs';
import { deduplicateChecks, inspectRepository } from './repository.mjs';

export const MAX_CHECKS = 30;
export { MAX_CRITERIA_FILES };
// Every key the file may hold. An unknown key is refused rather than ignored, so a typo or a key from Chalko 1.x does not look
// like a setting that took effect.
export const CONFIG_KEYS = Object.freeze(['$schema', 'checks', 'criteriaFiles', 'ui', 'security', 'regressionTests']);
export const CHECK_KEYS = Object.freeze(['id', 'command', 'cwd']);
const CHECK_ID = /^[a-zA-Z0-9:_./-]{1,120}$/;

export function validCheckId(id) {
  return (
    typeof id === 'string' &&
    CHECK_ID.test(id) &&
    !id.includes('..') &&
    !id.includes('//') &&
    !id.startsWith('/') &&
    !id.endsWith('/') &&
    !id.startsWith('.')
  );
}

export function validateRelativeCheckCwd(cwd) {
  if (
    typeof cwd !== 'string' ||
    !cwd ||
    cwd.length > 240 ||
    /[\x00-\x1f\x7f]/.test(cwd) ||
    cwd.includes('\\') ||
    cwd.includes(':') ||
    cwd.startsWith('/') ||
    cwd.endsWith('/')
  )
    throw Error('Check working directory (cwd) must be a relative POSIX directory path inside the selected repository');
  if (cwd.split('/').some(segment => !segment || segment === '.' || segment === '..' || /[. ]$/.test(segment)))
    throw Error('Check working directory (cwd) contains invalid path segments');
  return cwd;
}

/** The absolute working directory of a configured check. Every segment must be a real directory, not a link, inside root. */
export async function resolveSafeCheckCwd(root, relCwd) {
  validateRelativeCheckCwd(relCwd);
  const realRoot = await realpath(root);
  let current = realRoot;
  for (const segment of relCwd.split('/')) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch {
      throw Error('Check working directory does not exist inside the selected repository: ' + relCwd);
    }
    if (info.isSymbolicLink())
      throw Error('Check working directory must not traverse a symbolic link or junction: ' + relCwd);
    if (!info.isDirectory()) throw Error('Check working directory must be a directory: ' + relCwd);
  }
  const target = join(realRoot, relCwd);
  const realTarget = await realpath(target);
  const rel = relative(realRoot, realTarget);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || realTarget !== target)
    throw Error('Check working directory resolves outside or differently from the selected repository path: ' + relCwd);
  return target;
}

/** The checks in chalko.config.json, validated and resolved. A configured check is always required. */
export async function configuredChecks(root, list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_CHECKS)
    throw Error('checks in chalko.config.json must be an array of at most ' + MAX_CHECKS + ' checks');
  const seen = new Set();
  const out = [];
  for (const check of list) {
    if (
      !check ||
      typeof check !== 'object' ||
      Array.isArray(check) ||
      !validCheckId(check.id) ||
      seen.has(check.id) ||
      !Array.isArray(check.command) ||
      !check.command.length ||
      !check.command.every(word => typeof word === 'string' && word.length < 4096 && !word.includes('\0'))
    )
      throw Error(
        'Checks need a unique id and argv; cwd must be a safe relative directory inside the selected repository',
      );
    const extra = Object.keys(check).find(key => !CHECK_KEYS.includes(key));
    if (extra !== undefined) throw Error('Unknown key ' + extra + ' in check ' + check.id + ' of chalko.config.json');
    seen.add(check.id);
    const packageDir = check.cwd ?? '';
    out.push({
      ...check,
      required: true,
      cwd: check.cwd === undefined ? root : await resolveSafeCheckCwd(root, check.cwd),
      packageDir,
      scope: packageDir || '(root)',
      source: 'config',
    });
  }
  return out;
}

function configuredCriteriaFiles(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_CRITERIA_FILES || list.some(path => typeof path !== 'string'))
    throw Error('criteriaFiles in chalko.config.json must be an array of at most ' + MAX_CRITERIA_FILES + ' paths');
  return list;
}

/** Inventories root and merges the configured checks: one with a discovered check's id replaces it. */
export async function discover(root) {
  const manifest = await inspectRepository(root, { deduplicate: false });
  const config = await readConfig(manifest.root);
  const unknown = Object.keys(config).find(key => !CONFIG_KEYS.includes(key));
  if (unknown !== undefined) throw Error('Unknown key ' + unknown + ' in chalko.config.json');
  const checks = [...manifest.checks];
  for (const check of await configuredChecks(manifest.root, config.checks)) {
    const index = checks.findIndex(existing => existing.id === check.id);
    if (index < 0) checks.push(check);
    else checks[index] = check;
  }
  const deduplicated = deduplicateChecks(checks, manifest.workspaces, manifest.checks);
  manifest.checks = deduplicated.checks;
  manifest.deduplicatedChecks = deduplicated.deduplicatedChecks;
  manifest.criteriaFiles = reviewCriteriaFiles(manifest, configuredCriteriaFiles(config.criteriaFiles));
  // The rendered UI check is added after deduplication: it is Chalko's own and never stands in for a project check.
  manifest.security = parseSecurityConfig(config.security);
  const ui = await builtInUiCheck(manifest, config.ui);
  if (ui) manifest.checks.push(ui);
  return manifest;
}
