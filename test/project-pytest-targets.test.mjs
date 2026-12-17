import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testRuns } from '../src/project/test-runs.mjs';

async function fixture(t, files = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'chalko-monorepo-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (rel, content) => {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), content);
  };
  for (const [rel, content] of Object.entries(files)) await put(rel, content);
  return { root, put };
}

test('pytest addopts that change execution or selection cannot attest test coverage', async t => {
  const configs = [
    ['pytest.ini', '[pytest]\naddopts = --collect-only\n'],
    ['pyproject.toml', '[tool.pytest.ini_options]\naddopts = [\n  "--co",\n]\n'],
    ['tox.ini', '[pytest]\naddopts =\n    -k selected\n'],
    ['setup.cfg', '[tool:pytest]\naddopts = --ignore tests\n'],
  ];
  const results = [];
  for (const [name, config] of configs) {
    const { root } = await fixture(t, { [name]: config, 'tests/test_example.py': 'def test_example(): pass\n' });
    const coverage = await testRuns(root, {
      entries: [{ id: 'pytest', command: ['python', '-m', 'pytest'], cwd: '', files: [], scripts: [] }],
      tests: ['tests/test_example.py'],
    });
    results.push([name, [...coverage.run], coverage.opaque.length !== 0]);
  }
  assert.deepEqual(
    results,
    configs.map(([name]) => [name, [], true]),
  );
});

test('pytest reads the configuration ancestry of explicit directory and file targets', async t => {
  const { root } = await fixture(t, {
    'pyproject.toml': '[project]\nname = "workspace"\n',
    'packages/ml/pytest.ini': '[pytest]\naddopts = --collect-only\n',
    'packages/ml/tests/test_model.py': 'def test_model(): assert True\n',
  });
  const tests = ['packages/ml/tests/test_model.py'];
  for (const target of ['packages/ml/tests', 'packages/ml/tests/test_model.py']) {
    const result = await testRuns(root, { entries: [{ id: 'target', command: ['pytest', target] }], tests });
    assert.equal(result.run.size, 0, target);
    assert.match(result.opaque[0], /packages\/ml\/pytest\.ini/);
  }
});
