// `chalko scan --pack dependencies`: what an npm lockfile itself records, checked offline. It reads package-lock.json and
// npm-shrinkwrap.json (lockfileVersion 1-3) and their sibling package.json. It contacts no registry, so a package that does not exist or
// a lookalike name is not detected here. Evidence names lockfile keys only, never URLs, which may carry registry credentials.

const LOCKFILE = /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/;
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024,
  MAX_PER_RULE = 50;
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const INSECURE = /^(?:http:|git:|git\+http:)/i,
  REGISTRY_TARBALL = /^https:\/\/[^\s]+\.tgz(?:$|[?#])/i;

/** Line lookup for a lockfile: newline offsets are indexed once, and only entries that become findings are located. */
function lineIndex(text) {
  let starts = null;
  return needle => {
    const at = needle ? text.indexOf(needle) : -1;
    if (at < 0) return 1;
    if (!starts) {
      starts = [0];
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    }
    let lo = 0,
      hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}
const isRecord = v => !!v && typeof v === 'object' && !Array.isArray(v);

/** Lockfile entries as [key, record]: v2/v3 `packages` keys, or v1 nested `dependencies` names joined with `>`. */
function lockEntries(lock) {
  if (isRecord(lock.packages))
    return Object.entries(lock.packages).filter(([key, value]) => key !== '' && isRecord(value));
  const out = [],
    walk = (deps, prefix) => {
      for (const [name, value] of Object.entries(deps)) {
        if (!isRecord(value)) continue;
        const key = prefix ? prefix + '>' + name : name;
        out.push([key, value]);
        if (isRecord(value.dependencies)) walk(value.dependencies, key);
      }
    };
  if (isRecord(lock.dependencies)) walk(lock.dependencies, '');
  return out;
}

/** Names whose declared spec differs between package.json and the lockfile root, in either direction. */
function outOfSync(pkg, root) {
  const names = new Set();
  for (const section of SECTIONS) {
    const declared = isRecord(pkg[section]) ? pkg[section] : {},
      locked = isRecord(root[section]) ? root[section] : {};
    for (const name of new Set([...Object.keys(declared), ...Object.keys(locked)]))
      if (declared[name] !== locked[name]) names.add(name);
  }
  return [...names].sort();
}

/** Pushes VYR-DEP-* findings for every npm lockfile among `paths`; unreadable or unparsable lockfiles become scan limits. */
export async function scanNpmLockfiles({ paths, read, push, limits }) {
  for (const path of [...new Set(paths)].filter(p => LOCKFILE.test(p)).sort()) {
    const file = await read(path, MAX_LOCKFILE_BYTES);
    if (!file.ok) {
      limits.push(
        'Dependency lockfile ' +
          path +
          ' was not checked (unreadable, linked, or over ' +
          MAX_LOCKFILE_BYTES / 1048576 +
          ' MiB).',
      );
      continue;
    }
    let lock;
    try {
      lock = JSON.parse(file.text.replace(/^\uFEFF/, ''));
    } catch {
      lock = null;
    }
    if (!isRecord(lock)) {
      limits.push('Dependency lockfile ' + path + ' could not be parsed as JSON; it was not checked.');
      continue;
    }
    const counts = { 'VYR-DEP-001': 0, 'VYR-DEP-002': 0 },
      lineOf = lineIndex(file.text);
    const report = (rule, needle, evidence) => {
      if (++counts[rule] <= MAX_PER_RULE) push(rule, path, lineOf(needle), evidence);
    };
    for (const [key, entry] of lockEntries(lock)) {
      if (entry.link === true || typeof entry.resolved !== 'string') continue;
      const at = JSON.stringify(isRecord(lock.packages) ? key : key.split('>').at(-1)) + ':';
      if (INSECURE.test(entry.resolved))
        report(
          'VYR-DEP-001',
          at,
          key + ' resolves over unencrypted ' + entry.resolved.split(':')[0].toLowerCase() + ' transport',
        );
      else if (
        REGISTRY_TARBALL.test(entry.resolved) &&
        (typeof entry.integrity !== 'string' || !entry.integrity.trim())
      )
        report('VYR-DEP-002', at, key + ' has a registry tarball without an integrity hash');
    }
    for (const rule of Object.keys(counts))
      if (counts[rule] > MAX_PER_RULE)
        limits.push(rule + ' in ' + path + ': ' + counts[rule] + ' entries, first ' + MAX_PER_RULE + ' reported.');
    // The lockfile root records package.json's declarations from lockfileVersion 2 on; version 1 has no root record to compare.
    if (!(lock.lockfileVersion >= 2) || !isRecord(lock.packages?.[''])) continue;
    const manifestPath = path.replace(/[^/]+$/, 'package.json'),
      manifest = await read(manifestPath, 1024 * 1024);
    if (!manifest.ok) {
      limits.push('Lockfile ' + path + ' has no readable package.json beside it; consistency was not checked.');
      continue;
    }
    let pkg;
    try {
      pkg = JSON.parse(manifest.text.replace(/^\uFEFF/, ''));
    } catch {
      pkg = null;
    }
    if (!isRecord(pkg)) {
      limits.push(manifestPath + ' could not be parsed as JSON; lockfile consistency was not checked.');
      continue;
    }
    const names = outOfSync(pkg, lock.packages['']);
    if (names.length)
      push(
        'VYR-DEP-003',
        path,
        lineOf('"packages":'),
        'differs from ' +
          manifestPath +
          ' for ' +
          names.length +
          ' dependenc' +
          (names.length === 1 ? 'y' : 'ies') +
          ': ' +
          names.slice(0, 5).join(', ') +
          (names.length > 5 ? ', …' : ''),
      );
  }
}
