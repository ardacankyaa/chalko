import { link, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { ownCheckpoint } from './checkpoint-lock.mjs';
import { dirname, join } from 'node:path';
import { createRun, nextJob, recoverRun, pauseRun, resumeRun } from '../../src/engine.mjs';
import { assertReviewScope } from '../../src/integration.mjs';
import { createBridge } from '../mcp-server.mjs';
import { loadState, saveState } from '../runner.mjs';

const clone = v => JSON.parse(JSON.stringify(v));
const terminal = s => ['complete', 'partial', 'awaiting_decision', 'failed'].includes(s.status);
const toolValue = r => {
  if (r?.error || r?.result?.isError) throw Error(r.result?.content?.[0]?.text || 'Local MCP request failed');
  return JSON.parse(r.result.content[0].text);
};
const archiveIdentityMatches = (expected, actual) =>
  actual.isFile() &&
  actual.nlink === 1n &&
  actual.dev === expected.dev &&
  actual.ino === expected.ino &&
  actual.ctimeNs === expected.ctimeNs &&
  actual.mtimeNs === expected.mtimeNs &&
  actual.size === expected.size;

async function writeSyncedArchiveFile(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

async function publishArchiveCopy(archive, bytes, previous) {
  const temp = archive + '.' + randomUUID() + '.tmp';
  try {
    await writeSyncedArchiveFile(temp, bytes);
  } catch {
    return dirname(archive);
  }
  try {
    // Reserve the final name exclusively on filesystems without hard links. Only the complete,
    // synced file is renamed into place. A crash may leave the empty reservation to resume.
    let target = previous?.info;
    if (!target) {
      const reservation = await open(archive, 'wx', 0o600);
      try {
        target = await reservation.stat({ bigint: true });
      } finally {
        await reservation.close();
      }
    }
    if (previous) {
      // A matching prefix may have been written outside CHALKO. Save it before replacing it.
      try {
        await writeSyncedArchiveFile(archive + '.' + randomUUID() + '.interrupted', previous.bytes);
      } catch {
        return dirname(archive);
      }
    }
    if (!archiveIdentityMatches(target, await lstat(archive, { bigint: true }))) return archive;
    await rename(temp, archive);
    return null;
  } catch {
    return archive;
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

const archivePath = (checkpoint, runId) => join(dirname(checkpoint), 'runs', runId + '.json');
const validRunId = runId => /^run-[A-Za-z0-9-]+$/.test(runId);
const archiveProblem = path =>
  'The legacy review could not be archived. The saved review is preserved. Inspect ' + path;

// The checkpoint lock serializes publication and recovery. Only an invalid JSON file that exactly
// matches an initial segment of the original checkpoint can be repaired in place.
async function archiveLegacyCheckpoint(checkpoint, archive) {
  const folder = dirname(archive);
  try {
    await mkdir(folder, { recursive: true });
    if (!(await lstat(folder)).isDirectory()) return folder;
  } catch {
    return folder;
  }
  let bytes;
  try {
    if (!(await lstat(checkpoint)).isFile()) return checkpoint;
  } catch {
    return checkpoint;
  }
  try {
    await link(checkpoint, archive);
    return null;
  } catch {
    try {
      bytes = await readFile(checkpoint);
    } catch {
      return checkpoint;
    }
  }
  try {
    const existing = await lstat(archive, { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!existing) return await publishArchiveCopy(archive, bytes);
    if (!existing.isFile() || existing.size > BigInt(bytes.length)) return archive;
    const prior = await readFile(archive);
    if (prior.equals(bytes)) return null;
    if (
      existing.nlink !== 1n ||
      BigInt(prior.length) !== existing.size ||
      prior.length >= bytes.length ||
      !prior.equals(bytes.subarray(0, prior.length))
    )
      return archive;
    try {
      JSON.parse(prior.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return await publishArchiveCopy(archive, bytes, { info: existing, bytes: prior });
    }
    return archive;
  } catch {
    return archive;
  }
}

export async function createLocalController({ config, legacyConfig, checkpoint, inspector, now = () => Date.now() }) {
  const releaseLock = await ownCheckpoint(checkpoint),
    controllerId = randomUUID();
  let state,
    committed,
    armed = false,
    closed = false,
    busy = false,
    workerStatus = 'ready',
    workerError = null,
    workerErrorPath = null,
    legacyScope = false,
    timer = null,
    lease = null,
    revision = 0,
    pumping = Promise.resolve(),
    serial = Promise.resolve(),
    closing = null;
  const intent = checkpoint + '.control.json';
  const exclusive = fn => {
    const result = serial.then(fn);
    serial = result.catch(() => {});
    return result;
  };
  const persist = async (candidate = state) => {
    await saveState(checkpoint, candidate);
    state = candidate;
    committed = clone(candidate);
    revision++;
  };
  const saveIntent = () => saveState(intent, { armed });
  const archiveLegacy = async runId => {
    const blockedPath = await archiveLegacyCheckpoint(checkpoint, archivePath(checkpoint, runId));
    if (blockedPath) return blockedPath;
    return rm(intent, { force: true }).then(
      () => null,
      () => intent,
    );
  };
  try {
    state = await loadState(checkpoint);
    if (state) {
      try {
        assertReviewScope(state, config);
      } catch (error) {
        if (!legacyConfig) throw error;
        assertReviewScope(state, legacyConfig);
        legacyScope = true;
        if (state.status === 'complete' && validRunId(state.runId)) {
          workerErrorPath = await archiveLegacy(state.runId);
          if (workerErrorPath) {
            workerStatus = 'error';
            workerError = archiveProblem(workerErrorPath);
          } else {
            state = createRun({ ...config, mode: 'adapter' }, now());
            legacyScope = false;
          }
        }
      }
    } else state = createRun({ ...config, mode: 'adapter' });
    state.policy.autoRepair = config.policy?.autoRepair === true;
    if (
      state.policy.autoRepair &&
      state.reasonKey === 'engine.repairUnauthorized' &&
      state.status === 'awaiting_decision'
    ) {
      state.status = 'active';
      state.reason = null;
      state.reasonKey = null;
    }
    try {
      armed =
        JSON.parse(await readFile(intent, 'utf8')).armed === true && !terminal(state) && state.status !== 'paused';
    } catch {}
    if (legacyScope && terminal(state)) {
      // Keep the original bytes and any existing archive while the old run is only displayed.
      committed = clone(state);
      revision++;
    } else await persist();
  } catch (e) {
    await releaseLock();
    throw e;
  }
  const failure = (id, message) => ({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: message }], isError: true },
  });
  async function rpc(message, owner = 'harness') {
    return exclusive(async () => {
      if (closed) return failure(message?.id ?? null, 'Local controller is closed.');
      if (!message || typeof message !== 'object' || Array.isArray(message))
        return failure(null, 'Invalid local request.');
      const name = message.params?.name;
      if (message.method === 'tools/call') {
        if (name === 'claim_review_job' && owner !== 'browser' && (armed || busy))
          return failure(
            message.id,
            'Browser checks own this run. Pause them before claiming work from a coding harness.',
          );
        if (name === 'claim_review_job' && lease && lease.owner !== owner)
          return failure(message.id, 'Another inspector owns the in-flight job.');
        if (
          ['report_review_result', 'report_review_quota'].includes(name) &&
          (!lease || lease.owner !== owner || lease.jobId !== message.params?.arguments?.jobId)
        )
          return failure(message.id, 'This client does not own that job.');
      }
      // Failed validation or persistence must not leak tentative mutations to later requests.
      const candidate = clone(state);
      const result = await createBridge({ state: candidate, save: persist, now })(message);
      const succeeded = result?.result !== undefined && result.result?.isError !== true && !result?.error;
      if (name === 'claim_review_job' && succeeded) {
        const value = toolValue(result);
        if (value.job) lease = { owner, jobId: value.job.id };
      }
      if (['report_review_result', 'report_review_quota'].includes(name) && succeeded) lease = null;
      if (name === 'set_review_paused' && succeeded) {
        armed = false;
        clearTimeout(timer);
        workerStatus = message.params.arguments.paused ? 'paused' : 'needs_harness';
        await saveIntent();
      }
      return result;
    });
  }
  const call = async (name, args = {}) =>
    toolValue(
      await rpc({ jsonrpc: '2.0', id: now(), method: 'tools/call', params: { name, arguments: args } }, 'browser'),
    );
  function kick() {
    if (closed || busy || !armed) return;
    busy = true;
    pumping = pump()
      .catch(error => {
        workerError = 'Local worker stopped: ' + String(error.message).slice(0, 300);
        workerStatus = 'error';
        armed = false;
        clearTimeout(timer);
      })
      .finally(() => {
        busy = false;
        if (armed && !closed && state.status === 'active' && workerStatus !== 'needs_harness') queueMicrotask(kick);
      });
  }
  async function pump() {
    workerError = null;
    workerStatus = 'running';
    while (armed && !closed) {
      if (
        ['repair', 'verify'].includes(state.phase) ||
        state.jobs.some(j => j.kind === 'reconcile' && j.status === 'pending')
      ) {
        workerStatus = 'needs_harness';
        armed = false;
        await saveIntent();
        break;
      }
      let work;
      try {
        work = await call('claim_review_job');
      } catch (e) {
        workerError = e.message;
        workerStatus = 'error';
        armed = false;
        await saveIntent();
        break;
      }
      if (!work.job) {
        if (state.status === 'waiting_limit') {
          workerStatus = 'waiting_limit';
          const delay = Math.min(2147483000, Math.max(20, Date.parse(state.retryAt) - now()));
          clearTimeout(timer);
          timer = setTimeout(kick, delay);
          break;
        }
        armed = false;
        workerStatus = state.status === 'awaiting_decision' ? 'needs_harness' : state.status;
        await saveIntent();
        break;
      }
      try {
        const result = await inspector.inspect(work.job, work.context, work.finding);
        if (closed) break;
        if (result?.error?.code === 'quota_exceeded')
          await call('report_review_quota', { jobId: work.job.id, retryAt: result.error.retryAt });
        else await call('report_review_result', { jobId: work.job.id, result });
      } catch (e) {
        if (closed) break;
        try {
          await call('report_review_result', {
            jobId: work.job.id,
            result: { blocked: true, reason: 'Browser check failed: ' + String(e.message).slice(0, 500) },
          });
        } catch {}
        workerError = 'A browser check could not complete. Inspect blocked coverage.';
      }
    }
    if (!armed && state.status === 'paused') workerStatus = 'paused';
  }
  return {
    snapshot() {
      return {
        connected: !closed,
        controllerId,
        revision,
        state: clone(committed),
        worker: { status: workerStatus, active: busy, armed, error: workerError, errorPath: workerErrorPath },
        capabilities: { browserChecks: true, repairExecution: false, modelRouting: 'advisory' },
        project: clone(config.project),
      };
    },
    rpc,
    async release(owner) {
      await exclusive(async () => {
        if (closed) throw Error('Local controller is closed.');
        if (lease?.owner === owner) {
          const candidate = clone(state);
          recoverRun(candidate, now());
          await persist(candidate);
          lease = null;
        }
      });
    },
    activate() {
      if (armed) kick();
    },
    async action(command) {
      await exclusive(async () => {
        if (closed) throw Error('Local controller is closed.');
        const previousLease = lease;
        let candidate = clone(state);
        workerErrorPath = null;
        try {
          if (!['start', 'pause', 'resume'].includes(command)) throw Error('Unknown local command.');
          if (command === 'pause') {
            armed = false;
            clearTimeout(timer);
            pauseRun(candidate, now());
            workerStatus = 'paused';
            await persist(candidate);
            await saveIntent();
            return;
          }
          if (lease && lease.owner !== 'browser') {
            if (command === 'resume' && candidate.status === 'paused') {
              resumeRun(candidate, now());
              armed = false;
              workerStatus = 'needs_harness';
              await persist(candidate);
              await saveIntent();
              return;
            }
            throw Error('A coding harness owns the current job.');
          }
          // Resume edits the candidate, so it must be committed; otherwise the run stays paused.
          if (command === 'resume') {
            if (terminal(candidate)) throw Error('This review needs a new run or a coding-harness decision.');
            resumeRun(candidate, now());
            await persist(candidate);
          }
          if (command === 'start') {
            if (candidate.status === 'paused') throw Error('Use Resume for a paused review.');
            if (terminal(candidate)) {
              if (!validRunId(candidate.runId)) throw Error('Invalid checkpoint archive identity.');
              if (legacyScope) {
                workerErrorPath = await archiveLegacy(candidate.runId);
                if (workerErrorPath) throw Error(archiveProblem(workerErrorPath));
              } else await saveState(archivePath(checkpoint, candidate.runId), candidate);
              candidate = createRun({ ...config, mode: 'adapter' }, now());
              lease = null;
              await persist(candidate);
              legacyScope = false;
            }
          }
          armed = true;
          workerStatus = 'running';
          workerError = null;
          await saveIntent();
        } catch (error) {
          state = clone(committed);
          lease = previousLease;
          armed = false;
          clearTimeout(timer);
          workerStatus = 'error';
          workerError = 'Local control failed: ' + String(error.message).slice(0, 300);
          throw error;
        }
      });
      kick();
      return this.snapshot();
    },
    async settled() {
      await pumping;
      await serial;
    },
    close() {
      if (closing) return closing;
      closed = true;
      armed = false;
      clearTimeout(timer);
      workerStatus = 'closed';
      closing = (async () => {
        const results = await Promise.allSettled([Promise.resolve().then(() => inspector.close?.()), pumping, serial]);
        armed = false;
        workerStatus = 'closed';
        await releaseLock();
        const failed = results.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
      })();
      return closing;
    },
  };
}
