import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const CLI = join(process.cwd(), 'scripts/chalko.mjs');
function runCli(args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }), err: '' };
  } catch (e) {
    return { code: e.status, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
}

test('init suggests config-gated ruff, gitleaks, semgrep and cargo-clippy only when their explicit config files exist', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chalko-init-sec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Repo without those configs proposes none of them
  await writeFile(join(dir, 'index.js'), 'export const x = 1;\n');
  const plain = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.deepEqual(plain.proposedChecks, []);

  // Add explicit tool configs -> preview proposes exact read-only check suggestions without running them
  await writeFile(join(dir, '.ruff.toml'), 'line-length = 100\n');
  await writeFile(join(dir, '.gitleaks.toml'), 'title = "gitleaks"\n');
  await writeFile(join(dir, '.semgrep.yml'), 'rules: []\n');
  await writeFile(join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');
  await writeFile(join(dir, 'clippy.toml'), 'cognitive-complexity-threshold = 20\n');

  const preview = JSON.parse(runCli(['init', dir, '--json']).out);
  assert.deepEqual(preview.proposedChecks, [
    { id: 'ruff', command: ['ruff', 'check', '.'] },
    { id: 'gitleaks', command: ['gitleaks', 'detect', '--no-git', '--redact'] },
    { id: 'semgrep', command: ['semgrep', 'scan', '--config', '.semgrep.yml', '--error'] },
    { id: 'cargo-clippy', command: ['cargo', 'clippy', '--offline', '--all-targets', '--', '-D', 'warnings'] },
  ]);
  assert.equal(preview.configStatus, 'preview');
  await assert.rejects(readFile(join(dir, 'chalko.config.json')), { code: 'ENOENT' });

  // --write persists proposed checks atomically without executing tools
  const written = JSON.parse(runCli(['init', dir, '--write', '--json']).out);
  assert.equal(written.configStatus, 'created');
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'chalko.config.json'), 'utf8')).checks, preview.proposedChecks);
});
