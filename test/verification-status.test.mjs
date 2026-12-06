import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, runTask, saveTask } from '../scripts/chalko/harness.mjs';
import { verificationStatus } from '../scripts/lib/verification-status.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'app.js'), 'export const value=1;');
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  return root;
}
test('missing CLI task is explicit and reading does not create its state directory', async t => {
  const root = await fixture(t);
  const result = await verificationStatus(root);
  assert.equal(result.available, false);
  assert.equal(result.reason, 'no_task');
  await assert.rejects(
    () => readFile(join(root, '.chalko/task.json')),
    e => e.code === 'ENOENT',
  );
});
test('read-only status retains active repair and never exposes private task payloads', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true, checksOnly: true });
  await runTask(state);
  state.active = { kind: 'repair', id: 'repair-0' };
  state.status = 'running';
  state.pendingMutation = true;
  state.findings.push({ id: 'private', title: 'SECRET-FINDING', actual: 'SECRET-PAYLOAD', status: 'open' });
  state.usage.sessions = { 'SECRET-SESSION': { inputTokens: 42 } };
  await saveTask(state);
  const before = await readFile(join(root, '.chalko/task.json'), 'utf8'),
    result = await verificationStatus(root),
    encoded = JSON.stringify(result);
  assert.equal(result.available, true);
  assert.equal(result.status, 'running');
  assert.equal(result.gate.status, 'Needs review');
  for (const value of ['SECRET-FINDING', 'SECRET-PAYLOAD', 'SECRET-SESSION', 'logs/', 'process.exit'])
    assert.ok(!encoded.includes(value), value);
  assert.equal(await readFile(join(root, '.chalko/task.json'), 'utf8'), before);
});
test('malformed private state produces a bounded generic error without damaging it', async t => {
  const root = await fixture(t);
  await createTask(root);
  const path = join(root, '.chalko/task.json');
  await writeFile(path, '{"private":"DO-NOT-EXPOSE"}');
  const result = await verificationStatus(root);
  assert.equal(result.available, false);
  assert.equal(result.reason, 'unavailable');
  assert.ok(!JSON.stringify(result).includes('DO-NOT-EXPOSE'));
  assert.equal(await readFile(path, 'utf8'), '{"private":"DO-NOT-EXPOSE"}');
});
