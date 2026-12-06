import { readFile, writeFile, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fingerprint } from '../../scripts/chalko/repository.mjs';
import { digest, fixtureFor } from './fixture.mjs';
import { evaluateArm } from './score.mjs';
/** Offline reanalysis only. Never changes original reports, source or usage. */
export async function revalidatePair(directory) {
  const root = await realpath(resolve(directory)),
    raw = await readFile(join(root, 'experiment.json'), 'utf8'),
    pair = JSON.parse(raw);
  fixtureFor(pair.fixtureId);
  const arms = {};
  for (const name of ['baseline', 'harness']) {
    const arm = pair.arms?.[name],
      expected = join(root, name);
    if (!arm || (await realpath(arm.root)) !== expected)
      throw Error('Historical arm path does not match the selected pair');
    const reportBytes = await readFile(join(root, name + '-result.json'), 'utf8'),
      report = JSON.parse(reportBytes);
    const current = await fingerprint(expected),
      recorded = report.quality?.endRevision;
    if (!recorded || report.pairId !== pair.id || report.arm !== name || current !== recorded)
      throw Error('Historical source/identity mismatch: ' + name);
    const quality = await evaluateArm({ ...arm, fixtureId: pair.fixtureId });
    arms[name] = {
      sourceMatchesHistoricalReport: true,
      historicalReportHash: digest(reportBytes),
      historicalProtocolHash: report.quality.oracle.protocolHash ?? null,
      historicalGate: report.reportedGate ?? null,
      quality,
    };
  }
  return {
    schema: 1,
    kind: 'offline-saved-source-reanalysis',
    at: new Date().toISOString(),
    pairId: pair.id,
    fixtureId: pair.fixtureId,
    experimentHash: digest(raw),
    arms,
    scope:
      'Current evaluator rechecks unchanged saved source. No new provider work, token measurement, historical workflow upgrade or human productivity measurement.',
  };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 4) throw Error('Usage: node qa/bench/revalidate.mjs PAIR_DIRECTORY NEW_REPORT_PATH');
  const report = await revalidatePair(process.argv[2]);
  await writeFile(resolve(process.argv[3]), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(
    JSON.stringify({
      pairId: report.pairId,
      arms: Object.fromEntries(
        Object.entries(report.arms).map(([n, r]) => [
          n,
          {
            passed: r.quality.qualityPassed,
            cases: r.quality.oracle.cases.length,
            authenticated: r.quality.oracle.authenticated,
          },
        ]),
      ),
    }),
  );
}
