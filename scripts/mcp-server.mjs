// Minimal stdio MCP bridge: keeps review state; the connected harness performs work.
import './lib/legacy-env.mjs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { isDirectModule } from './lib/cli-entry.mjs';
import { readFile } from 'node:fs/promises';
import {
  createRun,
  validateState,
  nextJob,
  claimJob,
  applyResult,
  suspendForQuota,
  pauseRun,
  resumeRun,
  resolveRunMode,
} from '../src/engine.mjs';
import { reviewContext, assertReviewScope } from '../src/integration.mjs';
import { loadState, saveState, resolveConfigPath, ownCheckpointMigrating } from './runner.mjs';
import { ownCheckpoint } from './lib/checkpoint-lock.mjs';
const discovery = 'Discovery only. Restart with --config PATH to use review tools.';
const empty = { type: 'object', properties: {}, additionalProperties: false };
// These tools can replace local checkpoint state, but never dispatch the claimed work.
// Conservatively treat job transitions as non-repeatable across job and quota boundaries.
// Keep all four hints literal on each declaration for static MCP catalogs.
export const TOOLS = [
  {
    name: 'get_review_state',
    description: 'Read the current review coverage and evidence ledger.',
    inputSchema: empty,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'claim_review_job',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description:
      'Claim the next authorized review job. Does not execute tools or switch the host model. Return evidence with report_review_result.',
    inputSchema: empty,
  },
  {
    name: 'report_review_result',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: 'Persist the evidence-backed outcome of a claimed job. Does not grant repair permissions.',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' }, result: { type: 'object' } },
      required: ['jobId', 'result'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_review_quota',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: 'Checkpoint a provider quota condition. An external runner is needed to wake a stopped harness.',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' }, retryAt: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_review_paused',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description: 'Pause or resume the review only when the user asks.',
    inputSchema: {
      type: 'object',
      properties: { paused: { type: 'boolean' } },
      required: ['paused'],
      additionalProperties: false,
    },
  },
];
function commitState(target, next) {
  for (const key of Object.keys(target)) if (!Object.hasOwn(next, key)) delete target[key];
  Object.assign(target, next);
}
export function createBridge({ state, save = async () => {}, now = () => Date.now() }) {
  function get_review_state() {
    return state;
  }
  async function claim_review_job() {
    const draft = structuredClone(state);
    const running = draft.status === 'active' ? draft.jobs.find(j => j.status === 'running') : null;
    const job = running || nextJob(draft, now());
    if (job && !running) claimJob(draft, job.id, now());
    await save(draft);
    commitState(state, draft);
    return {
      status: state.status,
      job: job || null,
      route: job?.selection || null,
      routingMode: 'advisory; host capabilities govern execution',
      finding: state.findings.find(f => f.id === job?.findingId) || null,
      context: reviewContext(state, job),
      decisions: reviewContext(state, job).decisions,
      retryAt: state.retryAt,
    };
  }
  async function report_review_result(args) {
    const draft = structuredClone(state);
    applyResult(draft, args.jobId, args.result, now());
    nextJob(draft, now());
    await save(draft);
    commitState(state, draft);
    return { status: state.status, phase: state.phase };
  }
  async function report_review_quota(args) {
    const draft = structuredClone(state);
    suspendForQuota(draft, args.jobId, { retryAt: args.retryAt }, now());
    await save(draft);
    commitState(state, draft);
    return { status: state.status, retryAt: state.retryAt };
  }
  async function set_review_paused(args) {
    if (typeof args.paused !== 'boolean') throw Error('paused must be boolean');
    const draft = structuredClone(state);
    if (args.paused) pauseRun(draft, now());
    else resumeRun(draft, now());
    await save(draft);
    commitState(state, draft);
    return { status: state.status };
  }
  return async function handle(message) {
    const respond = result => ({ jsonrpc: '2.0', id: message.id, result });
    if (message.id === undefined) return null;
    if (message.method === 'initialize')
      return respond({
        protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(
          message.params?.protocolVersion,
        )
          ? message.params.protocolVersion
          : '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'chalko', version: '1.0.2' },
        instructions: !state
          ? discovery
          : 'Use the authorized review scope. Finish discovery before repairs; gather evidence. Model routing is advisory in this bridge: it cannot switch the host model or wake a stopped host.',
      });
    if (message.method === 'ping') return respond({});
    if (message.method === 'tools/list') return respond({ tools: TOOLS });
    if (message.method !== 'tools/call')
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
    try {
      if (!state) throw Error(discovery);
      const { name, arguments: args = {} } = message.params || {};
      let value;
      switch (name) {
        case 'get_review_state':
          value = get_review_state();
          break;
        case 'claim_review_job':
          value = await claim_review_job();
          break;
        case 'report_review_result':
          value = await report_review_result(args);
          break;
        case 'report_review_quota':
          value = await report_review_quota(args);
          break;
        case 'set_review_paused':
          value = await set_review_paused(args);
          break;
        default:
          throw Error('Unknown review tool');
      }
      return respond({ content: [{ type: 'text', text: JSON.stringify(value) }] });
    } catch (e) {
      return respond({ content: [{ type: 'text', text: e.message }], isError: true });
    }
  };
}

async function serveStdio(handle) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let pending = Promise.resolve();
  lines.on('line', line => {
    pending = pending
      .then(async () => {
        let response;
        try {
          if (line.length > 1048576) throw Error('Oversized request');
          const m = JSON.parse(line);
          if (m.jsonrpc !== '2.0' || Array.isArray(m)) throw Error('Invalid request');
          response = await handle(m);
        } catch {
          response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON-RPC request' } };
        }
        if (response) process.stdout.write(JSON.stringify(response) + '\n');
      })
      .catch(() => process.stderr.write('MCP request failed\n'));
  });
  await new Promise(r => lines.on('close', r));
  await pending;
}
export function parseMcpArguments(args, { legacyDefaults = false } = {}) {
  const seen = new Set();
  let configPath, explicitState;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw Error('Duplicate MCP option ' + flag);
    seen.add(flag);
    if (flag === '--config' || flag === '--state') {
      const path = args[++i];
      if (!path?.trim() || path.startsWith('-')) throw Error(flag + ' requires a path');
      if (flag === '--config') configPath = path;
      else explicitState = path;
    } else if (flag !== '--allow-repair') throw Error('Unknown MCP option ' + flag);
  }
  const allowRepair = seen.has('--allow-repair');
  if (!legacyDefaults && !configPath && (explicitState || allowRepair))
    throw Error((explicitState ? '--state' : '--allow-repair') + ' requires --config');
  return { configPath, explicitState, allowRepair, legacyDefaults };
}

export async function runMcpServer({ configPath, explicitState, allowRepair, legacyDefaults }) {
  // Only the original script looks up implicit demo.config.json / harness.config.json.
  if (!configPath && !legacyDefaults) return serveStdio(createBridge({}));
  let source;
  try {
    source = await readFile(await resolveConfigPath(configPath), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' || configPath || explicitState || allowRepair) throw error;
    return serveStdio(createBridge({}));
  }
  let config;
  try {
    config = JSON.parse(source);
  } catch {
    throw Error('Invalid JSON in MCP review config');
  }
  if (config?.mode !== undefined && resolveRunMode(config.mode) !== 'adapter')
    throw Error('MCP bridge requires adapter mode');
  const { root, baseUrl } = config?.project ?? {};
  const url = typeof baseUrl === 'string' && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (typeof root !== 'string' || !root.trim() || !url || !['http:', 'https:'].includes(url.protocol))
    throw Error(
      'Configure a target project root and app URL in a project-specific review config. See docs/INTEGRATION.md.',
    );
  if (url.username || url.password) throw Error('Do not include credentials in the app URL.');
  // Reject configurations that would produce an unreadable checkpoint before taking a lock or migrating.
  const initial = createRun({ ...config, mode: 'adapter' });
  validateState(initial);
  const path = resolve(explicitState ?? '.chalko/mcp-review.json');
  const release = explicitState
    ? await ownCheckpoint(path)
    : await ownCheckpointMigrating(path, [resolve('.vyrun/mcp-review.json'), resolve('.harness/mcp-review.json')]);
  try {
    const previous = await loadState(path);
    if (previous) assertReviewScope(previous, { ...config, mode: 'adapter' });
    const state = previous || initial;
    state.policy.autoRepair = allowRepair;
    if (
      state.policy.autoRepair &&
      state.status === 'awaiting_decision' &&
      state.reasonKey === 'engine.repairUnauthorized'
    ) {
      state.status = 'active';
      state.reason = null;
      state.reasonKey = null;
    }
    await saveState(path, state);
    const handle = createBridge({ state, save: s => saveState(path, s) });
    await serveStdio(handle);
  } finally {
    await release();
  }
}
if (isDirectModule(import.meta.url))
  try {
    await runMcpServer(parseMcpArguments(process.argv.slice(2), { legacyDefaults: true }));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
