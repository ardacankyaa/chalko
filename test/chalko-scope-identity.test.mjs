import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceBatches, buildReviewJobs } from '../scripts/chalko/harness.mjs';

const group = (directory, count) =>
  Array.from({ length: count }, (_, index) => directory + '/' + String(index).padStart(2, '0') + '.js');
const sizes = files => Object.fromEntries(files.map(file => [file, 1000]));
const assignments = scopes => Object.fromEntries(scopes.map(scope => [scope.id, scope.files]));

test('directory, punctuation and chunk names cannot share a source scope identity', () => {
  const files = [
    ...group('src/foo', 14),
    ...group('src/foo-2', 3),
    ...group('src/a-b', 3),
    ...group('src/a/b', 3),
    ...group('(other)', 3),
    'root.js',
  ];
  const scopes = sourceBatches(files, sizes(files));
  assert.equal(new Set(scopes.map(scope => scope.id)).size, scopes.length);
  assert.deepEqual(scopes.flatMap(scope => scope.files).sort(), [...files].sort());
  assert.ok(scopes.every(scope => scope.files.length <= 12 && scope.id.length <= 120));
  const reversed = sourceBatches([...files].reverse(), sizes(files));
  const idFor = (list, file) => list.find(scope => scope.files.includes(file)).id;
  for (const file of ['src/foo-2/00.js', 'src/a-b/00.js', 'src/a/b/00.js', '(other)/00.js', 'root.js'])
    assert.equal(idFor(scopes, file), idFor(reversed, file));
  // Ids without a clash keep their readable names, so existing review records and --recheck-scope names stay valid.
  assert.equal(idFor(scopes, 'src/foo/00.js'), 'source-src-foo');
  assert.equal(idFor(scopes, 'root.js'), 'source-other');
  assert.match(idFor(scopes, 'src/foo-2/00.js'), /^source-src-foo-2-h[0-9a-f]{12}$/);
});

test('growing one directory keeps other directory assignments stable', () => {
  const domain = group('src/domain', 14),
    screens = group('src/screens', 4),
    files = [...domain, ...screens];
  const before = sourceBatches(files, sizes(files));
  const after = sourceBatches([...domain, 'src/domain/new.js', ...screens], {
    ...sizes(files),
    'src/domain/01.js': 79000,
    'src/domain/new.js': 1000,
  });
  const screenScopes = list => list.filter(scope => scope.files.some(file => file.startsWith('src/screens/')));
  assert.deepEqual(assignments(screenScopes(after)), assignments(screenScopes(before)));
  assert.deepEqual(sourceBatches(['app.js'], { 'app.js': 100 }), [{ id: 'source-0', files: ['app.js'] }]);
});

test('changes in transitive imports and lockfiles invalidate a caller scope', () => {
  const files = [
    ...Array.from({ length: 13 }, (_, i) => 'src/caller/' + i + '.mjs'),
    'src/helper/bridge.mjs',
    'src/helper/leaf.mjs',
    'src/helper/other.mjs',
    'pnpm-lock.yaml',
  ];
  const manifest = {
    files,
    revision: 'initial',
    stack: [],
    fileContextBytes: Object.fromEntries(files.map(file => [file, 100])),
    fileHashes: Object.fromEntries(files.map(file => [file, 'initial:' + file])),
    fileImports: {
      'src/caller/0.mjs': ['src/helper/bridge.mjs'],
      'src/helper/bridge.mjs': ['src/helper/leaf.mjs'],
      'src/helper/leaf.mjs': ['src/helper/bridge.mjs'],
    },
  };
  const caller = value =>
    buildReviewJobs(value).find(job => job.kind === 'source' && job.files.includes('src/caller/0.mjs')).scopeHash;
  for (const changed of ['src/helper/leaf.mjs', 'pnpm-lock.yaml'])
    assert.notEqual(
      caller(manifest),
      caller({ ...manifest, revision: 'updated', fileHashes: { ...manifest.fileHashes, [changed]: 'updated' } }),
    );
});
