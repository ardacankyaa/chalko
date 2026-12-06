import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './process.mjs';
export const CODEX_SCOPE = Object.freeze([
  '--disable',
  'plugins',
  '--disable',
  'apps',
  '--disable',
  'hooks',
  '--config',
  'web_search="disabled"',
]);
const SERVER_NAME = /^[a-z0-9_-]{1,128}$/i;

const PRODUCT_SERVER = 'chalko_checks';
function productServer(root) {
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL('../../qa/bench/product-check-server.mjs', import.meta.url)), root],
    cwd: root,
  };
}
export function codexRegisteredProductArgs(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\0\r\n]/.test(root))
    throw Error('Invalid registered product root');
  const s = productServer(root),
    q = JSON.stringify;
  return [
    '--config',
    'mcp_servers.' +
      PRODUCT_SERVER +
      '={command=' +
      q(s.command) +
      ',args=[' +
      s.args.map(v => q(v)).join(',') +
      '],cwd=' +
      q(root) +
      ',enabled=true,required=true,enabled_tools=["run_registered_checks"],disabled_tools=[],tool_timeout_sec=30,default_tools_approval_mode="approve"}',
  ];
}
function verifiedProductServer(s, root) {
  const t = s?.transport,
    p = productServer(root);
  return (
    s?.name === PRODUCT_SERVER &&
    s.enabled === true &&
    t?.type === 'stdio' &&
    t.command === p.command &&
    JSON.stringify(t.args) === JSON.stringify(p.args) &&
    t.cwd === p.cwd &&
    (t.env === null ||
      t.env === undefined ||
      (typeof t.env === 'object' && !Array.isArray(t.env) && !Object.keys(t.env).length)) &&
    Array.isArray(t.env_vars ?? []) &&
    (t.env_vars ?? []).length === 0
  );
}
// MCP servers run outside the model's filesystem sandbox. Inventory inherited
// configuration, disable every named server, then verify the effective result.
export async function inspectCodexIsolation(
  { root, deadline = Date.now() + 30000, registeredProductChecks = false },
  { execute = runCommand } = {},
) {
  if (
    typeof root !== 'string' ||
    !path.isAbsolute(root) ||
    /[\0\r\n]/.test(root) ||
    !Number.isFinite(deadline) ||
    typeof registeredProductChecks !== 'boolean'
  )
    throw Error('Invalid isolation request');
  const probe = async (names, product = false) => {
    const args = [
      'codex',
      ...CODEX_SCOPE,
      ...names.flatMap(name => ['--config', 'mcp_servers.' + name + '.enabled=false']),
      ...(product ? codexRegisteredProductArgs(root) : []),
      'mcp',
      'list',
      '--json',
    ];
    const remaining = deadline - Date.now();
    if (remaining < 1) throw Error('deadline');
    const result = await execute({
      command: args,
      cwd: root,
      timeoutMs: Math.min(10000, remaining),
      maxOutputBytes: 256 * 1024,
    });
    if (result.status !== 'passed') throw Error('config unavailable');
    const servers = JSON.parse(result.output);
    if (
      !Array.isArray(servers) ||
      servers.length > 100 ||
      servers.some(s => !s || typeof s.name !== 'string' || !SERVER_NAME.test(s.name))
    )
      throw Error('invalid server inventory');
    return servers;
  };
  const first = await probe([]);
  if (registeredProductChecks && first.some(s => s.name === PRODUCT_SERVER))
    throw Error('Reserved registered MCP name collision');
  const disabledMcpServers = [...new Set(first.map(s => s.name))].sort();
  const verified = await probe(disabledMcpServers);
  // Reject a server introduced between inventory and verification, even if
  // disabled now: the returned invocation did not explicitly pin it off.
  if (verified.some(s => s.enabled !== false || !disabledMcpServers.includes(s.name)))
    throw Error('external tools remain enabled');
  if (registeredProductChecks) {
    const registered = await probe(disabledMcpServers, true),
      owned = registered.filter(s => s.name === PRODUCT_SERVER);
    if (
      owned.length !== 1 ||
      !verifiedProductServer(owned[0], root) ||
      registered.some(s => s.name !== PRODUCT_SERVER && (s.enabled !== false || !disabledMcpServers.includes(s.name)))
    )
      throw Error('Registered product MCP isolation unavailable');
  }
  return {
    ...(registeredProductChecks ? { productMcpVerified: true } : {}),
    disabledMcpServers,
    isolationArgs: [
      ...CODEX_SCOPE,
      ...disabledMcpServers.flatMap(name => ['--config', 'mcp_servers.' + name + '.enabled=false']),
    ],
  };
}

export async function inspectClaudeVersion({ root, timeoutMs = 10000 }, { execute = runCommand } = {}) {
  try {
    const result = await execute({ command: ['claude', '--version'], cwd: root, timeoutMs, maxOutputBytes: 4096 });
    if (result.status !== 'passed' || typeof result.output !== 'string') return null;
    return (
      /^(?:Claude Code\s+)?(\d{1,4}\.\d{1,4}\.\d{1,6})(?:\s+\(Claude Code\))?$/.exec(result.output.trim())?.[1] ?? null
    );
  } catch {
    return null;
  }
}
