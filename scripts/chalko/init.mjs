import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { discover } from './discovery.mjs';
import { hash, checkCwdMatches, checkJourneysMatch } from './evidence.mjs';
import { loadEvidenceKey, taskSealStatus, SEAL_LIMIT } from './evidence-seal.mjs';
import { readTaskSnapshot } from './harness.mjs';
import { interruptionUnresolved, supervisorRecoveryBlock } from './process-recovery.mjs';
import { productJourneyEvidence, readProductJourneys } from './product-journeys.mjs';
import { privateDirectory } from './state-directory.mjs';
import { MAX_CAPTURE_PACKET_BYTES } from './visual-phase.mjs';

const USAGE = 'Usage: chalko init [folder] [--write] [--json]';
const MAX_LOG_BYTES = 1048576;
const MAX_CAPTURE_PNG_BYTES = 4 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

export function parseInitArguments(args) {
  let folder = null;
  const flags = new Set();
  for (const arg of args) {
    if (['--write', '--json'].includes(arg) && !flags.has(arg)) flags.add(arg);
    else if (!arg.startsWith('-') && folder === null) folder = arg;
    else throw Error(USAGE);
  }
  return { command: 'init', root: resolve(folder ?? '.'), write: flags.has('--write'), json: flags.has('--json') };
}

function hasRootGoTests(files) {
  const paths = new Set(files);
  if (!paths.has('go.mod')) return false;
  return files.some(file => {
    if (!file.endsWith('_test.go')) return false;
    const directories = file.split('/').slice(0, -1);
    return directories.every(
      (directory, index) =>
        !/^[._]/.test(directory) &&
        !['testdata', 'vendor'].includes(directory) &&
        !paths.has(directories.slice(0, index + 1).join('/') + '/go.mod'),
    );
  });
}

function suggestChecks(files) {
  const checks = [];
  const fileSet = new Set(files);
  if (
    files.some(file => ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini'].includes(file)) &&
    files.some(file => /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(file))
  ) {
    checks.push({ id: 'pytest', command: ['python', '-m', 'pytest'] });
  }
  if (hasRootGoTests(files)) {
    checks.push({ id: 'go-test', command: ['go', 'test', './...'] });
  }
  if (fileSet.has('Cargo.toml') && files.some(file => file.endsWith('.rs'))) {
    checks.push({ id: 'cargo-test', command: ['cargo', 'test', '--offline'] });
  }
  if (fileSet.has('ruff.toml') || fileSet.has('.ruff.toml')) {
    checks.push({ id: 'ruff', command: ['ruff', 'check', '.'] });
  }
  if (fileSet.has('.gitleaks.toml')) {
    checks.push({ id: 'gitleaks', command: ['gitleaks', 'detect', '--no-git', '--redact'] });
  }
  if (fileSet.has('.semgrep.yml') || fileSet.has('.semgrep.yaml')) {
    checks.push({
      id: 'semgrep',
      command: [
        'semgrep',
        'scan',
        '--config',
        fileSet.has('.semgrep.yml') ? '.semgrep.yml' : '.semgrep.yaml',
        '--error',
      ],
    });
  }
  if (fileSet.has('Cargo.toml') && (fileSet.has('clippy.toml') || fileSet.has('.clippy.toml'))) {
    checks.push({
      id: 'cargo-clippy',
      command: ['cargo', 'clippy', '--offline', '--all-targets', '--', '-D', 'warnings'],
    });
  }
  return checks;
}

async function readSafeProjectFile(root, relPath, prefix, maxBytes) {
  if (
    typeof relPath !== 'string' ||
    !relPath.startsWith(prefix) ||
    relPath.includes('\\') ||
    /[\0\r\n]/.test(relPath)
  ) {
    return { ok: false, reason: 'Record path is outside ' + prefix };
  }
  let current = root;
  for (const segment of relPath.split('/')) {
    if (!segment || segment === '.' || segment === '..')
      return { ok: false, reason: 'Record path contains invalid segments' };
    current = join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info || info.isSymbolicLink())
      return { ok: false, reason: 'Record path is missing or traverses a symbolic link' };
  }
  const base = resolve(root, prefix.replace(/\/$/, '')),
    target = resolve(root, relPath);
  const rel = relative(base, target);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    return { ok: false, reason: 'Record path escaped ' + prefix };
  const info = await lstat(target).catch(() => null);
  if (!info || !info.isFile() || info.nlink !== 1 || info.size > maxBytes)
    return { ok: false, reason: 'Record is not a bounded regular file' };
  const realFile = await realpath(target).catch(() => null);
  if (!realFile || realFile !== target) return { ok: false, reason: 'Record real path escaped ' + prefix };
  const bytes = await readFile(realFile);
  if (bytes.length > maxBytes) return { ok: false, reason: 'Record exceeds size limit' };
  return { ok: true, bytes };
}

async function readSafeProjectJson(root, relPath, prefix, maxBytes) {
  const res = await readSafeProjectFile(root, relPath, prefix, maxBytes);
  if (!res.ok) return res;
  const text = res.bytes.toString('utf8');
  try {
    return { ok: true, text, bytes: res.bytes, parsed: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'Record is not valid JSON' };
  }
}

function isTerminationAcknowledged(snapshot, record, receiptPath, dispatchId) {
  const matches = p =>
    p?.log === record.log &&
    p.logHash === record.logHash &&
    (p.receiptPath ?? 'termination') === receiptPath &&
    (dispatchId === null || (p.dispatchId ?? null) === dispatchId);
  const episodes = [snapshot?.interruption, ...(snapshot?.interruptionHistory ?? [])];
  return episodes.some(
    e =>
      Number.isFinite(Date.parse(e?.reconciledAt)) &&
      !interruptionUnresolved(e) &&
      Array.isArray(e.processes) &&
      e.processes.some(matches),
  );
}

async function inspectSavedLogTree(root, snapshot, record, seen = new Set(), depth = 0) {
  const key = String(record?.log ?? '') + '|' + String(record?.logHash ?? '');
  if (depth > 8 || seen.has(key)) return { verified: false, reason: 'Execution log depth or cycle limit exceeded.' };
  if (!record?.log || !SHA256.test(record.logHash ?? ''))
    return { verified: false, reason: 'Execution log reference or hash is missing.' };
  const res = await readSafeProjectJson(root, record.log, '.chalko/logs/', MAX_LOG_BYTES);
  if (!res.ok) return { verified: false, reason: res.reason + '.' };
  if (hash(res.text) !== record.logHash)
    return { verified: false, reason: 'Execution log hash does not match saved checkpoint.' };
  seen.add(key);
  try {
    const checkNode = async (raw, receiptPath) => {
      if (!raw || typeof raw !== 'object') return { verified: true, reason: null };
      if (raw.termination && raw.termination.confirmed !== true) {
        const dispatchId = raw.invocation?.id ?? record.dispatchId ?? null;
        if (!isTerminationAcknowledged(snapshot, record, receiptPath + 'termination', dispatchId)) {
          return { verified: false, reason: 'Execution log records unconfirmed process termination.' };
        }
      }
      for (const field of ['groups', 'orchestrator']) {
        if (Array.isArray(raw[field])) {
          for (const [index, part] of raw[field].entries()) {
            const inner = await checkNode(part, receiptPath + field + '/' + index + '/');
            if (!inner.verified) return inner;
            if (part?.log && part.logHash) {
              const sub = await inspectSavedLogTree(root, snapshot, part, seen, depth + 1);
              if (!sub.verified) return sub;
            }
          }
        }
      }
      return { verified: true, reason: null };
    };
    return await checkNode(res.parsed, '');
  } finally {
    seen.delete(key);
  }
}

async function savedLogsUnconfirmedReason(root, snapshot) {
  if (!snapshot) return null;
  const records = [
    ...(snapshot.evidence ?? []),
    ...(snapshot.reviews ?? []),
    ...(snapshot.repairs ?? []),
    ...(snapshot.visualReviews ?? []),
    ...(snapshot.visualDiagnoses ?? []),
    ...(snapshot.reviewJobs ?? []).map(j => j.completedLog),
    ...Object.values(snapshot.visualGroupProgress?.done ?? {}),
    ...[snapshot.interruption, ...(snapshot.interruptionHistory ?? [])].flatMap(e =>
      Array.isArray(e?.processes) ? e.processes : [],
    ),
    ...(snapshot.findings ?? []).flatMap(f => [
      { log: f.diagnosisLog, logHash: f.diagnosisLogHash },
      { log: f.visualLog, logHash: f.visualLogHash },
    ]),
  ];
  const seenKeys = new Set();
  for (const record of records) {
    if (!record?.log || !record.logHash) continue;
    const key = record.log + '|' + record.logHash;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const check = await inspectSavedLogTree(root, snapshot, record);
    if (!check.verified && /unconfirmed process termination/i.test(check.reason)) return check.reason;
  }
  return null;
}

async function evaluateCheckRow(
  root,
  check,
  manifest,
  snapshot,
  checkpointStatus,
  checkpointWarning,
  recoveryBlockReason,
) {
  const base = {
    goal: check.id + ' succeeds on the selected revision',
    source: 'check',
    checkId: check.id,
    command: check.command,
    cwd: check.cwd,
    packageDir: check.packageDir ?? '',
    scope: check.scope ?? (check.packageDir || '(root)'),
    ...(check.dedupedFrom?.length
      ? { dedupedFrom: check.dedupedFrom.map(d => ({ id: d.id, packageDir: d.packageDir ?? '', reason: d.reason })) }
      : {}),
    required: check.required !== false,
  };
  if (check.blockedReason) return { ...base, status: 'blocked', reason: check.blockedReason, evidence: null };
  if (checkpointStatus === 'unreadable')
    return {
      ...base,
      status: 'unverified_evidence',
      reason: 'Saved checkpoint is unreadable: ' + checkpointWarning,
      evidence: null,
    };
  const record = snapshot?.evidence?.filter(e => e?.checkId === check.id).at(-1) ?? null;
  if (!record) return { ...base, status: 'registered_not_run', reason: null, evidence: null };
  const logCheck = await inspectSavedLogTree(root, snapshot, record);
  // F1: the log hash is agent-writable; only a record sealed with the owner evidence key counts. Read-only: no key is created.
  const seal = taskSealStatus(await loadEvidenceKey(root, { refresh: true }).catch(() => null), snapshot, record);
  const commandMatches = JSON.stringify(record.command) === JSON.stringify(check.command);
  const started = Date.parse(record.startedAt),
    finished = Date.parse(record.finishedAt);
  const timestampsValid = Number.isFinite(started) && Number.isFinite(finished) && started <= finished;
  const policyChanged = Boolean(snapshot.manifest?.policyHash && snapshot.manifest.policyHash !== manifest.policyHash);
  const revisionMatches = record.revision === manifest.revision && record.endRevision === manifest.revision;
  const journeysMatches = checkJourneysMatch(check, record);
  const evidence = {
    checkId: record.checkId,
    status: record.status ?? null,
    exitCode: Number.isSafeInteger(record.exitCode) ? record.exitCode : null,
    revision: record.revision ?? null,
    endRevision: record.endRevision ?? null,
    currentRevision: manifest.revision,
    revisionMatches,
    ...(check.journeys === true
      ? { journeysHash: record.journeysHash ?? null, currentJourneysHash: check.journeysHash ?? null, journeysMatches }
      : {}),
    commandMatches,
    logVerified: logCheck.verified,
    log: record.log ?? null,
    logHash: record.logHash ?? null,
    finishedAt: record.finishedAt ?? null,
  };
  if (recoveryBlockReason) return { ...base, status: 'unverified_evidence', reason: recoveryBlockReason, evidence };
  if (!logCheck.verified || !timestampsValid)
    return {
      ...base,
      status: 'unverified_evidence',
      reason: logCheck.reason || 'Check execution timestamps are missing or invalid.',
      evidence,
    };
  if (policyChanged)
    return { ...base, status: 'stale', reason: 'Quality policy changed since saved check evidence.', evidence };
  if (!commandMatches)
    return { ...base, status: 'stale', reason: 'Recorded check command differs from current configuration.', evidence };
  if (!checkCwdMatches(check, record, manifest.root))
    return {
      ...base,
      status: 'stale',
      reason: 'Recorded check did not run in the current working directory or has no directory binding.',
      evidence,
    };
  if (!revisionMatches)
    return {
      ...base,
      status: 'stale',
      reason:
        'Stale check evidence (recorded ' +
        String(record.revision ?? 'unknown').slice(0, 12) +
        ', current ' +
        manifest.revision.slice(0, 12) +
        ').',
      evidence,
    };
  if (!journeysMatches)
    return {
      ...base,
      status: 'stale',
      reason: 'Consumed product journeys changed since saved check evidence.',
      evidence,
    };
  if (seal !== 'valid')
    return {
      ...base,
      status: 'unverified_evidence',
      reason: SEAL_LIMIT[seal],
      evidence: { ...evidence, sealed: false },
    };
  if (record.status === 'passed' && record.exitCode === 0)
    return { ...base, status: 'verified', reason: null, evidence };
  if (record.status === 'blocked')
    return {
      ...base,
      status: 'blocked',
      reason: 'Check ' + check.id + ' was blocked during the last run (checks require --trust-checks).',
      evidence,
    };
  return {
    ...base,
    status: 'failed',
    reason:
      'Check ' +
      check.id +
      ' failed (status ' +
      String(record.status ?? 'unknown') +
      (Number.isSafeInteger(record.exitCode) ? ', exit ' + record.exitCode : '') +
      ').',
    evidence,
  };
}

async function verifyPacketViews(root, packet, expectedViews) {
  if (!expectedViews) return { ok: true };
  if (
    !Array.isArray(packet.views) ||
    packet.views.length !== expectedViews.length ||
    packet.views.some((v, i) => !v || v.id !== expectedViews[i]) ||
    new Set(packet.views.map(v => v.path)).size !== packet.views.length
  ) {
    return { ok: false, reason: 'Capture packet view list does not match visualReview views' };
  }
  for (const view of packet.views) {
    if (typeof view.path !== 'string' || !view.path.endsWith('.png') || !SHA256.test(view.sha256 ?? '')) {
      return { ok: false, reason: 'Capture packet contains invalid view image metadata' };
    }
    const png = await readSafeProjectFile(root, view.path, '.chalko/captures/', MAX_CAPTURE_PNG_BYTES);
    const digest = png.ok ? createHash('sha256').update(png.bytes).digest('hex') : null;
    if (!png.ok || digest !== view.sha256) {
      return { ok: false, reason: 'Capture image missing or hash mismatch for view "' + view.id + '"' };
    }
  }
  return { ok: true };
}

async function evaluateCriterionRow(root, entry, { manifest, checkRows, proposedChecks, created, journeys, snapshot }) {
  const base = {
    id: entry.id,
    goal: entry.goal,
    source: 'criterion',
    criteriaPath: entry.criteriaPath,
    checkId: entry.checkId,
    scenarioId: entry.scenarioId,
  };
  if (entry.scenarioId !== null) {
    const plan = journeys.find(j => j.id === entry.scenarioId);
    if (!plan)
      return {
        ...base,
        status: 'unmapped',
        reason: 'Scenario "' + entry.scenarioId + '" not found in checks/added/.',
        evidence: null,
      };
    const journeyChecks = manifest.checks.filter(c => c.journeys === true);
    let targetCheckId = entry.checkId;
    if (targetCheckId === null) {
      if (journeyChecks.length === 1) targetCheckId = journeyChecks[0].id;
      else if (journeyChecks.length > 1)
        return {
          ...base,
          status: 'unmapped',
          reason:
            'Multiple journey-consuming checks are configured; specify checkId for scenario "' +
            entry.scenarioId +
            '".',
          evidence: null,
        };
      else
        return {
          ...base,
          status: 'unmapped',
          reason: 'Scenario "' + entry.scenarioId + '" has no linked journey-consuming check.',
          evidence: null,
        };
    }
    const checkDef = manifest.checks.find(c => c.id === targetCheckId);
    if (checkDef && checkDef.journeys !== true) {
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unmapped',
        reason: 'Linked check "' + targetCheckId + '" must declare journeys: true to verify scenarios.',
        evidence: null,
      };
    }
    const checkRow = checkRows.get(targetCheckId);
    if (!checkRow) {
      if (proposedChecks.some(c => c.id === targetCheckId)) {
        return {
          ...base,
          checkId: targetCheckId,
          status: created ? 'registered_not_run' : 'proposed',
          reason: created
            ? null
            : 'Linked check "' + targetCheckId + '" is proposed; run init --write or add it to chalko.config.json.',
          evidence: null,
        };
      }
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unmapped',
        reason: 'Linked check "' + targetCheckId + '" is not registered.',
        evidence: null,
      };
    }
    if (checkRow.status !== 'verified')
      return {
        ...base,
        checkId: targetCheckId,
        status: checkRow.status,
        reason: checkRow.reason,
        evidence: checkRow.evidence,
      };
    const packetPath = manifest.visualReview?.packet ?? null;
    if (!packetPath)
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'No visualReview capture packet configured for scenario "' + entry.scenarioId + '".',
        evidence: checkRow.evidence,
      };
    const pktRes = await readSafeProjectJson(root, packetPath, '.chalko/captures/', MAX_CAPTURE_PACKET_BYTES);
    if (!pktRes.ok)
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'Capture packet unreadable or missing for scenario "' + entry.scenarioId + '": ' + pktRes.reason + '.',
        evidence: checkRow.evidence,
      };
    const checkEv = snapshot?.evidence?.filter(e => e?.checkId === targetCheckId).at(-1);
    if (checkEv?.capturePacketHash !== hash(pktRes.bytes)) {
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'The linked check seal does not bind this capture packet.',
        evidence: checkRow.evidence,
      };
    }
    const packet = pktRes.parsed;
    if (!packet || typeof packet !== 'object' || Array.isArray(packet) || packet.schema !== 1) {
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'Invalid capture packet schema in ' + packetPath + '.',
        evidence: checkRow.evidence,
      };
    }
    const viewsCheck = await verifyPacketViews(root, packet, manifest.visualReview?.views);
    if (!viewsCheck.ok)
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: viewsCheck.reason + '.',
        evidence: checkRow.evidence,
      };
    const matches = Array.isArray(packet.interactionChecks)
      ? packet.interactionChecks.filter(r => r?.id === plan.id)
      : [];
    if (matches.length > 1)
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'Duplicate scenario records for "' + entry.scenarioId + '" in ' + packetPath + '.',
        evidence: checkRow.evidence,
      };
    const record = matches[0] ?? null;
    if (!record)
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'No verifiable source-bound scenario record for "' + entry.scenarioId + '" in ' + packetPath + '.',
        evidence: checkRow.evidence,
      };
    if (
      packet.revision !== manifest.revision ||
      record.sourceRevision !== manifest.revision ||
      record.scenarioHash !== plan.scenarioHash
    ) {
      return {
        ...base,
        checkId: targetCheckId,
        status: 'stale',
        reason: 'Stale scenario evidence in ' + packetPath + ' for "' + entry.scenarioId + '".',
        evidence: {
          ...checkRow.evidence,
          scenarioId: plan.id,
          scenarioHash: plan.scenarioHash,
          packet: packetPath,
          packetRevision: packet.revision ?? null,
          scenarioRevision: record.sourceRevision ?? null,
        },
      };
    }
    const captured = Date.parse(packet.capturedAt),
      started = Date.parse(checkEv?.startedAt),
      finished = Date.parse(checkEv?.finishedAt);
    if (
      !Number.isFinite(captured) ||
      !Number.isFinite(started) ||
      !Number.isFinite(finished) ||
      captured < started ||
      captured > finished
    ) {
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'Capture packet timestamp is outside check execution window for "' + entry.scenarioId + '".',
        evidence: checkRow.evidence,
      };
    }
    try {
      productJourneyEvidence(journeys, packet.interactionChecks, manifest.revision);
    } catch (error) {
      return {
        ...base,
        checkId: targetCheckId,
        status: 'unverified_evidence',
        reason: 'Invalid scenario evidence for "' + entry.scenarioId + '": ' + error.message,
        evidence: checkRow.evidence,
      };
    }
    const evidence = {
      ...checkRow.evidence,
      scenarioId: plan.id,
      scenarioHash: plan.scenarioHash,
      scenarioPassed: record.passed,
      packet: packetPath,
    };
    return record.passed
      ? { ...base, checkId: targetCheckId, status: 'verified', reason: null, evidence }
      : {
          ...base,
          checkId: targetCheckId,
          status: 'failed',
          reason: 'Scenario "' + entry.scenarioId + '" failed in ' + packetPath + '.',
          evidence,
        };
  }
  if (entry.checkId !== null) {
    const checkRow = checkRows.get(entry.checkId);
    if (checkRow) return { ...base, status: checkRow.status, reason: checkRow.reason, evidence: checkRow.evidence };
    if (proposedChecks.some(c => c.id === entry.checkId)) {
      return {
        ...base,
        status: created ? 'registered_not_run' : 'proposed',
        reason: created
          ? null
          : 'Linked check "' + entry.checkId + '" is proposed; run init --write or add it to chalko.config.json.',
        evidence: null,
      };
    }
    return {
      ...base,
      status: 'unmapped',
      reason: 'Linked check "' + entry.checkId + '" is not registered.',
      evidence: null,
    };
  }
  return { ...base, status: 'unmapped', reason: 'No check or scenario linked to this criterion.', evidence: null };
}

async function publishConfig(root, configPath, checks) {
  const state = join(root, '.chalko');
  await privateDirectory(state);
  await writeFile(join(state, '.gitignore'), '*\n', { mode: 0o600, flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const temporary = await mkdtemp(join(state, 'init-'));
  const draft = join(temporary, 'config.json');
  try {
    await writeFile(draft, JSON.stringify({ checks }, null, 2) + '\n', { flag: 'wx' });
    // A hard link publishes the complete file atomically without replacing an existing config.
    await link(draft, configPath);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error('chalko.config.json already exists. Edit the existing configuration to add checks.');
    throw error;
  } finally {
    await unlink(draft).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(temporary);
  }
}

export async function initCommand({ root, write, json }) {
  const realRoot = await realpath(root);
  const configPath = join(realRoot, 'chalko.config.json');
  const existing = await lstat(configPath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (write && existing)
    throw Error('chalko.config.json already exists. Edit the existing configuration to add checks.');
  if (existing && !existing.isFile()) throw Error('chalko.config.json must be a regular project file');
  const initialManifest = await discover(realRoot);
  const explicitOrNodeChecks = initialManifest.checks.filter(
    found => found.source === 'config' || found.ecosystem === 'node',
  );
  const proposedChecks = suggestChecks(initialManifest.files).filter(
    check =>
      !explicitOrNodeChecks.some(
        found =>
          found.id === check.id ||
          (found.cwd === initialManifest.root && JSON.stringify(found.command) === JSON.stringify(check.command)) ||
          (found.dedupedFrom ?? []).some(
            d =>
              d.id === check.id ||
              (d.cwd === initialManifest.root && JSON.stringify(d.command) === JSON.stringify(check.command)),
          ),
      ),
  );
  const created = write && proposedChecks.length > 0;
  if (created) await publishConfig(realRoot, configPath, proposedChecks);
  const manifest = created ? await discover(realRoot) : initialManifest;
  let snapshot = null,
    checkpointStatus = 'none',
    checkpointWarning = null;
  try {
    snapshot = await readTaskSnapshot(realRoot);
    checkpointStatus = 'present';
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      checkpointStatus = 'unreadable';
      checkpointWarning = String(error?.message ?? error).slice(0, 300);
    }
  }
  const supervisorBlock = await supervisorRecoveryBlock(realRoot, { taskId: snapshot?.id });
  const savedLogReason = snapshot ? await savedLogsUnconfirmedReason(realRoot, snapshot) : null;
  const recoveryBlockReason =
    supervisorBlock?.reason ||
    (snapshot && (interruptionUnresolved(snapshot.interruption) || snapshot.pendingMutation === true)
      ? 'Checkpoint has unresolved process interruption or pending mutation.'
      : null) ||
    savedLogReason;
  const journeys =
    manifest.checks.some(c => c.journeys === true) || manifest.criteria.some(c => c.scenarioId !== null)
      ? await readProductJourneys(realRoot)
      : [];
  const checkRowsList = await Promise.all(
    manifest.checks.map(check =>
      evaluateCheckRow(realRoot, check, manifest, snapshot, checkpointStatus, checkpointWarning, recoveryBlockReason),
    ),
  );
  const checkRowsById = new Map(checkRowsList.map(row => [row.checkId, row]));
  const criterionRows = await Promise.all(
    manifest.criteria.map(entry =>
      evaluateCriterionRow(realRoot, entry, {
        manifest,
        checkRows: checkRowsById,
        proposedChecks,
        created,
        journeys,
        snapshot,
      }),
    ),
  );
  const mappedCriteriaDocs = new Set(manifest.criteria.map(c => c.criteriaPath).filter(Boolean));
  const matrix = [
    ...checkRowsList,
    ...(created
      ? []
      : proposedChecks
          .filter(check => !checkRowsById.has(check.id))
          .map(check => ({
            goal: check.id + ' succeeds on the selected revision',
            source: 'check',
            checkId: check.id,
            command: check.command,
            cwd: manifest.root,
            packageDir: '',
            scope: '(root)',
            required: true,
            status: 'proposed',
            evidence: null,
          }))),
    ...criterionRows,
    ...manifest.criteriaFiles
      .filter(criteriaPath => !mappedCriteriaDocs.has(criteriaPath))
      .map(criteriaPath => ({
        goal: 'Map the criteria in ' + criteriaPath,
        source: 'criteria',
        criteriaPath,
        status: 'unmapped',
        evidence: null,
      })),
  ];
  const evidenceSummary = {};
  for (const row of matrix) evidenceSummary[row.status] = (evidenceSummary[row.status] ?? 0) + 1;
  const report = {
    root: manifest.root,
    revision: manifest.revision,
    configPath,
    configStatus: created ? 'created' : existing ? 'existing' : write ? 'no_suggestions' : 'preview',
    checkpointStatus,
    ...(checkpointWarning ? { checkpointWarning } : {}),
    proposedChecks,
    ...(manifest.deduplicatedChecks?.length
      ? {
          deduplicatedChecks: manifest.deduplicatedChecks.map(d => ({
            id: d.id,
            keptId: d.keptId,
            packageDir: d.packageDir ?? '',
            reason: d.reason,
          })),
        }
      : {}),
    evidenceSummary,
    matrix,
  };
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log('CHALKO setup | ' + report.root);
  console.log('Configuration: ' + report.configStatus + ' (' + report.configPath + ')');
  console.log('Source revision: ' + report.revision + ' | Saved checkpoint: ' + report.checkpointStatus);
  if (checkpointWarning) console.log('Checkpoint warning: ' + checkpointWarning);
  console.log('Goal-to-evidence matrix (read-only verification of saved logs; no checks run)');
  for (const row of matrix) {
    const links = [];
    if (row.source === 'criterion') {
      if (row.checkId) links.push('check: ' + row.checkId);
      if (row.scenarioId) links.push('scenario: ' + row.scenarioId);
      if (row.criteriaPath) links.push('doc: ' + row.criteriaPath);
    }
    const linkText = links.length ? ' (' + links.join(', ') + ')' : '';
    const evText = row.evidence?.revision
      ? ' [recorded ' +
        String(row.evidence.revision).slice(0, 12) +
        (row.evidence.revisionMatches ? ' = current' : ', current ' + report.revision.slice(0, 12)) +
        ']'
      : '';
    console.log(
      '- ' +
        row.goal +
        ' [' +
        row.status +
        ']' +
        linkText +
        (row.command?.length ? ' ' + JSON.stringify(row.command) : '') +
        evText +
        (row.reason ? ' ' + row.reason : ''),
    );
  }
  if (!matrix.length) console.log('Add project acceptance criteria and required check commands to chalko.config.json.');
  if (proposedChecks.length && !existing && !created)
    console.log('Run init with --write to register the suggested checks.');
  if (proposedChecks.length && existing)
    console.log('Review and add any applicable suggestions to the existing config.');
  console.log(
    'Review the matrix and run preflight. Validation requires separate trust for repository check execution.',
  );
  return 0;
}
