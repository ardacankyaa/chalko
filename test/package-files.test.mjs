import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';
import { PUBLIC_PANEL_DOCS } from '../scripts/distribution-files.mjs';
// Packaging boundary: everything the installed CLI (bin) and MCP server load at runtime must be inside package.json "files";
// local evidence, agent state, tests and QA tooling must never be. Static source walk only; nothing is packed or published.
const repo = fileURLToPath(new URL('..', import.meta.url)),
  pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const ENTRIES = [...Object.values(pkg.bin), 'scripts/mcp-server.mjs'];
const FORBIDDEN = [
  'artifacts/',
  '.chalko/',
  '.claude/',
  '.codex/',
  '.agents/',
  'test/',
  'qa/',
  'node_modules/',
  'dist/',
  'dist-release/',
  'docs/history/',
  'docs-history-20261129/',
];
// Repository-only paths the runtime names but never loads in a product run: the benchmark product-check MCP server is only
// registered when registeredProductChecks is true, which only qa/bench sets (harness.mjs always passes false).
const DEV_ONLY = new Set(['qa/bench/product-check-server.mjs']);
const rel = p => relative(repo, p).replaceAll('\\', '/');
// npm always packs package metadata, the root README and the license.
const covered = path =>
  ['package.json', 'README.md', 'LICENSE'].includes(path) ||
  pkg.files.some(f => (f.endsWith('/') ? path.startsWith(f) || path + '/' === f : path === f));
function references(file) {
  const source = readFileSync(file, 'utf8'),
    found = [];
  for (const re of [
    /\b(?:import|export)\s[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /(?:^|;)\s*import\s*['"]([^'"]+)['"]/gm,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ])
    for (const m of source.matchAll(re)) found.push({ specifier: m[1], kind: 'import' });
  for (const m of source.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g))
    found.push({ specifier: m[1], kind: 'url' });
  return found;
}
// References the static walk cannot follow: import()/require() of a non-literal, or new URL(<non-literal>, import.meta.url).
function dynamicReferences(source) {
  const found = [];
  for (const m of source.matchAll(/\b(import|require)\(\s*([^\s)])/g))
    if (!['"', "'"].includes(m[2])) found.push(m[1] + '(non-literal)');
  for (const m of source.matchAll(/new URL\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g))
    if (
      m[1].includes('import.meta.url') &&
      m[1].trim() !== 'import.meta.url' &&
      !/^\s*(['"])[^'"]+\1\s*,\s*import\.meta\.url\s*$/.test(m[1])
    )
      found.push('new URL(non-literal, import.meta.url)');
  return found;
}
// Known non-literal loads, each with its reason. The loader resolves the optional playwright package (or CHALKO_PLAYWRIGHT_PATH),
// never a repository file, so it cannot escape the whitelist.
const DYNAMIC_ALLOWED = { 'scripts/chalko/playwright-loader.mjs': ['require(non-literal)'] };
function walk() {
  const seen = new Set(),
    files = new Set(),
    bare = new Set(),
    devOnly = new Set(),
    queue = ENTRIES.map(e => join(repo, e));
  while (queue.length) {
    const file = queue.shift(),
      key = rel(file);
    if (seen.has(key)) continue;
    seen.add(key);
    files.add(key);
    for (const { specifier, kind } of references(file)) {
      if (specifier.startsWith('node:') || builtinModules.includes(specifier)) continue;
      if (!specifier.startsWith('.')) {
        bare.add(specifier);
        continue;
      }
      const target = resolve(dirname(file), specifier),
        path = rel(target);
      if (DEV_ONLY.has(path)) {
        devOnly.add(path);
        continue;
      }
      assert.ok(!path.startsWith('..'), key + ' references ' + specifier + ' outside the repository');
      const info = statSync(target, { throwIfNoEntry: false });
      assert.ok(info, key + ' references missing ' + specifier);
      if (info.isDirectory()) {
        files.add(path.replace(/\/?$/, '/'));
        continue;
      }
      if (kind === 'import' || /\.mjs$/.test(path)) queue.push(target);
      else files.add(path);
    }
  }
  return { files, bare, devOnly };
}

test('package.json whitelists the published files for public release', () => {
  assert.notEqual(pkg.private, true, 'public release must not mark package.json private');
  assert.ok(
    Array.isArray(pkg.files) && pkg.files.length,
    '"files" whitelist is required so npm pack cannot pick up local evidence',
  );
  for (const entry of pkg.files) {
    assert.ok(!entry.startsWith('!') && !/[*?]/.test(entry), 'explicit whitelist entries only: ' + entry);
    for (const bad of FORBIDDEN)
      assert.ok(
        !(entry + '/').startsWith(bad) && !bad.startsWith(entry.replace(/\/?$/, '/')),
        entry + ' would publish ' + bad,
      );
    assert.ok(statSync(join(repo, entry), { throwIfNoEntry: false }), 'whitelisted path exists: ' + entry);
  }
  for (const entry of ENTRIES) assert.ok(covered(entry), 'entry point is packaged: ' + entry);
});
test('the package includes the same public guides as the panel and README links stay usable', () => {
  assert.deepEqual(
    pkg.files.filter(path => path === 'docs' || path.startsWith('docs/')).sort(),
    PUBLIC_PANEL_DOCS.map(name => 'docs/' + name).sort(),
  );
  const docs = ['README.md', ...PUBLIC_PANEL_DOCS.filter(name => name.endsWith('.md')).map(name => 'docs/' + name)];
  for (const doc of docs) {
    const markdown = readFileSync(join(repo, doc), 'utf8');
    for (const [, target] of markdown.matchAll(/\]\(([^\s)]+)\)/g)) {
      if (target.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(target)) continue;
      const path = rel(resolve(repo, dirname(doc), target.split('#')[0]));
      assert.ok(covered(path), doc + ' links to an unpackaged path: ' + path);
      assert.ok(statSync(join(repo, path), { throwIfNoEntry: false }), doc + ' links to a missing path: ' + path);
    }
  }
});
test('every runtime import and import.meta.url asset of the CLI and MCP entry points is inside the whitelist', () => {
  const { files, bare, devOnly } = walk();
  for (const path of [
    'scripts/chalko/gate.mjs',
    'scripts/chalko/ui-check.mjs',
    'scripts/chalko/playwright-loader.mjs',
    'src/engine.mjs',
    'skills/harness-review/SKILL.md',
    'adapters/antigravity/bridge.py',
    'scripts/chalko/windows-job.cs',
    'scripts/chalko/supervisor-entry.mjs',
  ])
    assert.ok(files.has(path), 'walk reaches ' + path);
  const outside = [...files].filter(path => !covered(path));
  assert.deepEqual(outside, [], 'runtime files missing from "files"');
  for (const path of files)
    assert.ok(!FORBIDDEN.some(bad => path.startsWith(bad)), 'runtime loads a forbidden path: ' + path);
  assert.deepEqual([...devOnly], ['qa/bench/product-check-server.mjs']);
  const declared = { ...pkg.dependencies, ...pkg.optionalDependencies };
  for (const name of bare) assert.ok(declared[name], 'bare import ' + name + ' is a declared dependency');
  // bridge.py (spawned by antigravity-sdk.mjs) imports its sibling modules; each one must ship with it.
  for (const [, name] of readFileSync(join(repo, 'adapters/antigravity/bridge.py'), 'utf8').matchAll(
    /^(?:from|import) (\w+)/gm,
  ))
    if (statSync(join(repo, 'adapters/antigravity', name + '.py'), { throwIfNoEntry: false }))
      assert.ok(covered('adapters/antigravity/' + name + '.py'), 'bridge.py sibling module is packaged: ' + name);
  assert.ok(covered('adapters/antigravity/file_scope.py'));
});
test('no runtime file reaches another file through a non-literal import, require or import.meta.url reference', () => {
  assert.deepEqual(
    dynamicReferences(
      'await import(name);import(`./${x}.mjs`);require(spec);new URL(file,import.meta.url);new URL(`./${x}`,import.meta.url);',
    ),
    [
      'import(non-literal)',
      'import(non-literal)',
      'require(non-literal)',
      'new URL(non-literal, import.meta.url)',
      'new URL(non-literal, import.meta.url)',
    ],
    'detector self-check',
  );
  assert.deepEqual(
    dynamicReferences(
      "import('./a.mjs');require('playwright');new URL('../b.py',import.meta.url);new URL(import.meta.url);new URL(raw);",
    ),
    [],
  );
  const { files } = walk(),
    found = {};
  for (const path of files)
    if (path.endsWith('.mjs')) {
      const hits = dynamicReferences(readFileSync(join(repo, path), 'utf8'));
      if (hits.length) found[path] = [...new Set(hits)];
    }
  assert.deepEqual(
    found,
    DYNAMIC_ALLOWED,
    'a dynamic runtime reference must be made literal or allow-listed with its reason',
  );
});
test('the packaged runtime never registers the unpackaged benchmark product-check server', () => {
  // qa/bench/product-check-server.mjs is not published; only qa/bench may enable registeredProductChecks.
  const { files } = walk(),
    settings = [];
  for (const path of files)
    if (path.endsWith('.mjs'))
      for (const m of readFileSync(join(repo, path), 'utf8').matchAll(/registeredProductChecks\s*:\s*([^,}]+)/g))
        settings.push(path + ': ' + m[1].replace(/\s+/g, ''));
  assert.deepEqual(settings.sort(), [
    'scripts/chalko/agents.mjs: options.registeredProductChecks??false',
    'scripts/chalko/harness.mjs: false',
  ]);
  for (const path of files)
    if (path.endsWith('.mjs'))
      assert.doesNotMatch(
        readFileSync(join(repo, path), 'utf8'),
        /registeredProductChecks\s*=\s*true|['"]--registered-product-checks['"]/,
        path + ' must not enable registered product checks',
      );
});
test('the distributed CLI includes its privacy policy', () => {
  assert.ok(covered('PRIVACY.md'));
  assert.ok(statSync(join(repo, 'PRIVACY.md')).isFile());
});

test('playwright is an optional dependency in package.json and package-lock.json', () => {
  assert.equal(pkg.dependencies?.playwright, undefined);
  assert.equal(pkg.optionalDependencies?.playwright, '1.66.0');
  const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')),
    root = lock.packages[''];
  assert.equal(root.dependencies?.playwright, undefined);
  assert.equal(root.optionalDependencies?.playwright, '1.66.0');
  for (const name of ['playwright', 'playwright-core'])
    assert.equal(lock.packages['node_modules/' + name]?.optional, true, name + ' is optional in the lock');
  assert.equal(lock.packages['node_modules/playwright'].version, '1.66.0');
  assert.equal(lock.packages['node_modules/playwright-core'].version, '1.66.0');
});
test('adapter guide examples are packaged and Pages workflow stays manual-dispatch', () => {
  assert.equal(covered('examples/adapter.config.json'), true);
  assert.equal(covered('examples/demo-adapter.mjs'), true);
  const pages = readFileSync(join(repo, '.github/workflows/pages.yml'), 'utf8');
  assert.doesNotMatch(pages, /^\s*push\s*:/m);
  assert.match(pages, /^\s*workflow_dispatch\s*:/m);
});

test('every hard-coded CHALKO version label matches package.json', () => {
  // A release bumps package.json; each literal below must move with it so clients, SARIF and the panel report the same version.
  const labels = [
    ['scripts/mcp-server.mjs', /serverInfo: \{ name: 'chalko', version: '([^']+)' \}/],
    [
      'scripts/chalko/required-check-server.mjs',
      /serverInfo: \{ name: 'chalko-required-checks', version: '([^']+)' \}/,
    ],
    ['scripts/chalko/antigravity-acp.mjs', /clientInfo: \{ name: 'chalko_review', version: '([^']+)' \}/],
    ['scripts/chalko/codex-limits.mjs', /clientInfo: \{ name: 'chalko_quota_probe', [^}]*version: '([^']+)' \}/],
    ['scripts/chalko/sarif.mjs', /toolVersion = '([^']+)'/],
    ['scripts/chalko/sarif.mjs', /toolName: 'CHALKO', toolVersion: '([^']+)'/],
    [
      'qa/bench/product-check-server.mjs',
      /serverInfo: \{ name: 'chalko-registered-product-checks', version: '([^']+)' \}/,
    ],
    ['web/index.html', /<footer><span>CHALKO · ([^<]+)<\/span><\/footer>/],
  ];
  for (const [file, pattern] of labels) {
    const found = pattern.exec(readFileSync(join(repo, file), 'utf8'))?.[1];
    assert.ok(found, file + ' still declares its version label');
    assert.equal(found, pkg.version, file + ' version label');
  }
});
