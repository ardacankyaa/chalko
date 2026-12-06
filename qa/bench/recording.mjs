import { readdir, readFile, writeFile, mkdir, lstat, appendFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaceFile } from '../../scripts/lib/atomic-replace.mjs';
import { ownCheckpoint } from '../../scripts/lib/checkpoint-lock.mjs';
import { digest } from './fixture.mjs';
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const EVENT_KINDS = new Set([
  'launch_attempt',
  'product_run_started',
  'provider_call',
  'interruption',
  'product_run_terminal',
]);
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const RELEASE_HASH_FIELDS = [
  'sourceRevision',
  'implementationArchiveHash',
  'compatibilityProtocol',
  'distArchiveHash',
  'manifestSha256',
];
const TARGET_HASH_FIELDS = ['oracleSha256', 'excludedOriginalStartupLogSha256'];
function assertSha256(value, field) {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) throw Error('Invalid SHA-256 hex digest for ' + field);
  return value.toLowerCase();
}
function normalizeHashFields(obj, fields, prefix) {
  const out = { ...obj };
  for (const field of fields) {
    if (out[field] !== undefined) out[field] = assertSha256(out[field], prefix + '.' + field);
  }
  return out;
}
function validatePlanMetadata(plan, { requirePilotHashes = true } = {}) {
  const isPilot = /pilot/i.test(String(plan.kind ?? ''));
  if (plan.chalkoReleaseCandidate !== undefined) {
    if (!isPlainObject(plan.chalkoReleaseCandidate)) throw Error('PLAN.json chalkoReleaseCandidate must be an object');
    if (isPilot && requirePilotHashes && plan.chalkoReleaseCandidate.sourceRevision === undefined)
      throw Error('Missing SHA-256 digest for chalkoReleaseCandidate.sourceRevision');
    normalizeHashFields(plan.chalkoReleaseCandidate, RELEASE_HASH_FIELDS, 'chalkoReleaseCandidate');
  } else if (isPilot && requirePilotHashes) {
    throw Error('Missing chalkoReleaseCandidate metadata for pilot plan');
  }
  if (plan.targetProject !== undefined) {
    if (!isPlainObject(plan.targetProject)) throw Error('PLAN.json targetProject must be an object');
    normalizeHashFields(plan.targetProject, TARGET_HASH_FIELDS, 'targetProject');
  }
  if (plan.acceptanceChecks !== undefined) {
    if (!isPlainObject(plan.acceptanceChecks)) throw Error('PLAN.json acceptanceChecks must be an object');
    if (plan.acceptanceChecks.frozenOracleSha256 !== undefined)
      assertSha256(plan.acceptanceChecks.frozenOracleSha256, 'acceptanceChecks.frozenOracleSha256');
  }
}
function bindOutcomeToPlan(outcome, plan) {
  const next = structuredClone(outcome);
  if (plan.kind !== undefined) {
    if (next.kind === undefined) next.kind = plan.kind;
    else if (next.kind !== plan.kind) throw Error('Outcome kind mismatch against PLAN.json');
  }
  if (plan.chalkoReleaseCandidate !== undefined) {
    const planRc = normalizeHashFields(plan.chalkoReleaseCandidate, RELEASE_HASH_FIELDS, 'PLAN chalkoReleaseCandidate');
    if (next.chalkoReleaseCandidate === undefined) {
      next.chalkoReleaseCandidate = structuredClone(planRc);
    } else {
      if (!isPlainObject(next.chalkoReleaseCandidate)) throw Error('Outcome chalkoReleaseCandidate must be an object');
      if (planRc.sourceRevision !== undefined && next.chalkoReleaseCandidate.sourceRevision === undefined)
        throw Error('Missing SHA-256 digest for chalkoReleaseCandidate.sourceRevision');
      const outRc = normalizeHashFields(next.chalkoReleaseCandidate, RELEASE_HASH_FIELDS, 'chalkoReleaseCandidate');
      if (planRc.commit !== undefined && outRc.commit !== undefined && outRc.commit !== planRc.commit)
        throw Error('Outcome chalkoReleaseCandidate.commit mismatch against PLAN.json');
      for (const field of RELEASE_HASH_FIELDS) {
        if (planRc[field] !== undefined && outRc[field] !== undefined && outRc[field] !== planRc[field])
          throw Error('Outcome chalkoReleaseCandidate.' + field + ' mismatch against PLAN.json');
      }
      next.chalkoReleaseCandidate = { ...structuredClone(planRc), ...outRc };
    }
  } else if (next.chalkoReleaseCandidate !== undefined) {
    if (!isPlainObject(next.chalkoReleaseCandidate)) throw Error('Outcome chalkoReleaseCandidate must be an object');
    next.chalkoReleaseCandidate = normalizeHashFields(
      next.chalkoReleaseCandidate,
      RELEASE_HASH_FIELDS,
      'chalkoReleaseCandidate',
    );
  }
  if (plan.targetProject !== undefined) {
    const planTp = normalizeHashFields(plan.targetProject, TARGET_HASH_FIELDS, 'PLAN targetProject');
    if (next.targetProject === undefined) {
      next.targetProject = structuredClone(planTp);
    } else {
      if (!isPlainObject(next.targetProject)) throw Error('Outcome targetProject must be an object');
      if (planTp.oracleSha256 !== undefined && next.targetProject.oracleSha256 === undefined)
        throw Error('Missing SHA-256 digest for targetProject.oracleSha256');
      const outTp = normalizeHashFields(next.targetProject, TARGET_HASH_FIELDS, 'targetProject');
      for (const field of TARGET_HASH_FIELDS) {
        if (planTp[field] !== undefined && outTp[field] !== undefined && outTp[field] !== planTp[field])
          throw Error('Outcome targetProject.' + field + ' mismatch against PLAN.json');
      }
      next.targetProject = { ...structuredClone(planTp), ...outTp };
    }
  } else if (next.targetProject !== undefined) {
    if (!isPlainObject(next.targetProject)) throw Error('Outcome targetProject must be an object');
    next.targetProject = normalizeHashFields(next.targetProject, TARGET_HASH_FIELDS, 'targetProject');
  }
  if (next.acceptanceChecks !== undefined) {
    if (!isPlainObject(next.acceptanceChecks)) throw Error('Outcome acceptanceChecks must be an object');
    if (next.acceptanceChecks.frozenOracleSha256 !== undefined) {
      const frozen = assertSha256(next.acceptanceChecks.frozenOracleSha256, 'acceptanceChecks.frozenOracleSha256');
      next.acceptanceChecks = { ...next.acceptanceChecks, frozenOracleSha256: frozen };
      const expectedOracle = plan.acceptanceChecks?.frozenOracleSha256 ?? plan.targetProject?.oracleSha256;
      if (expectedOracle !== undefined && frozen !== expectedOracle.toLowerCase())
        throw Error(
          'Outcome acceptanceChecks.frozenOracleSha256 mismatch against PLAN.json targetProject.oracleSha256',
        );
    }
  }
  return next;
}
async function readRegularJson(path, label) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
    throw Error(label + ' must be an unlinked regular file');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function writeExclusiveJson(path, value, label) {
  try {
    await writeFile(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw Error(label + ' already exists and cannot be overwritten');
    throw error;
  }
}
async function atomicJson(path, value) {
  const tmp = path + '.tmp-' + process.pid;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await replaceFile(tmp, path);
}
function planBudgetLimits(plan) {
  const maxAgentCalls = plan?.totalPlanBudget?.maxAgentCalls,
    maxTokens = plan?.totalPlanBudget?.maxTokens,
    maxRuns = plan?.totalPlanBudget?.maxRuns;
  if (!Number.isSafeInteger(maxAgentCalls) || maxAgentCalls < 1 || !Number.isSafeInteger(maxTokens) || maxTokens < 1)
    throw Error('Invalid PLAN.json totalPlanBudget');
  if (maxRuns !== undefined && (!Number.isSafeInteger(maxRuns) || maxRuns < 1))
    throw Error('Invalid PLAN.json totalPlanBudget.maxRuns');
  return { maxAgentCalls, maxTokens, maxRuns: maxRuns ?? null };
}
function initialDerivedState(plan) {
  const limits = planBudgetLimits(plan);
  return {
    schema: 1,
    planHash: plan.planHash,
    seq: 0,
    lastEventHash: null,
    launchAttempts: 0,
    providerCalls: 0,
    productRuns: 0,
    interruptionCount: 0,
    unresolvedInterruption: false,
    terminalOutcomeRecorded: false,
    terminalOutcomePath: null,
    budget: {
      maxAgentCalls: limits.maxAgentCalls,
      maxTokens: limits.maxTokens,
      spentCalls: 0,
      spentTokens: 0,
      unknownCalls: 0,
      remainingCalls: limits.maxAgentCalls,
      remainingTokens: limits.maxTokens,
    },
  };
}
function countersEqual(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  if (
    a.launchAttempts !== b.launchAttempts ||
    a.providerCalls !== b.providerCalls ||
    a.productRuns !== b.productRuns ||
    a.interruptionCount !== b.interruptionCount
  )
    return false;
  const ab = a.budget,
    bb = b.budget;
  if (!isPlainObject(ab) || !isPlainObject(bb)) return false;
  return [
    'maxAgentCalls',
    'maxTokens',
    'spentCalls',
    'spentTokens',
    'unknownCalls',
    'remainingCalls',
    'remainingTokens',
  ].every(k => ab[k] === bb[k]);
}
function statesEqual(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  return (
    a.schema === b.schema &&
    a.planHash === b.planHash &&
    a.seq === b.seq &&
    a.lastEventHash === b.lastEventHash &&
    a.unresolvedInterruption === b.unresolvedInterruption &&
    a.terminalOutcomeRecorded === b.terminalOutcomeRecorded &&
    a.terminalOutcomePath === b.terminalOutcomePath &&
    countersEqual(a, b)
  );
}
function deriveStateFromChain(plan, lines) {
  const limits = planBudgetLimits(plan);
  const cur = initialDerivedState(plan);
  const snapshots = [structuredClone(cur)];
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      throw Error('Corrupt JSON in ledger.jsonl at line ' + (i + 1));
    }
    if (
      !isPlainObject(entry) ||
      entry.schema !== 1 ||
      entry.seq !== i + 1 ||
      entry.planHash !== plan.planHash ||
      entry.prevHash !== cur.lastEventHash ||
      !EVENT_KINDS.has(entry.kind)
    ) {
      throw Error('Corrupt append-only ledger entry at seq ' + (i + 1));
    }
    if (cur.terminalOutcomeRecorded)
      throw Error('Ledger contains event after product_run_terminal at seq ' + entry.seq);
    if (entry.kind === 'launch_attempt') {
      const cleared =
        cur.unresolvedInterruption &&
        (entry.recoveryConfirmed === true ||
          (entry.recoveryConfirmed === undefined && entry.unresolvedInterruption === false));
      if (cur.unresolvedInterruption && !cleared)
        throw Error('Ledger launch_attempt at seq ' + entry.seq + ' violated unresolved interruption guard');
      if (cur.budget.unknownCalls > 0)
        throw Error('Ledger launch_attempt at seq ' + entry.seq + ' violated unknown usage guard');
      if (cur.budget.remainingCalls <= 0 || cur.budget.remainingTokens <= 0)
        throw Error('Ledger launch_attempt at seq ' + entry.seq + ' exceeded cumulative PLAN.json budget');
      cur.launchAttempts += 1;
      if (cleared) cur.unresolvedInterruption = false;
    } else if (entry.kind === 'product_run_started') {
      if (cur.unresolvedInterruption)
        throw Error('Ledger product_run_started at seq ' + entry.seq + ' violated unresolved interruption guard');
      if (cur.budget.unknownCalls > 0)
        throw Error('Ledger product_run_started at seq ' + entry.seq + ' violated unknown usage guard');
      if (cur.budget.remainingCalls <= 0 || cur.budget.remainingTokens <= 0)
        throw Error('Ledger product_run_started at seq ' + entry.seq + ' exceeded cumulative PLAN.json budget');
      if (limits.maxRuns !== null && cur.productRuns >= limits.maxRuns)
        throw Error('Ledger product_run_started at seq ' + entry.seq + ' exceeded PLAN.json maxRuns');
      cur.productRuns += 1;
    } else if (entry.kind === 'interruption') {
      cur.interruptionCount += 1;
      cur.unresolvedInterruption = true;
    } else if (entry.kind === 'provider_call') {
      const callsDelta = Number.isSafeInteger(entry.callsDelta)
        ? entry.callsDelta
        : Number.isSafeInteger(entry.budget?.spentCalls)
          ? entry.budget.spentCalls - cur.budget.spentCalls
          : -1;
      const tokensDelta = Number.isSafeInteger(entry.tokensDelta)
        ? entry.tokensDelta
        : Number.isSafeInteger(entry.budget?.spentTokens)
          ? entry.budget.spentTokens - cur.budget.spentTokens
          : -1;
      const unknownCallsDelta = Number.isSafeInteger(entry.unknownCallsDelta)
        ? entry.unknownCallsDelta
        : Number.isSafeInteger(entry.budget?.unknownCalls)
          ? entry.budget.unknownCalls - cur.budget.unknownCalls
          : -1;
      if (callsDelta < 0 || tokensDelta < 0 || unknownCallsDelta < 0)
        throw Error('Invalid provider_call deltas at seq ' + entry.seq);
      cur.providerCalls += callsDelta;
      cur.budget.spentCalls += callsDelta;
      cur.budget.spentTokens += tokensDelta;
      cur.budget.unknownCalls += unknownCallsDelta;
      cur.budget.remainingCalls = limits.maxAgentCalls - cur.budget.spentCalls;
      cur.budget.remainingTokens = limits.maxTokens - cur.budget.spentTokens;
    } else if (entry.kind === 'product_run_terminal') {
      cur.terminalOutcomeRecorded = true;
      cur.terminalOutcomePath = 'OUTCOME.json';
    }
    if (!countersEqual(entry, cur) || entry.unresolvedInterruption !== cur.unresolvedInterruption) {
      throw Error('Ledger event seq ' + entry.seq + ' counter/budget mismatch with immutable PLAN.json');
    }
    cur.seq = entry.seq;
    cur.lastEventHash = digest(entry);
    entries.push(entry);
    snapshots.push(structuredClone(cur));
  }
  return { derived: cur, snapshots, entries, limits };
}
async function inspectTerminalOutcomeFile(directory, plan) {
  const path = join(directory, 'OUTCOME.json');
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false };
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
    return { present: true, valid: false, reason: 'Terminal OUTCOME.json must be an unlinked regular file' };
  let record;
  try {
    record = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return { present: true, valid: false, reason: 'Terminal OUTCOME.json contains malformed JSON' };
  }
  if (!isPlainObject(record) || typeof record.outcomeHash !== 'string' || record.planHash !== plan.planHash) {
    return { present: true, valid: false, reason: 'Terminal OUTCOME.json missing outcomeHash or planHash mismatch' };
  }
  const { outcomeHash, ...core } = record;
  if (digest(core) !== outcomeHash)
    return { present: true, valid: false, reason: 'Terminal OUTCOME.json failed self-hash check' };
  const limits = planBudgetLimits(plan);
  if (isPlainObject(record.ledgerCounters)) {
    const b = record.ledgerCounters.budget;
    if (!isPlainObject(b) || b.maxAgentCalls !== limits.maxAgentCalls || b.maxTokens !== limits.maxTokens) {
      return {
        present: true,
        valid: false,
        reason: 'Terminal OUTCOME.json budget limits conflict with immutable PLAN.json',
      };
    }
  }
  return { present: true, valid: true, record };
}
async function readBlockRecord(directory) {
  const path = join(directory, 'ledger-block.json');
  try {
    return await readRegularJson(path, 'ledger-block.json');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
async function inspectLedgerState(directory, expectedPlanHash) {
  let block;
  try {
    block = await readBlockRecord(directory);
  } catch (error) {
    return { plan: null, blocked: true, blockReason: 'Corrupt ledger-block.json: ' + error.message };
  }
  if (block) return { plan: null, blocked: true, blockReason: block.reason || 'Ledger is blocked', block };
  let plan;
  try {
    plan = await verifyImmutablePlan(directory, expectedPlanHash);
  } catch (error) {
    return { plan: null, blocked: true, blockReason: 'Invalid or tampered PLAN.json: ' + error.message };
  }
  const logPath = join(directory, 'ledger.jsonl');
  let lines = [];
  try {
    const info = await lstat(logPath);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
      return { plan, blocked: true, blockReason: 'ledger.jsonl must be an unlinked regular file' };
    const raw = await readFile(logPath, 'utf8');
    lines = raw.split('\n').filter(Boolean);
  } catch (error) {
    if (error.code !== 'ENOENT')
      return { plan, blocked: true, blockReason: 'Unreadable ledger.jsonl: ' + error.message };
  }
  let chain;
  try {
    chain = deriveStateFromChain(plan, lines);
  } catch (error) {
    return { plan, blocked: true, blockReason: error.message };
  }
  const { derived, snapshots, entries, limits } = chain;
  let cache = null,
    cacheMissing = false;
  try {
    cache = await readRegularJson(join(directory, 'ledger-state.json'), 'ledger-state.json');
  } catch (error) {
    if (error.code === 'ENOENT') cacheMissing = true;
    else return { plan, blocked: true, blockReason: 'Corrupt ledger-state.json: ' + error.message };
  }
  let cacheStatus;
  if (cacheMissing) {
    if (lines.length === 0)
      return { plan, blocked: true, blockReason: 'Missing ledger-state.json with empty event chain' };
    cacheStatus = 'missing_cache';
  } else {
    const cacheMatchesDerived = statesEqual(cache, derived);
    const cacheMatchesPrefix =
      !cacheMatchesDerived &&
      Number.isSafeInteger(cache?.seq) &&
      cache.seq >= 0 &&
      cache.seq < derived.seq &&
      statesEqual(cache, snapshots[cache.seq]);
    if (!cacheMatchesDerived && !cacheMatchesPrefix) {
      return {
        plan,
        blocked: true,
        blockReason: 'ledger-state.json cache mismatch with immutable PLAN.json and verified event chain',
      };
    }
    cacheStatus = cacheMatchesDerived ? 'current' : 'stale_behind_chain';
  }
  const outcomeInfo = await inspectTerminalOutcomeFile(directory, plan);
  if (outcomeInfo.present && !outcomeInfo.valid) {
    return { plan, blocked: true, blockReason: outcomeInfo.reason };
  }
  if (!outcomeInfo.present && derived.terminalOutcomeRecorded) {
    return { plan, blocked: true, blockReason: 'Ledger records product_run_terminal but OUTCOME.json is missing' };
  }
  if (outcomeInfo.present && outcomeInfo.valid) {
    const terminalEntry = entries.find(e => e.kind === 'product_run_terminal');
    if (terminalEntry) {
      if (terminalEntry.detail?.outcomeHash && terminalEntry.detail.outcomeHash !== outcomeInfo.record.outcomeHash) {
        return {
          plan,
          blocked: true,
          blockReason: 'Terminal OUTCOME.json hash differs from recorded product_run_terminal event',
        };
      }
      return {
        plan,
        blocked: false,
        logPath,
        derived,
        limits,
        entries,
        cacheStatus,
        terminalStatus: 'sealed',
        outcomeRecord: outcomeInfo.record,
      };
    }
    const lc = outcomeInfo.record.ledgerCounters;
    if (lc && !countersEqual(lc, derived)) {
      return {
        plan,
        blocked: true,
        blockReason:
          'Existing OUTCOME.json ledgerCounters conflict with verified event chain; refusing overwrite or execution',
      };
    }
    return {
      plan,
      blocked: false,
      logPath,
      derived,
      limits,
      entries,
      cacheStatus,
      terminalStatus: 'pending_ledger_append',
      outcomeRecord: outcomeInfo.record,
    };
  }
  return {
    plan,
    blocked: false,
    logPath,
    derived,
    limits,
    entries,
    cacheStatus,
    terminalStatus: 'none',
    outcomeRecord: null,
  };
}
/** Archive exact whitelisted implementation/evaluator bytes before native work.
 * Only source paths qualify; no account configuration, runtime state or logs.
 */
export async function archiveImplementation(directory) {
  const files = [
    'qa/product-output.mjs',
    'scripts/runner.mjs',
    'scripts/chalko/windows-job.cs',
    'scripts/chalko.mjs',
    'scripts/lib/checkpoint-lock.mjs',
    'scripts/lib/atomic-replace.mjs',
    'skills/harness-review/SKILL.md',
    'package.json',
    'package-lock.json',
    'adapters/antigravity/bridge.py',
    'adapters/antigravity/file_scope.py',
    'adapters/antigravity/requirements.txt',
  ];
  for (const folder of ['scripts/chalko', 'qa/bench'])
    for (const entry of await readdir(join(sourceRoot, folder), { withFileTypes: true }))
      if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(folder + '/' + entry.name);
  const hashes = {};
  let bytes = 0;
  for (const file of files.sort()) {
    const content = await readFile(join(sourceRoot, file));
    bytes += content.length;
    if (content.length > 8 * 1024 * 1024 || bytes > 128 * 1024 * 1024)
      throw Error('Benchmark implementation archive exceeds bound');
    const target = join(directory, 'implementation-source', file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    hashes[file] = digest(content.toString('utf8'));
  }
  await writeFile(join(directory, 'implementation-source', 'hashes.json'), JSON.stringify(hashes, null, 2));
  return hashes;
}
/** Persist an immutable pre-call plan with exclusive creation and bind an append-only ledger. */
export async function createImmutablePlan(directory, planData) {
  if (
    !isPlainObject(planData) ||
    !Number.isSafeInteger(planData.totalPlanBudget?.maxAgentCalls) ||
    planData.totalPlanBudget.maxAgentCalls < 1 ||
    !Number.isSafeInteger(planData.totalPlanBudget?.maxTokens) ||
    planData.totalPlanBudget.maxTokens < 1
  )
    throw Error('Valid totalPlanBudget (maxAgentCalls, maxTokens) is required for an immutable plan');
  if (
    planData.totalPlanBudget.maxRuns !== undefined &&
    (!Number.isSafeInteger(planData.totalPlanBudget.maxRuns) || planData.totalPlanBudget.maxRuns < 1)
  )
    throw Error('Valid totalPlanBudget.maxRuns is required when provided');
  validatePlanMetadata(planData);
  await mkdir(directory, { recursive: true });
  const release = await ownCheckpoint(join(directory, 'ledger'));
  try {
    const core = structuredClone(planData);
    delete core.planHash;
    const planHash = digest(core),
      record = { ...core, planHash };
    await writeExclusiveJson(join(directory, 'PLAN.json'), record, 'Immutable PLAN.json');
    const state = initialDerivedState(record);
    await writeExclusiveJson(join(directory, 'ledger-state.json'), state, 'Immutable ledger-state.json');
    return { plan: record, planHash, ledgerState: state };
  } finally {
    await release();
  }
}
/** Verify PLAN.json is unlinked and matches both its internal self-hash and expected planHash. */
export async function verifyImmutablePlan(directory, expectedPlanHash) {
  const record = await readRegularJson(join(directory, 'PLAN.json'), 'PLAN.json');
  if (!isPlainObject(record) || typeof record.planHash !== 'string') throw Error('Invalid PLAN.json metadata');
  const { planHash, ...core } = record;
  if (digest(core) !== planHash) throw Error('PLAN.json failed self-hash check (plan was modified)');
  if (expectedPlanHash !== undefined && planHash !== expectedPlanHash)
    throw Error('PLAN.json hash differs from expected planHash');
  planBudgetLimits(record);
  validatePlanMetadata(record, { requirePilotHashes: false });
  return record;
}
/** Safely reconcile interrupted OUTCOME -> ledger -> state writes without invoking any provider
 * or deleting/rewriting historical records. Records a durable block when reconciliation is unsafe. */
export async function reconcileExperimentLedger(directory, { planHash } = {}) {
  const release = await ownCheckpoint(join(directory, 'ledger'));
  try {
    const state = await inspectLedgerState(directory, planHash);
    if (state.blocked) {
      if (!state.block) {
        const blockRecord = {
          schema: 1,
          at: new Date().toISOString(),
          planHash: state.plan?.planHash ?? planHash ?? 'unverified',
          kind: 'ledger_reconciliation_blocked',
          reason: state.blockReason,
        };
        await atomicJson(join(directory, 'ledger-block.json'), blockRecord);
        return {
          reconciled: false,
          blocked: true,
          alreadyBlocked: false,
          reason: state.blockReason,
          blockPath: 'ledger-block.json',
        };
      }
      return {
        reconciled: false,
        blocked: true,
        alreadyBlocked: true,
        reason: state.blockReason,
        blockPath: 'ledger-block.json',
      };
    }
    let reconciled = false;
    const derived = structuredClone(state.derived);
    if (state.terminalStatus === 'pending_ledger_append') {
      derived.terminalOutcomeRecorded = true;
      derived.terminalOutcomePath = 'OUTCOME.json';
      const entry = {
        schema: 1,
        seq: derived.seq + 1,
        at: new Date().toISOString(),
        kind: 'product_run_terminal',
        planHash: state.plan.planHash,
        prevHash: derived.lastEventHash,
        launchAttempts: derived.launchAttempts,
        providerCalls: derived.providerCalls,
        productRuns: derived.productRuns,
        interruptionCount: derived.interruptionCount,
        unresolvedInterruption: derived.unresolvedInterruption,
        budget: { ...derived.budget },
        detail: {
          outcomeHash: state.outcomeRecord.outcomeHash,
          passed: state.outcomeRecord.passed ?? null,
          reconciledFromExistingOutcome: true,
        },
      };
      await appendFile(state.logPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
      derived.seq = entry.seq;
      derived.lastEventHash = digest(entry);
      reconciled = true;
    }
    if (reconciled || state.cacheStatus !== 'current') {
      await atomicJson(join(directory, 'ledger-state.json'), derived);
      reconciled = true;
    }
    return {
      reconciled,
      alreadyConsistent: !reconciled,
      blocked: false,
      terminalOutcomeRecorded: derived.terminalOutcomeRecorded,
      ledgerState: derived,
    };
  } finally {
    await release();
  }
}
/** Append a sequential execution, interruption, or budget event while deriving counters/limits from PLAN.json + chain. */
export async function appendExperimentEvent(
  directory,
  {
    kind,
    planHash,
    recoveryConfirmed = false,
    callsDelta = 0,
    tokensDelta = 0,
    unknownCallsDelta = 0,
    detail = {},
  } = {},
) {
  if (!EVENT_KINDS.has(kind) || kind === 'product_run_terminal')
    throw Error('Invalid appendExperimentEvent kind: ' + String(kind));
  if (
    typeof recoveryConfirmed !== 'boolean' ||
    !Number.isSafeInteger(callsDelta) ||
    callsDelta < 0 ||
    !Number.isSafeInteger(tokensDelta) ||
    tokensDelta < 0 ||
    !Number.isSafeInteger(unknownCallsDelta) ||
    unknownCallsDelta < 0
  )
    throw Error('Invalid ledger usage/recovery parameters');
  const release = await ownCheckpoint(join(directory, 'ledger'));
  try {
    const inspected = await inspectLedgerState(directory, planHash);
    if (inspected.blocked) throw Error(inspected.blockReason);
    if (inspected.terminalStatus !== 'none')
      throw Error('Terminal outcome already recorded; immutable ledger rejects further events');
    if (inspected.cacheStatus !== 'current')
      throw Error('ledger-state.json is out of sync with event chain; run reconcileExperimentLedger first');
    const next = structuredClone(inspected.derived),
      limits = inspected.limits;
    if (kind === 'launch_attempt') {
      if (next.unresolvedInterruption && recoveryConfirmed !== true)
        throw Error('Unresolved process interruption blocks new launch until recovery is confirmed');
      if (next.budget.unknownCalls > 0) throw Error('Unknown prior usage blocks new launch attempt');
      if (next.budget.remainingCalls <= 0 || next.budget.remainingTokens <= 0)
        throw Error('Cumulative budget exhausted; interruption never resets budget');
      next.launchAttempts += 1;
      if (recoveryConfirmed) next.unresolvedInterruption = false;
    } else if (kind === 'product_run_started') {
      if (next.unresolvedInterruption)
        throw Error(
          'Unresolved process interruption blocks product run start until recovery is confirmed via launch_attempt',
        );
      if (next.budget.unknownCalls > 0) throw Error('Unknown prior usage blocks product run start');
      if (next.budget.remainingCalls <= 0 || next.budget.remainingTokens <= 0)
        throw Error('Cumulative budget exhausted; interruption never resets budget');
      if (limits.maxRuns !== null && next.productRuns >= limits.maxRuns)
        throw Error('Cumulative maxRuns reached in immutable PLAN.json');
      next.productRuns += 1;
    } else if (kind === 'interruption') {
      next.interruptionCount += 1;
      next.unresolvedInterruption = true;
    } else if (kind === 'provider_call') {
      next.providerCalls += callsDelta;
      next.budget.spentCalls += callsDelta;
      next.budget.spentTokens += tokensDelta;
      next.budget.unknownCalls += unknownCallsDelta;
      next.budget.remainingCalls = limits.maxAgentCalls - next.budget.spentCalls;
      next.budget.remainingTokens = limits.maxTokens - next.budget.spentTokens;
    }
    const entry = {
      schema: 1,
      seq: next.seq + 1,
      at: new Date().toISOString(),
      kind,
      planHash: next.planHash,
      prevHash: next.lastEventHash,
      ...(kind === 'launch_attempt' ? { recoveryConfirmed } : {}),
      ...(kind === 'provider_call' ? { callsDelta, tokensDelta, unknownCallsDelta } : {}),
      launchAttempts: next.launchAttempts,
      providerCalls: next.providerCalls,
      productRuns: next.productRuns,
      interruptionCount: next.interruptionCount,
      unresolvedInterruption: next.unresolvedInterruption,
      budget: { ...next.budget },
      detail,
    };
    await appendFile(inspected.logPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    next.seq = entry.seq;
    next.lastEventHash = digest(entry);
    await atomicJson(join(directory, 'ledger-state.json'), next);
    return { entry, ledgerState: next };
  } finally {
    await release();
  }
}
/** Persist terminal OUTCOME.json exactly once with exclusive creation, linked to immutable planHash and ledger. */
export async function writeTerminalOutcomeOnce(directory, outcome, { planHash } = {}) {
  if (!isPlainObject(outcome)) throw Error('Terminal outcome object is required');
  const release = await ownCheckpoint(join(directory, 'ledger'));
  try {
    const inspected = await inspectLedgerState(directory, planHash ?? outcome.planHash);
    if (inspected.blocked) throw Error(inspected.blockReason);
    if (outcome.planHash !== inspected.plan.planHash)
      throw Error('Outcome planHash does not match registered PLAN.json');
    if (inspected.terminalStatus !== 'none') throw Error('Terminal outcome already recorded and cannot be overwritten');
    if (inspected.cacheStatus !== 'current')
      throw Error('ledger-state.json is out of sync with event chain; run reconcileExperimentLedger first');
    const next = structuredClone(inspected.derived);
    const boundOutcome = bindOutcomeToPlan(outcome, inspected.plan);
    const core = {
      ...boundOutcome,
      ledgerCounters: {
        launchAttempts: next.launchAttempts,
        providerCalls: next.providerCalls,
        productRuns: next.productRuns,
        interruptionCount: next.interruptionCount,
        budget: { ...next.budget },
      },
    };
    delete core.outcomeHash;
    const record = { ...core, outcomeHash: digest(core) };
    await writeExclusiveJson(join(directory, 'OUTCOME.json'), record, 'Terminal OUTCOME.json');
    next.terminalOutcomeRecorded = true;
    next.terminalOutcomePath = 'OUTCOME.json';
    const entry = {
      schema: 1,
      seq: next.seq + 1,
      at: new Date().toISOString(),
      kind: 'product_run_terminal',
      planHash: next.planHash,
      prevHash: next.lastEventHash,
      launchAttempts: next.launchAttempts,
      providerCalls: next.providerCalls,
      productRuns: next.productRuns,
      interruptionCount: next.interruptionCount,
      unresolvedInterruption: next.unresolvedInterruption,
      budget: { ...next.budget },
      detail: { outcomeHash: record.outcomeHash, passed: record.passed ?? null },
    };
    await appendFile(inspected.logPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    next.seq = entry.seq;
    next.lastEventHash = digest(entry);
    await atomicJson(join(directory, 'ledger-state.json'), next);
    return { outcome: record, entry, ledgerState: next };
  } finally {
    await release();
  }
}
