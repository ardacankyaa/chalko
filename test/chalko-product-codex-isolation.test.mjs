import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { inspectCodexIsolation } from '../scripts/chalko/provider-preflight.mjs';
const root = process.cwd(),
  script = fileURLToPath(new URL('../qa/bench/product-check-server.mjs', import.meta.url));
const owned = {
  name: 'chalko_checks',
  enabled: true,
  transport: { type: 'stdio', command: process.execPath, args: [script, root], cwd: root, env: null, env_vars: [] },
};
const inspect = responses => {
  const calls = [];
  return {
    calls,
    execute: async q => {
      calls.push(q);
      return { status: 'passed', output: JSON.stringify(responses[calls.length - 1]) };
    },
  };
};
test('Codex checks disable inherited MCP then independently verify only the fixed registered server', async () => {
  const f = inspect([
    [{ name: 'external', enabled: true }],
    [{ name: 'external', enabled: false }],
    [{ name: 'external', enabled: false }, owned],
  ]);
  const r = await inspectCodexIsolation({ root, registeredProductChecks: true }, f);
  assert.equal(f.calls.length, 3);
  assert.equal(r.productMcpVerified, true);
  assert.deepEqual(r.disabledMcpServers, ['external']);
  assert.ok(f.calls[2].command.some(x => x.includes('mcp_servers.chalko_checks=') && x.includes('enabled_tools')));
  assert.ok(
    !r.isolationArgs.some(x => x.includes('product-check-server')),
    'The quota-only app-server must keep every MCP disabled',
  );
});
test('name collisions, changed launcher/root/env and newly introduced external tools fail before inference', async () => {
  await assert.rejects(
    () => inspectCodexIsolation({ root, registeredProductChecks: true }, inspect([[owned]])),
    /reserved|collision/i,
  );
  for (const bad of [
    { ...owned, transport: { ...owned.transport, command: 'other-node' } },
    { ...owned, transport: { ...owned.transport, args: [script, root + '-other'] } },
    { ...owned, transport: { ...owned.transport, env: { NODE_OPTIONS: '--import=evil.mjs' } } },
    { ...owned, transport: { ...owned.transport, env_vars: ['SECRET'] } },
    { ...owned, transport: { ...owned.transport, cwd: root + '-other' } },
    { ...owned, enabled: false },
  ]) {
    await assert.rejects(
      () => inspectCodexIsolation({ root, registeredProductChecks: true }, inspect([[], [], [bad]])),
      /registered|isolation/i,
    );
  }
  await assert.rejects(
    () =>
      inspectCodexIsolation(
        { root, registeredProductChecks: true },
        inspect([[], [], [owned, { name: 'new', enabled: false }]]),
      ),
    /external|registered|isolation/i,
  );
});
