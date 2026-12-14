// Minimal stdio MCP bridge: keeps review state; the connected harness performs work.
import './lib/legacy-env.mjs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { isDirectModule } from './lib/cli-entry.mjs';
import { readFile } from 'node:fs/promises';
import {
  createRun,
  nextJob,
  claimJob,
  applyResult,
  suspendForQuota,
  pauseRun,
  resumeRun,
  resolveRunMode,
} from '../src/engine.mjs';
import { reviewContext, assertReviewScope } from '../src/integration.mjs';
import { loadState, saveState, resolveConfigPath, pathOption, ownCheckpointMigrating } from './runner.mjs';
import { ownCheckpoint } from './lib/checkpoint-lock.mjs';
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
        serverInfo: { name: 'chalko', version: '1.0.0' },
        instructions:
          'Use the authorized review scope. Finish discovery before repairs; gather evidence. Model routing is advisory in this bridge: it cannot switch the host model or wake a stopped host.',
      });
    if (message.method === 'ping') return respond({});
    if (message.method === 'tools/list') return respond({ tools: TOOLS });
    if (message.method !== 'tools/call')
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
    try {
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
async function main() {
  const args = process.argv.slice(2);
  const config = JSON.parse(await readFile(await resolveConfigPath(pathOption(args, '--config')), 'utf8'));
  if (config.mode !== undefined && resolveRunMode(config.mode) !== 'adapter')
    throw Error('MCP bridge requires adapter mode');
  if (!config.project)
    throw Error(
      'Configure a target project root and app URL in a project-specific review config. See docs/INTEGRATION.md.',
    );
  const explicitState = pathOption(args, '--state');
  const path = resolve(explicitState ?? '.chalko/mcp-review.json');
  const release = explicitState
    ? await ownCheckpoint(path)
    : await ownCheckpointMigrating(path, [resolve('.vyrun/mcp-review.json'), resolve('.harness/mcp-review.json')]);
  try {
    const previous = await loadState(path);
    if (previous) assertReviewScope(previous, { ...config, mode: 'adapter' });
    const state =
      previous || createRun({ ...config, mode: 'adapter', policy: { ...config.policy, autoRepair: false } });
    state.policy.autoRepair = args.includes('--allow-repair');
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
  } finally {
    await release();
  }
}
if (isDirectModule(import.meta.url))
  main().catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
