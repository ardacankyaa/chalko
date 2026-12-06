import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { checkCwdMatches, checkJourneysMatch, hash } from './evidence.mjs';
import { productJourneyEvidence, readProductJourneys } from './product-journeys.mjs';
import { UI_CAPTURE_PACKET, UI_CHECK_ID } from './ui-check.mjs';
import { MAX_CAPTURE_PACKET_BYTES } from './visual-phase.mjs';

export const CONTRACT_EVIDENCE_PREFIX = 'contract-evidence:';
export const MAX_CONTRACT_EVIDENCE = 8;

function evidencePaths(clauseId) {
  const name = 'checks/added/contract-' + clauseId;
  return [name + '.test.mjs', name + '.journey.json'];
}

export const isBuiltInJourneyCheck = check =>
  check.id === UI_CHECK_ID && check.builtIn === true && check.journeys === true;
export const hasContractJourneyCheck = manifest =>
  manifest.checks.some(check => check.required !== false && !check.blockedReason && isBuiltInJourneyCheck(check));

export function contractEvidenceNote(batch, { allowJourneys }) {
  const paths = Object.fromEntries(
    batch.map(({ clauseId }) => [clauseId, evidencePaths(clauseId).slice(0, allowJourneys ? 2 : 1)]),
  );
  return (
    '\nContract evidence round: every finding is resolved, but the contract clauses listed above are still unverified. ' +
    'For each clause that can be checked inside this repository, add one new validation file at its assigned path. ' +
    'Use an isolated Node test that imports the product code and asserts the clause (no file writes or child processes)' +
    (allowJourneys
      ? ', or a declarative journey whose ID is its filename without .journey.json for a rendered behavior'
      : '') +
    '. Assigned paths by clause: ' +
    JSON.stringify(paths) +
    '. Change no other file. This round may only add its assigned tests or journeys. ' +
    'If a clause is about another system, a deployment or a human process, add nothing for it. Keep a test that fails; it shows a gap and will be reported.'
  );
}

export async function contractEvidenceBatch(state, checks) {
  const items = state.manifest.contract?.items ?? [];
  if (!items.length) return [];
  const attempted = new Set();
  for (const record of state.evidence ?? []) {
    if (
      ['contract-evidence-attempt', 'contract-evidence-round'].includes(record.kind) &&
      (await checks.sealStatus(state, record)) === 'valid'
    )
      attempted.add(record.clauseId);
  }
  const verdicts = new Map();
  for (const job of state.reviewJobs.filter(job => job.contractItems?.length)) {
    const record = state.reviews.findLast(review => review.jobId === job.id && review.scopeHash === job.scopeHash);
    if (record?.revision !== state.revision) continue;
    const checked = await checkContractEvidenceVerdicts(
      state,
      state.manifest,
      record.contractVerdicts,
      record.reviewedFiles,
      checks,
    );
    for (const verdict of checked ?? []) verdicts.set(verdict.id, verdict);
  }
  return items
    .filter(item => verdicts.get(item.id)?.status === 'unverified' && !attempted.has(item.id))
    .slice(0, MAX_CONTRACT_EVIDENCE)
    .map(item => ({
      id: CONTRACT_EVIDENCE_PREFIX + item.id,
      origin: 'contract-evidence',
      clauseId: item.id,
      title: 'Add evidence for contract clause ' + item.path + ':' + item.line,
      severity: 'low',
      path: item.path,
      line: item.line,
      expected: item.text,
      actual: 'Unverified: ' + String(verdicts.get(item.id).evidence?.reason ?? 'no reason given').slice(0, 600),
      reproduction: ['Read ' + item.path + ':' + item.line],
      evidence: [item.path + ':' + item.line],
      status: 'open',
      revision: state.revision,
    }));
}

export function evidenceRoundChangedOutsideBatch(batch, prior, fresh) {
  const allowJourneys = hasContractJourneyCheck(fresh);
  const paths = new Set(batch.flatMap(({ clauseId }) => evidencePaths(clauseId).slice(0, allowJourneys ? 2 : 1)));
  const before = prior.fileHashes ?? {},
    after = fresh.fileHashes ?? {};
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(path => before[path] !== after[path] && (Object.hasOwn(before, path) || !paths.has(path)))
    .sort();
}

export async function recordContractEvidenceAttempt(state, clauses, seal) {
  for (const clauseId of clauses)
    state.evidence.push(
      await seal(state, {
        kind: 'contract-evidence-attempt',
        clauseId,
        revision: state.revision,
        at: new Date().toISOString(),
      }),
    );
}

export async function recordContractEvidenceRound(state, batch, fresh, seal, { accepted = true } = {}) {
  const previous = state.manifest.fileHashes ?? {};
  for (const { clauseId } of batch) {
    const files = accepted
      ? Object.fromEntries(
          evidencePaths(clauseId)
            .filter(path => !Object.hasOwn(previous, path) && Object.hasOwn(fresh.fileHashes, path))
            .map(path => [path, fresh.fileHashes[path]]),
        )
      : {};
    state.evidence.push(
      await seal(state, {
        checkId: CONTRACT_EVIDENCE_PREFIX + clauseId,
        kind: 'contract-evidence-round',
        clauseId,
        files,
        revision: fresh.revision,
        at: new Date().toISOString(),
      }),
    );
  }
}

export function bindContractEvidenceVerdicts(state, verdicts) {
  const attempted = new Set(state.contractEvidence?.attempted ?? []);
  for (const round of state.evidence ?? [])
    if (['contract-evidence-attempt', 'contract-evidence-round'].includes(round.kind)) attempted.add(round.clauseId);
  return verdicts.map(verdict =>
    verdict.status === 'met' && attempted.has(verdict.id) ? { ...verdict, requiresContractEvidence: true } : verdict,
  );
}

async function hasCurrentCheck(state, manifest, path, isValidLog) {
  const journey = path.endsWith('.journey.json');
  const regressionId = 'regression:' + hash(path).slice(0, 16);
  const checks = manifest.checks.filter(
    check =>
      check.required !== false &&
      !check.blockedReason &&
      (journey ? isBuiltInJourneyCheck(check) : check.id === regressionId && check.command.at(-1) === path),
  );
  for (const check of checks) {
    const record = state.evidence.findLast(item => item.checkId === check.id);
    if (
      record?.status === 'passed' &&
      record.exitCode === 0 &&
      record.revision === manifest.revision &&
      record.endRevision === manifest.revision &&
      record.startedAt &&
      record.finishedAt &&
      checkCwdMatches(check, record, manifest.root) &&
      checkJourneysMatch(check, record) &&
      hash(record.command ?? null) === hash(check.command) &&
      (await isValidLog(record)) &&
      (!journey || (await recordedJourneyPassed(state.root, manifest, path, record)))
    )
      return true;
  }
  return false;
}

async function recordedJourneyPassed(root, manifest, path, record) {
  if (!record.capturePacketHash) return false;
  try {
    const canonical = await realpath(root);
    let file = canonical;
    for (const part of UI_CAPTURE_PACKET.split('/')) {
      file = join(file, part);
      if ((await lstat(file)).isSymbolicLink()) return false;
    }
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CAPTURE_PACKET_BYTES || (await realpath(file)) !== file)
      return false;
    const bytes = await readFile(file);
    if (bytes.length > MAX_CAPTURE_PACKET_BYTES || hash(bytes) !== record.capturePacketHash) return false;
    const packet = JSON.parse(bytes);
    const captured = Date.parse(packet.capturedAt);
    if (
      packet.schema !== 1 ||
      packet.producer !== UI_CHECK_ID ||
      packet.revision !== manifest.revision ||
      packet.checkPassed !== true ||
      !(Date.parse(record.startedAt) <= captured && captured <= Date.parse(record.finishedAt))
    )
      return false;
    const journeys = await readProductJourneys(root);
    const receipts = productJourneyEvidence(journeys, packet.interactionChecks, manifest.revision);
    const id = path.slice('checks/added/'.length, -'.journey.json'.length);
    return receipts.some(receipt => receipt.id === id && receipt.passed === true);
  } catch {
    return false;
  }
}

export async function checkContractEvidenceVerdicts(
  state,
  manifest,
  verdicts,
  reviewedFiles,
  { sealStatus, isValidLog },
) {
  if (!Array.isArray(verdicts)) return verdicts;
  const attempted = new Set(state.contractEvidence?.attempted ?? []);
  const rounds = new Map(
    (state.evidence ?? [])
      .filter(record => record.kind === 'contract-evidence-round')
      .map(record => [record.clauseId, record]),
  );
  return Promise.all(
    verdicts.map(async verdict => {
      const round = rounds.get(verdict.id);
      if (
        verdict.status !== 'met' ||
        (!attempted.has(verdict.id) && !round && !verdict.checkBinding && !verdict.requiresContractEvidence)
      )
        return verdict;
      const path = verdict.evidence?.path;
      const fileHash = manifest.fileHashes?.[path];
      if (
        fileHash &&
        evidencePaths(verdict.id).includes(path) &&
        reviewedFiles?.includes(path) &&
        round?.files?.[path] === fileHash &&
        (await sealStatus(state, round)) === 'valid' &&
        (await hasCurrentCheck(state, manifest, path, isValidLog))
      )
        return { ...verdict, checkBinding: { path, fileHash } };
      return {
        id: verdict.id,
        status: 'unverified',
        evidence: {
          reason: (
            'CHALKO did not accept met for a clause that went through an evidence round without a cited, reviewed file added for that clause and a passing current check. The reviewer said: ' +
            String(verdict.evidence?.reason ?? '')
          ).slice(0, 4000),
        },
      };
    }),
  );
}
