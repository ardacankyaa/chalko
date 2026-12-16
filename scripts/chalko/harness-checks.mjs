import { fingerprint } from '../../src/project/repository.mjs';
import { hash, checkCwdMatches, checkJourneysMatch } from './evidence.mjs';
import {
  BASELINE_PROTOCOL,
  RED_BEFORE_GREEN_PREFIX,
  currentBaselineRecord,
  latestBaselineRecord,
  runBaselineRegression,
} from './regression-evidence.mjs';
import { recordFinding } from './metrics.mjs';
import { failedCheckDetail, failedCheckParts, failedCheckSummary, uiCheckFailureLocation } from './check-output.mjs';
import { readProductJourneys, productJourneysDigest } from './product-journeys.mjs';
import { readVisualCapture, capturePacketHashFromOutput } from './visual-phase.mjs';
import { isBuiltInJourneyCheck } from './contract-evidence.mjs';
import { isolatedRegression, REGRESSION_INVENTORY_CHECK } from './discovery.mjs';
import { event } from './task-events.mjs';
import { CAPTURE_CHECKS, userStopped, processRecoveryStopped, rememberProcessTermination } from './harness-policy.mjs';
import { sealed, validLog, evidenceSeal } from './harness-seals.mjs';
import { ownAddedRegressions } from './harness-repair-prompt.mjs';
import { checkedGate } from './harness-status.mjs';
import { saveTask, log } from './harness-checkpoint.mjs';

export async function checkAll(state, executeCheck, deadline, now = Date.now) {
  if (processRecoveryStopped(state)) return false;
  const tracksJourneys = state.manifest.checks.some(c => c.journeys === true);
  const capturePacket = (check, output) => {
    const tracksPacket = isBuiltInJourneyCheck(check) || CAPTURE_CHECKS.includes(check.id) || check.journeys === true;
    const digest = tracksPacket ? capturePacketHashFromOutput(output) : null;
    if (digest) return { capturePacketHash: digest };
    return isBuiltInJourneyCheck(check) || (state.manifest.visualReview && tracksPacket)
      ? { capturePacketHash: null }
      : {};
  };
  const recordCheckFailure = (check, result, logs, revision) => {
    const id = 'check:' + check.id;
    const isUiCheck = check.id === 'chalko:ui' || check.id === 'runtime-ui';
    const uiLoc = isUiCheck ? uiCheckFailureLocation(result.output, state.manifest.files) : null;
    const summary = failedCheckSummary(check.id, result.output);
    recordFinding(state, {
      id,
      title: 'Validation failed: ' + check.id,
      severity: 'high',
      path: uiLoc?.path || state.manifest.files.find(f => f.endsWith('package.json')) || state.manifest.files[0],
      line: 1,
      ...(uiLoc ? { location: uiLoc.location, viewports: uiLoc.viewports } : {}),
      ...(summary ? { summary } : {}),
      expected: 'Command exits successfully',
      actual: result.reason || 'Nonzero exit: ' + result.exitCode,
      detail: failedCheckDetail(result.output),
      failureParts: failedCheckParts(result.output),
      reproduction: [check.command.join(' ')],
      evidence: logs,
      status: 'open',
      jobId: id,
      revision,
    });
  };
  for (const check of state.manifest.checks.filter(c => c.required !== false)) {
    if (processRecoveryStopped(state)) return false;
    if (userStopped(state)) return false;
    if (now() >= deadline) {
      state.status = 'needs_review';
      state.stopReason = 'Wall time budget reached before required checks finished';
      await saveTask(state);
      return false;
    }
    const old = state.evidence.filter(e => e.checkId === check.id).at(-1);
    const cwd = check.cwd || state.root;
    // A copied checkpoint can rewrite paths in its records. The directory digest still identifies where this check ran.
    const cwdHash = hash(cwd);
    let reusable =
      !check.blockedReason &&
      old?.status === 'passed' &&
      old.revision === state.revision &&
      old.endRevision === state.revision &&
      checkJourneysMatch(check, old) &&
      checkCwdMatches(check, old, state.root) &&
      JSON.stringify(old.command) === JSON.stringify(check.command) &&
      (await validLog(state, old));
    if (processRecoveryStopped(state)) return false;
    if (!reusable && old?.status === 'passed' && old.revision === state.revision) {
      const seal = await evidenceSeal(state, old);
      if (seal !== 'valid') event(state, 'evidence-not-reused', { kind: 'check', id: check.id, seal });
    }
    // A packet that no longer matches the visual plan (another run rewrote it, or the planned views changed) re-runs the producer.
    if (reusable && ['runtime-ui', 'chalko:ui'].includes(check.id) && state.manifest.visualReview) {
      try {
        await readVisualCapture(state, state.manifest, r => validLog(state, r));
      } catch {
        reusable = false;
      }
    }
    if (processRecoveryStopped(state)) return false;
    if (reusable) {
      if (userStopped(state)) return false;
      const previousFailure = state.findings.find(f => f.id === 'check:' + check.id);
      if (previousFailure && previousFailure.status !== 'resolved') {
        previousFailure.status = 'resolved';
        await saveTask(state);
      }
      continue;
    }
    state.active = { kind: 'check', id: check.id };
    await saveTask(state);
    if (userStopped(state)) return false;
    const before = await fingerprint(state.root);
    if (userStopped(state)) return false;
    let journeysBefore = null;
    if (tracksJourneys) {
      try {
        journeysBefore = productJourneysDigest(await readProductJourneys(state.root));
      } catch (error) {
        state.active = null;
        state.status = 'blocked';
        state.stopReason = 'Validation discovery blocked: ' + error.message;
        state.gate = await checkedGate(state, state.revision, state.manifest);
        await saveTask(state);
        return false;
      }
    }
    const trusted = state.options.trustChecks && !check.blockedReason;
    const result = !trusted
      ? {
          command: check.command,
          status: 'blocked',
          exitCode: null,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          reason: check.blockedReason || 'Project commands require --trust-checks',
          output: '',
        }
      : await executeCheck({
          command: check.command,
          cwd,
          timeoutMs: Math.max(1, Math.min(state.options.timeoutMs, deadline - now())),
        });
    const terminationReceipt = rememberProcessTermination(state, result, { origin: 'check', checkId: check.id });
    if (terminationReceipt) await saveTask(state);
    let journeysAfter = null,
      journeyError = null;
    if (tracksJourneys) {
      try {
        journeysAfter = productJourneysDigest(await readProductJourneys(state.root));
      } catch (error) {
        journeyError = error;
      }
    }
    const after = await fingerprint(state.root),
      firstExecuted = await log(state, check.id, result);
    // A trusted capture producer reports the hash of its own packet bytes in its execution output.
    const packet = capturePacket(check, result.output);
    const canRerun =
      trusted &&
      check.id !== REGRESSION_INVENTORY_CHECK &&
      result.status === 'failed' &&
      !terminationReceipt &&
      !result.termination &&
      result.reason !== 'Command timeout' &&
      !userStopped(state) &&
      !journeyError &&
      before === after &&
      (!tracksJourneys || journeysBefore === journeysAfter);
    if (canRerun) {
      if (now() >= deadline) {
        const evidence = await sealed(state, {
          ...result,
          output: undefined,
          checkId: check.id,
          cwdHash,
          revision: before,
          endRevision: after,
          ...(check.journeys === true ? { journeysHash: journeysBefore, endJourneysHash: journeysAfter } : {}),
          ...packet,
          ...firstExecuted,
        });
        state.evidence.push(evidence);
        state.active = null;
        event(state, 'check-finished', { id: check.id, exitCode: result.exitCode });
        recordCheckFailure(check, result, [firstExecuted.log], before);
        state.status = 'needs_review';
        state.stopReason = 'Wall time budget reached before required check rerun finished';
        state.gate = await checkedGate(state, state.revision, state.manifest);
        await saveTask(state);
        return false;
      }
      const before2 = await fingerprint(state.root);
      if (userStopped(state)) {
        const evidence = await sealed(state, {
          ...result,
          output: undefined,
          checkId: check.id,
          cwdHash,
          revision: before,
          endRevision: after,
          ...(check.journeys === true ? { journeysHash: journeysBefore, endJourneysHash: journeysAfter } : {}),
          ...packet,
          ...firstExecuted,
        });
        state.evidence.push(evidence);
        state.active = null;
        event(state, 'check-finished', { id: check.id, exitCode: result.exitCode });
        await saveTask(state);
        return false;
      }
      if (before2 !== before) {
        const evidence = await sealed(state, {
          ...result,
          output: undefined,
          checkId: check.id,
          cwdHash,
          revision: before,
          endRevision: before2,
          ...(check.journeys === true ? { journeysHash: journeysBefore, endJourneysHash: journeysAfter } : {}),
          ...packet,
          ...firstExecuted,
        });
        state.evidence.push(evidence);
        state.active = null;
        event(state, 'check-finished', { id: check.id, exitCode: result.exitCode });
        state.status = 'blocked';
        state.stopReason = 'Validation changed source files: ' + check.id;
        state.gate = await checkedGate(state, state.revision, state.manifest);
        await saveTask(state);
        return false;
      }
      let journeysBefore2 = null;
      if (tracksJourneys) {
        try {
          journeysBefore2 = productJourneysDigest(await readProductJourneys(state.root));
        } catch (error) {
          const evidence = await sealed(state, {
            ...result,
            output: undefined,
            checkId: check.id,
            cwdHash,
            revision: before,
            endRevision: after,
            ...(check.journeys === true ? { journeysHash: journeysBefore, endJourneysHash: journeysAfter } : {}),
            ...packet,
            ...firstExecuted,
          });
          state.evidence.push(evidence);
          state.active = null;
          state.status = 'blocked';
          state.stopReason = 'Validation discovery blocked: ' + error.message;
          state.gate = await checkedGate(state, state.revision, state.manifest);
          await saveTask(state);
          return false;
        }
        if (journeysBefore2 !== journeysBefore) {
          const evidence = await sealed(state, {
            ...result,
            output: undefined,
            checkId: check.id,
            cwdHash,
            revision: before,
            endRevision: after,
            ...(check.journeys === true ? { journeysHash: journeysBefore, endJourneysHash: journeysBefore2 } : {}),
            ...packet,
            ...firstExecuted,
          });
          state.evidence.push(evidence);
          state.active = null;
          event(state, 'check-finished', { id: check.id, exitCode: result.exitCode });
          state.status = 'blocked';
          state.stopReason = 'Validation changed journey files: ' + check.id;
          state.gate = await checkedGate(state, state.revision, state.manifest);
          await saveTask(state);
          return false;
        }
      }
      const result2 = await executeCheck({
        command: check.command,
        cwd,
        timeoutMs: Math.max(1, Math.min(state.options.timeoutMs, deadline - now())),
      });
      const terminationReceipt2 = rememberProcessTermination(state, result2, { origin: 'check', checkId: check.id });
      if (terminationReceipt2) await saveTask(state);
      let journeysAfter2 = null,
        journeyError2 = null;
      if (tracksJourneys) {
        try {
          journeysAfter2 = productJourneysDigest(await readProductJourneys(state.root));
        } catch (error) {
          journeyError2 = error;
        }
      }
      const after2 = await fingerprint(state.root),
        secondExecuted = await log(state, check.id, result2);
      const packet2 = capturePacket(check, result2.output);
      const sourceChanged2 = before2 !== after2 || before !== before2;
      const journeyChanged2 =
        tracksJourneys && (journeysBefore2 !== journeysAfter2 || journeysBefore !== journeysBefore2);
      const initialFields = {
        attempts: 2,
        initialExitCode: result.exitCode,
        initialReason: result.reason ?? null,
        initialLog: firstExecuted.log,
        initialLogHash: firstExecuted.logHash,
      };
      const base2 = {
        ...result2,
        output: undefined,
        checkId: check.id,
        cwdHash,
        revision: before2,
        endRevision: after2,
        ...(check.journeys === true ? { journeysHash: journeysBefore2, endJourneysHash: journeysAfter2 } : {}),
        ...packet2,
        ...secondExecuted,
        ...initialFields,
      };
      const interrupted2 =
        !!terminationReceipt2 ||
        userStopped(state) ||
        !!journeyError2 ||
        sourceChanged2 ||
        journeyChanged2 ||
        result2.status === 'blocked';
      if (interrupted2) {
        const evidence = await sealed(state, { ...base2, flaky: false });
        state.evidence.push(evidence);
        state.active = null;
        event(state, 'check-finished', { id: check.id, exitCode: result2.exitCode, attempts: 2, flaky: false });
        if (terminationReceipt2) {
          Object.assign(terminationReceipt2, secondExecuted);
          processRecoveryStopped(state);
          await saveTask(state);
          return false;
        }
        if (userStopped(state)) {
          await saveTask(state);
          return false;
        }
        if (journeyError2) {
          state.status = 'blocked';
          state.stopReason = 'Validation discovery blocked: ' + journeyError2.message;
          state.gate = await checkedGate(state, state.revision, state.manifest);
          await saveTask(state);
          return false;
        }
        if (sourceChanged2 || journeyChanged2) {
          state.status = 'blocked';
          state.stopReason = 'Validation changed ' + (sourceChanged2 ? 'source' : 'journey') + ' files: ' + check.id;
          state.gate = await checkedGate(state, state.revision, state.manifest);
          await saveTask(state);
          return false;
        }
        state.status = 'blocked';
        state.stopReason = result2.reason || 'Validation blocked on rerun: ' + check.id;
        state.gate = await checkedGate(state, state.revision, state.manifest);
        await saveTask(state);
        return false;
      }
      if (result2.status === 'passed' && result2.exitCode === 0) {
        const evidence = await sealed(state, { ...base2, status: 'flaky', flaky: true, exitCode: 0 });
        state.evidence.push(evidence);
        state.active = null;
        event(state, 'check-finished', {
          id: check.id,
          exitCode: 0,
          attempts: 2,
          flaky: true,
          initialExitCode: result.exitCode,
        });
        await saveTask(state);
        continue;
      }
      const evidence = await sealed(state, { ...base2, status: 'failed', flaky: false });
      state.evidence.push(evidence);
      state.active = null;
      event(state, 'check-finished', { id: check.id, exitCode: result2.exitCode, attempts: 2, flaky: false });
      recordCheckFailure(check, result2, [secondExecuted.log, firstExecuted.log], before2);
      await saveTask(state);
      continue;
    }
    const evidence = await sealed(state, {
      ...result,
      output: undefined,
      checkId: check.id,
      cwdHash,
      revision: before,
      endRevision: after,
      ...(check.journeys === true ? { journeysHash: journeysBefore, endJourneysHash: journeysAfter } : {}),
      ...packet,
      ...firstExecuted,
    });
    state.evidence.push(evidence);
    state.active = null;
    event(state, 'check-finished', { id: check.id, exitCode: result.exitCode });
    if (terminationReceipt) {
      Object.assign(terminationReceipt, firstExecuted);
      processRecoveryStopped(state);
      await saveTask(state);
      return false;
    }
    if (userStopped(state)) {
      await saveTask(state);
      return false;
    }
    if (journeyError) {
      state.status = 'blocked';
      state.stopReason = 'Validation discovery blocked: ' + journeyError.message;
      state.gate = await checkedGate(state, state.revision, state.manifest);
      await saveTask(state);
      return false;
    }
    if (before !== after || (tracksJourneys && journeysBefore !== journeysAfter)) {
      state.status = 'blocked';
      state.stopReason = 'Validation changed ' + (before !== after ? 'source' : 'journey') + ' files: ' + check.id;
      state.gate = await checkedGate(state, state.revision, state.manifest);
      await saveTask(state);
      return false;
    }
    const id = 'check:' + check.id,
      existing = state.findings.find(f => f.id === id);
    if (result.status === 'failed') recordCheckFailure(check, result, [firstExecuted.log], before);
    else if (result.status === 'passed' && result.exitCode === 0 && existing) existing.status = 'resolved';
    if (check.id === REGRESSION_INVENTORY_CHECK) {
      state.status = 'blocked';
      state.stopReason = check.blockedReason;
      state.gate = await checkedGate(state, state.revision, state.manifest);
      await saveTask(state);
      return false;
    }
    await saveTask(state);
  }
  return true;
}
export async function redUnchecked(state, baselineAttempts) {
  const out = [];
  for (const path of ownAddedRegressions(state, state.manifest.files.filter(isolatedRegression))) {
    if (baselineAttempts.get(path) === state.manifest.fileHashes?.[path]) continue;
    const record = await currentBaselineRecord(state, path, state.manifest, evidenceSeal);
    if (
      !record ||
      ['error', 'unavailable'].includes(record.status) ||
      (record.status === 'failed_before' && !(await validLog(state, record)))
    )
      out.push(path);
  }
  return out;
}
export async function redBeforeGreen(
  state,
  executeCheck,
  tests,
  deadline,
  now,
  baselineAttempts,
  { evidence = false } = {},
) {
  for (const path of tests) {
    if (processRecoveryStopped(state) || userStopped(state)) return;
    const testHash = state.manifest.fileHashes?.[path];
    baselineAttempts.set(path, testHash);
    const prior = latestBaselineRecord(state, path);
    const evidenceOnly = evidence || (prior?.status === 'evidence' && (await evidenceSeal(state, prior)) === 'valid');
    const { status, reason, result } = evidenceOnly
      ? { status: 'evidence' }
      : await runBaselineRegression(state, path, executeCheck, deadline, now);
    const checkId = RED_BEFORE_GREEN_PREFIX + path,
      execution = result && (await log(state, checkId, result));
    if (result) {
      const receipt = rememberProcessTermination(state, result, { origin: 'check', checkId });
      if (receipt) Object.assign(receipt, execution);
    }
    state.evidence.push(
      await sealed(state, {
        checkId,
        kind: 'red-before-green',
        path,
        testHash: testHash ?? null,
        status,
        baselineProtocol: BASELINE_PROTOCOL,
        defectRevision: state.firstCheckpoint?.revision ?? null,
        at: new Date().toISOString(),
        ...execution,
        ...(reason ? { reason } : {}),
      }),
    );
    event(state, 'red-before-green', { path, status });
  }
}
export async function redStrengthenBatch(state) {
  const batch = [];
  for (const path of ownAddedRegressions(state, state.manifest.files.filter(isolatedRegression))) {
    if (batch.length >= 8) break;
    if ((state.redStrengthen?.[path] ?? 0) >= 1) continue;
    const record = await currentBaselineRecord(state, path, state.manifest, evidenceSeal);
    if (record?.status !== 'passed_before') continue;
    batch.push({
      id: RED_BEFORE_GREEN_PREFIX + path,
      origin: 'red-before-green',
      testPath: path,
      title: 'Make the added regression test ' + path + ' fail on the code before the fix',
      severity: 'medium',
      path,
      line: 1,
      expected:
        "The test fails on the code before this task's repairs (revision " +
        String(state.firstCheckpoint?.revision).slice(0, 12) +
        ') and passes on the fixed code',
      actual: 'It passed on the code before the repairs, so it does not show that a repair fixed anything',
      reproduction: ['Run ' + path + ' against the snapshot of the code before the repairs'],
      evidence: [path + ':1'],
      status: 'open',
      revision: state.revision,
    });
  }
  return batch;
}
export const RED_STRENGTHEN_NOTE =
  "\nRegression test strengthening: each test listed above passed on the code before this task's repairs, so it does not show the fix. Change only those test files so each one exercises the behavior the repair fixed: it must fail on the old code and pass on the current code. Do not change product code in this round.";
