// MCP server for a native repair session: run the project's required checks, exactly as CHALKO registered and trusts them, and see
// what fails. Without it the repairer edits blind: it sees a failing check's detail but cannot try a
// fix against the check, so runs can end with the same check red. No arguments: the agent cannot choose commands, paths or
// options. The check list is the JSON file CHALKO writes before the repair (harness.mjs requestRepair).
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runValidationCommand } from './process.mjs';
import { failedCheckDetail } from './check-output.mjs';

export const REQUIRED_CHECK_TOOL = 'run_required_checks';
// Three runs cover the usual loop (after the edits, after a fix, a final confirmation); every run is another turn of a session whose
// turns each re-read the whole prompt.
export const MAX_REQUIRED_CHECK_RUNS = 3;
// Checks beyond MAX_CHECKS are named as not run, never silently dropped: a run that skipped one cannot report that all passed.
export const MAX_CHECKS = 64;
const MAX_TIMEOUT = 300000;

/** The validated check list: [{id, command:[argv], cwd, timeoutMs}], at most MAX_CHECKS, plus the ids of required checks left out. */
export function parseCheckList(text) {
  const data = JSON.parse(text);
  if (
    !data ||
    data.schema !== 1 ||
    !Array.isArray(data.checks) ||
    data.checks.length < 1 ||
    data.checks.length > MAX_CHECKS ||
    (data.omitted !== undefined &&
      (!Array.isArray(data.omitted) ||
        data.omitted.length > 1000 ||
        data.omitted.some(id => typeof id !== 'string' || id.length > 80)))
  )
    throw Error('Invalid required check list');
  const checks = data.checks.map(c => {
    if (
      !c ||
      typeof c.id !== 'string' ||
      !/^[\w:.@-]{1,80}$/.test(c.id) ||
      !Array.isArray(c.command) ||
      c.command.length < 1 ||
      c.command.length > 64 ||
      c.command.some(a => typeof a !== 'string' || a.length > 4096) ||
      typeof c.cwd !== 'string' ||
      !c.cwd
    )
      throw Error('Invalid required check');
    return {
      id: c.id,
      command: [...c.command],
      cwd: c.cwd,
      timeoutMs: Number.isSafeInteger(c.timeoutMs) && c.timeoutMs > 0 ? Math.min(c.timeoutMs, MAX_TIMEOUT) : 180000,
    };
  });
  if (data.omitted?.length) checks.omitted = [...data.omitted];
  return checks;
}
/** Runs every listed check once, in order, and reports pass/fail with the failing parts of each failed check. */
export async function runRequiredChecks(checks, { execute = runValidationCommand } = {}) {
  const results = [];
  for (const check of checks) {
    const r = await execute({
      command: check.command,
      cwd: check.cwd,
      timeoutMs: check.timeoutMs,
      maxOutputBytes: 1048576,
    });
    const passed = r.status === 'passed' && r.exitCode === 0;
    results.push({
      id: check.id,
      passed,
      exitCode: r.exitCode ?? null,
      ...(r.reason ? { reason: String(r.reason).slice(0, 200) } : {}),
      ...(passed ? {} : { detail: failedCheckDetail(r.output, 1500) }),
    });
  }
  const omitted = checks.omitted ?? [];
  return {
    passed: results.every(r => r.passed) && !omitted.length,
    checks: results,
    ...(omitted.length
      ? { notRun: omitted, note: 'These required checks were not run by this tool; CHALKO runs them after the repair.' }
      : {}),
  };
}
export function requiredCheckTool() {
  return {
    name: REQUIRED_CHECK_TOOL,
    // Trusted project commands may overwrite outputs or contact external services. Each run consumes a slot.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description:
      "Run the project's required checks on the current files, exactly as CHALKO will run them after this repair. Returns pass or fail for each check and, for a failed check, the parts that failed with their criterion and expected result. No arguments. At most " +
      MAX_REQUIRED_CHECK_RUNS +
      ' runs per session.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
}
/** JSON-RPC over stdio (one message per line). */
export function serveRequiredChecks(checks, { input = process.stdin, output = process.stdout, execute } = {}) {
  let busy = false,
    runs = 0;
  const send = v => output.write(JSON.stringify(v) + '\n');
  const handle = async m => {
    if (!m || m.jsonrpc !== '2.0' || m.id === undefined) return;
    const reply = result => send({ jsonrpc: '2.0', id: m.id, result }),
      error = (code, message) => send({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    if (m.method === 'initialize')
      return reply({
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'chalko-required-checks', version: '1.0.1' },
      });
    if (m.method === 'ping') return reply({});
    if (m.method === 'tools/list') return reply({ tools: [requiredCheckTool()] });
    if (m.method !== 'tools/call') return error(-32601, 'Method not supported');
    if (
      m.params?.name !== REQUIRED_CHECK_TOOL ||
      (m.params.arguments &&
        (typeof m.params.arguments !== 'object' ||
          Array.isArray(m.params.arguments) ||
          Object.keys(m.params.arguments).length))
    )
      return error(-32602, 'Only the argument-free required check run is available');
    return run_required_checks(reply);
  };
  async function run_required_checks(reply) {
    if (busy || runs >= MAX_REQUIRED_CHECK_RUNS)
      return reply({
        content: [
          {
            type: 'text',
            text:
              'Required check run limit reached (' +
              MAX_REQUIRED_CHECK_RUNS +
              ' per session) or a run is in progress. CHALKO runs every check again after this repair.',
          },
        ],
        isError: true,
      });
    busy = true;
    runs++;
    try {
      const result = await runRequiredChecks(checks, { execute });
      reply({ content: [{ type: 'text', text: JSON.stringify(result) }], isError: false });
    } catch (e) {
      reply({
        content: [{ type: 'text', text: 'Required checks could not run: ' + String(e?.message).slice(0, 500) }],
        isError: true,
      });
    } finally {
      busy = false;
    }
  }
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', line => {
    if (Buffer.byteLength(line) > 65536) return;
    try {
      void handle(JSON.parse(line));
    } catch {}
  });
  return lines;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw Error('Usage: required-check-server.mjs <check-list.json>');
  serveRequiredChecks(parseCheckList(await readFile(process.argv[2], 'utf8')));
}
