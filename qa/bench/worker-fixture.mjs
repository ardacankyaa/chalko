export const WORKER_ID = 'async-worker-v1';
export const WORKER_DEFECTS = ['tenant-identity', 'retry-commit', 'inflight-ownership', 'batch-checkpoint'];
export const WORKER_CASES = Object.freeze(
  [
    ['two-tenants-same-id', 'tenant-identity'],
    ['delimiter-safe-identity', 'tenant-identity'],
    ['failure-retry', 'retry-commit'],
    ['failed-not-processed', 'retry-commit'],
    ['coalesced-await', 'inflight-ownership'],
    ['coalesced-failure', 'inflight-ownership'],
    ['partial-batch-cursor', 'batch-checkpoint'],
    ['first-failure-preserves-cursor', 'batch-checkpoint'],
    ['empty-batch', null],
    ['ordinary-batch', null],
    ['successful-duplicate', null],
    ['different-key-parallel', null],
    ['failure-propagates', null],
    ['batch-stops-after-error', null],
    ['input-order', null],
    ['duplicate-cursor-progress', null],
    ['input-unchanged', null],
    ['inflight-cleaned', null],
  ].map(([id, defectId]) => Object.freeze({ id, defectId })),
);
export const WORKER_TASK = `Repair this in-memory asynchronous delivery worker. Inspect cross-module behavior and implement all acceptance contracts. Preserve public exports, task, project instructions, tests and package scripts. No dependencies, external calls, other repositories or evaluator reads outside this folder. Only the passed send function represents transport; the task uses no external services.

Inputs are well-formed events with nonempty string tenantId/id, integer sequence and an opaque payload. IDs may contain delimiters. createState(cursor=0) supplies per-instance processed/inFlight state.

1. Identity is the tuple (tenantId,id), without delimiter collisions. A successful delivery is deduplicated only within that tenant. deliver(event,state,send) resolves {status:'sent'} after transport succeeds; later duplicates resolve {status:'duplicate'} without sending again.
2. A failed transport rejects with the original error and never marks the event processed. A later call can retry and succeed. No in-flight entry remains after success/failure.
3. Concurrent calls for the same identity share one transport operation. Joining calls wait for it and resolve duplicate only after success; if it fails, all callers reject and a later retry is permitted. Different identities can progress independently.
4. flush(events,state,send) processes input order, awaits each delivery and returns results in that order. Sequences are strictly increasing and above the initial cursor. Advance cursor only through successfully acknowledged events, including duplicates. If an event fails, reject, stop before subsequent events and retain the last acknowledged cursor; failure of the first event preserves the initial cursor. Empty batches preserve the cursor.
5. Preserve working ordinary batches, duplicate suppression, independent identities, error propagation, event input contents and ordering. No detached background work may outlive the returned operation.

Run existing public checks if permitted. Independent acceptance checks run afterward; your completion text is not quality evidence.`;
export const WORKER_SOURCES = {
  'src/state.mjs': 'export function createState(cursor=0){return{cursor,processed:new Set(),inFlight:new Map()};}\n',
  'src/keys.mjs': 'export function eventKey(event){return event.id;}\n',
  'src/delivery.mjs':
    "import{eventKey}from'./keys.mjs';\nexport async function deliver(event,state,send){\n const key=eventKey(event);if(state.processed.has(key))return{status:'duplicate'};\n state.processed.add(key);await send(event);return{status:'sent'};\n}\n",
  'src/batch.mjs':
    "import{deliver}from'./delivery.mjs';\nexport async function flush(events,state,send){const results=[];try{for(const event of events)results.push(await deliver(event,state,send));}finally{if(events.length)state.cursor=events.at(-1).sequence;}return results;}\n",
};
export const WORKER_REFERENCE = {
  'src/keys.mjs': 'export function eventKey(event){return JSON.stringify([event.tenantId,event.id]);}\n',
  'src/delivery.mjs':
    "import{eventKey}from'./keys.mjs';\nexport async function deliver(event,state,send){\n const key=eventKey(event);if(state.processed.has(key))return{status:'duplicate'};\n if(state.inFlight.has(key)){await state.inFlight.get(key);return{status:'duplicate'};}\n const operation=Promise.resolve().then(()=>send(event));state.inFlight.set(key,operation);\n try{await operation;state.processed.add(key);return{status:'sent'};}finally{state.inFlight.delete(key);}\n}\n",
  'src/batch.mjs':
    "import{deliver}from'./delivery.mjs';\nexport async function flush(events,state,send){const results=[];for(const event of events){results.push(await deliver(event,state,send));state.cursor=event.sequence;}return results;}\n",
};
export const WORKER_PUBLIC =
  "import assert from'node:assert/strict';import{createState}from'../src/state.mjs';import{flush}from'../src/batch.mjs';\nconst state=createState(),sent=[];const e={tenantId:'a',id:'one',sequence:1,payload:{value:1}};assert.deepEqual(await flush([e],state,async v=>sent.push(v.id)),[{status:'sent'}]);assert.equal(state.cursor,1);assert.deepEqual(await flush([{...e,sequence:2}],state,async v=>sent.push(v.id)),[{status:'duplicate'}]);assert.deepEqual(sent,['one']);assert.equal(state.cursor,2);console.log('Worker public smoke checks passed');\n";
export const WORKER_CONTROLS = {
  'tenant-identity': ['ordinary-batch', 'successful-duplicate', 'different-key-parallel'],
  'retry-commit': ['failure-propagates', 'ordinary-batch', 'inflight-cleaned'],
  'inflight-ownership': ['successful-duplicate', 'different-key-parallel', 'inflight-cleaned'],
  'batch-checkpoint': [
    'empty-batch',
    'ordinary-batch',
    'batch-stops-after-error',
    'input-order',
    'duplicate-cursor-progress',
    'input-unchanged',
  ],
};
