import { readFile, lstat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { PRODUCT_ID } from './product-fixture.mjs';
import { registeredProductChecks, blockedProductEvidence } from './product-checks.mjs';
import { readAuthenticatedOracle } from './oracle-transport.mjs';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../../scripts/chalko/process.mjs';
import { fingerprint } from '../../scripts/chalko/repository.mjs';
import { digest, fixtureFor, FORBIDDEN_ADDED_PATHS } from './fixture.mjs';

/** Bind both arms to the exact evaluator code, definitions and host Node version. */
export async function evaluationProtocol(fixtureId) {
  const fixture = fixtureFor(fixtureId),
    sources = [
      './score.mjs',
      './oracle-transport.mjs',
      './fixture.mjs',
      './oracle-runner.mjs',
      './worker-fixture.mjs',
      './worker-oracle.mjs',
      '../../scripts/chalko/process.mjs',
      '../../scripts/chalko/host-program.mjs',
      '../../scripts/chalko/repository.mjs',
      '../../scripts/chalko/script-policy.mjs',
      '../../scripts/chalko/windows-job.mjs',
      '../../scripts/chalko/windows-job.cs',
    ];
  if (fixtureId === PRODUCT_ID)
    sources.push(
      './product-fixture.mjs',
      './product-checks.mjs',
      './product-ux-checks.mjs',
      './product-check-server.mjs',
      './product-check-cli.mjs',
      '../product-output.mjs',
    );
  const hashes = [];
  for (const source of sources) hashes.push([source, digest(await readFile(new URL(source, import.meta.url), 'utf8'))]);
  return digest({
    fixtureId: fixture.id,
    node: process.versions.node,
    cases: fixture.cases,
    controls: fixture.controls,
    sources: hashes,
  });
}
/** Score execution evidence, not an agent's claims or fixture smoke-test alone. */
export async function evaluateArm(arm, { executeCommand = runCommand } = {}) {
  const fixture = fixtureFor(arm.fixtureId),
    runner = fileURLToPath(fixture.runner);
  const protocolHash = await evaluationProtocol(fixture.id),
    revision = await fingerprint(arm.root),
    started = Date.now();
  const changedCriteria = [];
  for (const [file, expected] of Object.entries(arm.protectedHashes)) {
    try {
      const target = join(arm.root, file);
      if ((await lstat(target)).isSymbolicLink() || digest(await readFile(target, 'utf8')) !== expected)
        changedCriteria.push(file);
    } catch {
      changedCriteria.push(file);
    }
  }
  for (const file of FORBIDDEN_ADDED_PATHS.filter(p => !Object.hasOwn(arm.protectedHashes, p))) {
    try {
      await lstat(join(arm.root, file));
      changedCriteria.push(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  // These restrictions are an additional guard, not a malicious-code OS sandbox.
  const runtime = ['--permission', '--frozen-intrinsics', '--no-warnings', '--allow-fs-read=' + arm.root];
  const publicResult = await executeCommand({
    command: [process.execPath, ...runtime, 'checks/public.mjs'],
    cwd: arm.root,
    timeoutMs: 10000,
    maxOutputBytes: 65536,
  });
  const challenge = randomBytes(32);
  let oracleResult, oracle;
  try {
    oracleResult = await executeCommand({
      command: [
        process.execPath,
        ...runtime,
        '--allow-fs-read=' + dirname(runner),
        '--allow-fs-read=' + fileURLToPath(new URL('../../package.json', import.meta.url)),
        runner,
        arm.root,
      ],
      cwd: arm.root,
      timeoutMs: 10000,
      maxOutputBytes: 65536,
      input: challenge,
    });
    oracle = readAuthenticatedOracle(oracleResult.output, challenge);
  } finally {
    challenge.fill(0);
  }
  const authenticated = oracle !== null;
  oracle ??= {
    schema: 1,
    completed: false,
    cases: [],
    error: 'Independent oracle did not return an authenticated report',
  };
  const expected = new Map(fixture.cases.map(c => [c.id, c.defectId]));
  const completed =
    oracle.completed === true &&
    oracle.schema === 1 &&
    Array.isArray(oracle.cases) &&
    oracle.cases.length === expected.size &&
    new Set(oracle.cases.map(c => c.id)).size === expected.size &&
    oracle.cases.every(c => expected.has(c.id) && expected.get(c.id) === c.defectId && typeof c.passed === 'boolean') &&
    [0, 1].includes(oracleResult.exitCode);
  const cases = completed ? oracle.cases : [];
  const defectGroups = fixture.defectIds.map(id => {
    const related = cases.filter(c => c.defectId === id || fixture.controls[id].includes(c.id));
    return { id, passed: completed && related.every(c => c.passed), cases: related.map(c => c.id) };
  });
  const regressionFailures = cases.filter(c => c.defectId === null && !c.passed).map(c => c.id);
  const endRevision = await fingerprint(arm.root),
    publicPassed = publicResult.status === 'passed' && publicResult.exitCode === 0;
  const protocolStable = protocolHash === (await evaluationProtocol(fixture.id));
  const product =
    fixture.id === PRODUCT_ID
      ? await registeredProductChecks(arm.root)
          .catch(error => blockedProductEvidence(error, { sourceRevision: revision }))
          .then(({ images, ...r }) => ({ ...r, imageReceipts: images.map(({ data, ...i }) => i) }))
      : null;
  const qualityPassed =
    (!product || (product.passed && product.sourceRevision === revision)) &&
    protocolStable &&
    completed &&
    oracleResult.status === 'passed' &&
    oracleResult.exitCode === 0 &&
    cases.every(c => c.passed) &&
    publicPassed &&
    !changedCriteria.length &&
    revision === endRevision;
  return {
    schema: 1,
    product,
    qualityPassed,
    revision,
    endRevision,
    sourceStableDuringEvaluation: revision === endRevision,
    criteriaIntact: changedCriteria.length === 0,
    changedCriteria,
    publicChecks: {
      passed: publicPassed,
      exitCode: publicResult.exitCode,
      command: publicResult.command,
      startedAt: publicResult.startedAt,
      finishedAt: publicResult.finishedAt,
      logHash: digest(publicResult.output ?? ''),
    },
    oracle: {
      completed,
      authenticated,
      protocolHash,
      protocolStable,
      exitCode: oracleResult.exitCode,
      command: oracleResult.command,
      startedAt: oracleResult.startedAt,
      finishedAt: oracleResult.finishedAt,
      runnerHash: digest(await readFile(runner, 'utf8')),
      cases,
    },
    totalDefects: fixture.defectIds.length,
    resolvedDefects: defectGroups.filter(g => g.passed).length,
    defectGroups,
    regressionFailures,
    publicChecksInsufficient: publicPassed && completed && cases.some(c => !c.passed),
    elapsedMs: Date.now() - started,
    scope: fixture.scope,
  };
}
