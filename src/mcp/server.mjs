// chalko mcp: the gate as an MCP server on stdio, JSON-RPC one message per line, with no SDK. Started without a folder it only
// describes itself (initialize, ping, tools/list) and touches no project, so a registry or a client can inspect it safely. Started
// with a folder it answers for that project. There is no tool that accepts a finding: an agent must not clear its own findings, so
// accepting stays with a person at a terminal (chalko accept).
import { createInterface } from 'node:readline';
import { isAcceptable } from '../evaluate/evaluate.mjs';
import { runCheck } from '../cli/check.mjs';
import { status } from '../cli/status.mjs';
import { commitOf, isAncestor } from '../platform/git.mjs';
import { readConfigPin } from '../state/config-pin.mjs';
import { FINDINGS_RECORD, openProjectState } from '../state/store.mjs';

export const PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_MESSAGE_CHARS = 1024 * 1024;
const DISCOVERY = 'Discovery only: start chalko mcp with a project folder, for example chalko mcp ., to use the tools.';
const NO_ARGUMENTS = { type: 'object', properties: {}, additionalProperties: false };

export const TOOLS = Object.freeze([
  {
    name: 'gate_status',
    title: 'Gate status',
    description:
      'The installed Chalko hooks, whether chalko.config.json still matches the version install-hooks recorded, and the result of the last gate run.',
    inputSchema: NO_ARGUMENTS,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'findings',
    title: 'Open findings',
    description:
      'The problems the last gate run left open, each with its key, kind and whether a person may accept it. Accepting is done by a person with chalko accept, not through this server.',
    inputSchema: NO_ARGUMENTS,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'run_check',
    title: 'Run the checks',
    description:
      'Runs the Chalko checks once, as chalko check does, and returns the status (Verified, Needs review or Blocked) with the findings. It calls no reviewer. Project checks run only when the server was started with --trust-checks. Writes .chalko/check-report.md.',
    inputSchema: {
      type: 'object',
      properties: {
        base: {
          type: 'string',
          description:
            'Count changes since this Git ref: the commit the server started at (the default) or an earlier one',
          maxLength: 200,
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
]);

/**
 * What run_check counts changes from. An agent can commit its work, so HEAD at the time of the call would leave its commits out: the
 * default is the commit the server started at, and a base given must be that commit or an earlier one. A server started before the
 * project's first commit counts from the project as it was then, never from a commit made later, and takes no base: every commit
 * was made after it started.
 * @returns {Promise<{ base?: string, baseline?: Record<string, any> }>}
 */
async function sinceStart(project, base) {
  const start = project.startHead ?? null;
  if (!start) {
    if (base !== undefined)
      throw Error(
        'the server started before the first commit, so every commit is later than its start; run_check counts from the project as it was then and takes no base.',
      );
    return { baseline: project.startBaseline ?? { head: null, files: null, validators: [] } };
  }
  if (base === undefined) return { base: start };
  const commit = await commitOf(project.root, base);
  if (!commit) throw Error('base ' + base + ' is not a commit in this repository');
  if (start && !(await isAncestor(project.root, commit, start)))
    throw Error(
      'base must be the commit the server started at (' +
        start.slice(0, 12) +
        ') or an earlier one: a later base would leave out the commits made since.',
    );
  return { base: commit };
}

const listed = finding => ({
  key: finding.key,
  kind: finding.kind,
  severity: finding.severity ?? null,
  title: finding.title,
  ...(finding.detail ? { detail: finding.detail } : {}),
  ...(finding.file ? { file: finding.file, line: finding.line ?? null } : {}),
  ...(finding.preexisting ? { preexisting: true } : {}),
  acceptable: isAcceptable(finding),
});

/**
 * The request handler. project is null for discovery only.
 * @param {{ project: { root: string, trustChecks: boolean, options: Record<string, any>, startPin: string, startHead?: string | null,
 *   startBaseline?: Record<string, any> | null } | null, version: string, env?: Record<string, any>, deps?: Record<string, any> }} input
 *   startPin is the config hash when the server started, startHead the commit then, and startBaseline, without a commit, the
 *   project as it was then (evaluate.mjs captureBaseline)
 * @returns {(message: Record<string, any>) => Promise<Record<string, any> | null>} the response, or null for a notification
 */
export function createHandler({ project, version, env, deps = {} }) {
  const tools = {
    gate_status: async () => status(project.root, { env }),
    findings: async () => {
      const last = await (await openProjectState(project.root, { env })).read(FINDINGS_RECORD);
      return last
        ? { at: last.at, harness: last.harness, status: last.status, findings: last.findings.map(listed) }
        : { at: null, status: null, findings: [] };
    },
    run_check: async ({ base }) => {
      // The pin install-hooks recorded, else the config as it was when the server started: either way an agent that edits
      // chalko.config.json during the session gets Blocked, not its own command run as a check.
      const configPin = (await readConfigPin(await openProjectState(project.root, { env }))) ?? project.startPin;
      const checked = await runCheck(
        project.root,
        {
          ...(await sinceStart(project, base)),
          trustChecks: project.trustChecks,
          configPin,
          // Trust is given when the server starts, and the flag needs the folder, so the fix is a restart; installing a hook
          // would not authorize run_check. The command is inline code because the line also goes into the Markdown report.
          options: {
            ...project.options,
            untrusted:
              'Project checks were not run. Restart the MCP server with `chalko mcp <folder> --trust-checks` to authorize them.',
          },
        },
        { env, deps },
      );
      const { result } = checked;
      return {
        status: checked.status,
        checks: result.checks.map(check => ({
          id: check.id,
          status: check.status,
          ...(check.tests ? { tests: check.tests } : {}),
          ...(check.notes ? { notes: check.notes } : {}),
        })),
        findings: result.findings.map(listed),
        coverage: result.coverage,
        acceptedCount: result.acceptedCount,
        report: checked.report,
      };
    },
  };
  return async function handle(message) {
    // A message without an id is a notification and gets no answer, whatever method it names. Zero is a valid id.
    if (!('id' in message)) return null;
    const answer = result => ({ jsonrpc: '2.0', id: message.id, result });
    const fail = (code, text) => ({ jsonrpc: '2.0', id: message.id, error: { code, message: text } });
    if (typeof message.method !== 'string' || (typeof message.id !== 'string' && typeof message.id !== 'number'))
      return fail(-32600, 'Invalid request');
    switch (message.method) {
      case 'initialize': {
        const asked = message.params?.protocolVersion;
        return answer({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS.at(-1),
          capabilities: { tools: {} },
          serverInfo: { name: 'chalko', title: 'Chalko', version },
          instructions: project
            ? 'Chalko is the completion gate for this project. Use run_check before you finish, and findings to see what the last stop left open. You cannot accept a finding; fix it, or leave it for the person.'
            : DISCOVERY,
        });
      }
      case 'ping':
        return answer({});
      case 'tools/list':
        return answer({ tools: TOOLS });
      case 'tools/call': {
        const name = message.params?.name;
        const args = message.params?.arguments ?? {};
        if (!Object.hasOwn(tools, name)) return fail(-32602, 'Unknown tool: ' + String(name).slice(0, 100));
        if (!args || typeof args !== 'object' || Array.isArray(args))
          return fail(-32602, 'arguments must be an object');
        const allowed = Object.keys(TOOLS.find(tool => tool.name === name).inputSchema.properties);
        const extra = Object.keys(args).find(key => !allowed.includes(key));
        if (extra) return fail(-32602, 'Unknown argument for ' + name + ': ' + extra.slice(0, 100));
        if (args.base !== undefined && (typeof args.base !== 'string' || !args.base || args.base.length > 200))
          return fail(-32602, 'base must be a Git ref');
        if (!project) return answer({ content: [{ type: 'text', text: DISCOVERY }], isError: true });
        try {
          const value = await tools[name](args);
          return answer({
            content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            structuredContent: value,
          });
        } catch (error) {
          return answer({ content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true });
        }
      }
      default:
        return fail(-32601, 'Method not found');
    }
  };
}

/** One line in, one answer out, in order. Ends when input closes. */
export async function serve(handle, { input = process.stdin, output = process.stdout } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const write = response => response && output.write(JSON.stringify(response) + '\n');
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      if (line.length > MAX_MESSAGE_CHARS) throw Error('too large');
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
      write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
      continue;
    }
    try {
      write(await handle(message));
    } catch {
      if ('id' in message)
        write({ jsonrpc: '2.0', id: message.id ?? null, error: { code: -32603, message: 'Internal error' } });
    }
  }
}
