import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCommand } from '../scripts/chalko/agents.mjs';
test('registered product checks expose only the fixed local MCP server', () => {
  const c = buildAgentCommand({ adapter: 'claude', root: process.cwd(), registeredProductChecks: true });
  const config = JSON.parse(c[c.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(config.mcpServers), ['chalko_checks']);
  assert.ok(config.mcpServers.chalko_checks.args[0].endsWith('product-check-server.mjs'));
  assert.equal(config.mcpServers.chalko_checks.args.at(-1), process.cwd());
  assert.match(c[c.indexOf('--allowedTools') + 1], /mcp__chalko_checks__run_registered_checks/);
  assert.equal(c.includes('--disallowedTools'), false);
  assert.equal(c[c.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(c.includes('--strict-mcp-config'));
});
test('product check access is explicit and unavailable to tool-free reviews or invalid options', () => {
  const c = buildAgentCommand({ adapter: 'claude', root: process.cwd() });
  assert.equal(c[c.indexOf('--disallowedTools') + 1], 'mcp__*');
  const codex = buildAgentCommand({ adapter: 'codex', root: process.cwd(), registeredProductChecks: true });
  assert.ok(codex.some(v => v.startsWith('mcp_servers.chalko_checks=') && v.includes('product-check-server.mjs')));
  assert.throws(
    () =>
      buildAgentCommand({
        adapter: 'claude',
        root: process.cwd(),
        purpose: 'visual-review',
        registeredProductChecks: true,
      }),
    /product checks/i,
  );
  assert.throws(
    () => buildAgentCommand({ adapter: 'claude', root: process.cwd(), registeredProductChecks: 'true' }),
    /product checks/i,
  );
});
