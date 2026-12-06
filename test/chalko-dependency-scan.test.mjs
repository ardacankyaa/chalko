import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  scanRepositorySecurity,
  SECURITY_PACKS,
  SECURITY_RULES,
  parseScanArguments,
} from '../scripts/chalko/security-scan.mjs';

// `chalko scan --pack dependencies`: offline, deterministic checks of an npm lockfile's own records. No registry is contacted, so a
// package that does not exist or a typosquat is not detected here; that needs network access and stays outside this pack.

async function project(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-dep-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), typeof text === 'string' ? text : JSON.stringify(text, null, 2));
  }
  return root;
}
const tgz = name => 'https://registry.npmjs.org/' + name + '/-/' + name + '-1.0.0.tgz',
  sri = 'sha512-' + 'a'.repeat(86) + '==';
const entry = (name, extra = {}) => ({ version: '1.0.0', resolved: tgz(name), integrity: sri, ...extra });
const lock = (root, packages) => ({
  name: 'p',
  lockfileVersion: 3,
  requires: true,
  packages: { '': root, ...packages },
});
const rules = report => report.findings.map(f => f.ruleId + ' ' + f.path).sort();

test('the dependencies pack is a selectable default pack with its own rules', () => {
  assert.ok(SECURITY_PACKS.includes('dependencies'));
  assert.deepEqual(parseScanArguments(['--pack', 'dependencies']).packs, ['dependencies']);
  assert.deepEqual(
    SECURITY_RULES.filter(r => r.pack === 'dependencies').map(r => r.id),
    ['VYR-DEP-001', 'VYR-DEP-002', 'VYR-DEP-003'],
  );
});

test('a consistent lockfile with registry tarballs and integrity produces no dependency finding', async t => {
  const root = await project(t, {
    'package.json': { name: 'p', dependencies: { left: '^1.0.0' }, devDependencies: { right: '~1.0.0' } },
    'package-lock.json': lock(
      { name: 'p', dependencies: { left: '^1.0.0' }, devDependencies: { right: '~1.0.0' } },
      {
        'node_modules/left': entry('left'),
        'node_modules/right': entry('right', { dev: true }),
        'node_modules/from-git': {
          version: '1.0.0',
          resolved: 'git+ssh://git@github.com/o/from-git.git#0123456789abcdef0123456789abcdef01234567',
        },
        'packages/ws': { name: 'ws' },
        'node_modules/ws': { resolved: 'packages/ws', link: true },
      },
    ),
  });
  const report = await scanRepositorySecurity(root, { packs: ['dependencies'] });
  assert.deepEqual(rules(report), []);
});

test('insecure transport, a missing integrity and a lockfile out of sync with package.json are reported', async t => {
  const root = await project(t, {
    'package.json': { name: 'p', dependencies: { left: '^1.0.0', added: '^2.0.0' } },
    'package-lock.json': lock(
      { name: 'p', dependencies: { left: '^1.0.0' } },
      {
        'node_modules/left': entry('left', { resolved: 'http://registry.example.test/left/-/left-1.0.0.tgz' }),
        'node_modules/plain': entry('plain', { integrity: undefined }),
      },
    ),
    'web/package.json': { name: 'w', dependencies: { a: '^1.0.0' } },
    'web/npm-shrinkwrap.json': lock({ name: 'w', dependencies: { a: '^1.0.0' } }, { 'node_modules/a': entry('a') }),
  });
  const report = await scanRepositorySecurity(root, { packs: ['dependencies'] });
  assert.deepEqual(rules(report), [
    'VYR-DEP-001 package-lock.json',
    'VYR-DEP-002 package-lock.json',
    'VYR-DEP-003 package-lock.json',
  ]);
  const insecure = report.findings.find(f => f.ruleId === 'VYR-DEP-001');
  assert.equal(insecure.severity, 'high');
  assert.match(insecure.evidence, /node_modules\/left/);
  assert.ok(insecure.line > 1, 'the finding points at the lockfile entry');
  assert.match(report.findings.find(f => f.ruleId === 'VYR-DEP-003').evidence, /added/);
});

test('a lockfile over the review size limit is still checked', async t => {
  const packages = {};
  for (let i = 0; i < 1500; i++) packages['node_modules/pkg-' + i] = entry('pkg-' + i);
  packages['node_modules/pkg-77'] = entry('pkg-77', { integrity: undefined });
  const root = await project(t, { 'package.json': { name: 'p' }, 'package-lock.json': lock({ name: 'p' }, packages) });
  const report = await scanRepositorySecurity(root, { packs: ['dependencies'] });
  assert.deepEqual(rules(report), ['VYR-DEP-002 package-lock.json']);
  assert.match(report.findings[0].evidence, /pkg-77/);
});

test('an unreadable lockfile is a stated scan limit, not a clean result', async t => {
  const root = await project(t, { 'package.json': { name: 'p' }, 'package-lock.json': '{ not json' });
  const report = await scanRepositorySecurity(root, { packs: ['dependencies'] });
  assert.ok(
    report.summary.limits.some(l => /package-lock\.json/.test(l) && /could not be parsed/.test(l)),
    JSON.stringify(report.summary.limits),
  );
});

test('scanning a multi-megabyte lockfile stays linear', async t => {
  const packages = {};
  for (let i = 0; i < 8000; i++) packages['node_modules/pkg-' + i] = entry('pkg-' + i);
  const root = await project(t, { 'package.json': { name: 'p' }, 'package-lock.json': lock({ name: 'p' }, packages) });
  const started = Date.now(),
    report = await scanRepositorySecurity(root, { packs: ['dependencies'] });
  assert.deepEqual(rules(report), []);
  assert.ok(
    Date.now() - started < 4000,
    'took ' + (Date.now() - started) + ' ms; a line search per entry took about 8.6 s here',
  );
});
