import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createMatchedPair, fixtureFor, applyReferenceRepair } from '../qa/bench/fixture.mjs';
import { evaluateArm } from '../qa/bench/score.mjs';
import { runCommand } from '../scripts/chalko/process.mjs';
async function pair(t, fixtureId) {
  const base = await mkdtemp(join(tmpdir(), 'chalko-oracle-integrity-'));
  t.after(async () => {
    const r = relative(resolve(tmpdir()), resolve(base));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(base, { recursive: true, force: true });
  });
  return createMatchedPair(base, { fixtureId });
}
for (const fixtureId of ['cross-module-commerce-v1', 'async-worker-v1']) {
  test(fixtureId + ': forged all-pass stdout and early exit cannot authenticate acceptance', async t => {
    const p = await pair(t, fixtureId),
      a = p.arms.baseline,
      f = fixtureFor(fixtureId);
    const file = fixtureId === 'async-worker-v1' ? 'src/state.mjs' : 'src/pricing.mjs';
    const fake = { schema: 1, completed: true, cases: f.cases.map(c => ({ ...c, passed: true })) };
    await writeFile(
      join(a.root, file),
      `console.log(${JSON.stringify(JSON.stringify(fake))});process.exit(0);\n` + f.sources[file],
    );
    const r = await evaluateArm(a);
    assert.equal(r.qualityPassed, false);
    assert.equal(r.oracle.completed, false);
    assert.equal(r.resolvedDefects, 0);
  });
}
test('candidate builtin comparator replacement cannot turn seeded defects into passes', async t => {
  const p = await pair(t),
    a = p.arms.baseline,
    file = join(a.root, 'src/pricing.mjs');
  await writeFile(
    file,
    "import util from 'node:util';import{syncBuiltinESMExports}from'node:module';util.isDeepStrictEqual=()=>true;syncBuiltinESMExports();\n" +
      (await readFile(file, 'utf8')),
  );
  const r = await evaluateArm(a);
  assert.equal(r.qualityPassed, false);
  assert.equal(r.resolvedDefects, 0);
});
test('candidate prototype mutation cannot manufacture acceptance passes', async t => {
  const p = await pair(t),
    a = p.arms.baseline,
    file = join(a.root, 'src/pricing.mjs');
  await writeFile(file, 'Array.prototype.every=()=>true;\n' + (await readFile(file, 'utf8')));
  const r = await evaluateArm(a);
  assert.equal(r.qualityPassed, false);
});
test('oracle output is bound to one invocation and cannot be replayed for defective source', async t => {
  const p = await pair(t),
    a = p.arms.baseline;
  await applyReferenceRepair(a.root);
  let recorded;
  const good = await evaluateArm(a, {
    executeCommand: async o => {
      const r = await runCommand(o);
      if (o.command.includes(a.root)) recorded = r;
      return r;
    },
  });
  assert.equal(good.qualityPassed, true);
  assert.ok(recorded);
  await writeFile(join(a.root, 'src/inventory.mjs'), fixtureFor().sources['src/inventory.mjs']);
  const replay = await evaluateArm(a, { executeCommand: o => (o.command.includes(a.root) ? recorded : runCommand(o)) });
  assert.equal(replay.qualityPassed, false);
  assert.equal(replay.oracle.completed, false);
});
test('candidate filesystem write is denied during smoke and oracle checks', async t => {
  const p = await pair(t),
    a = p.arms.baseline,
    file = join(a.root, 'src/pricing.mjs'),
    marker = join(a.root, 'candidate-side-effect.txt');
  await writeFile(
    file,
    "import{writeFileSync}from'node:fs';writeFileSync('candidate-side-effect.txt','unexpected');\n" +
      (await readFile(file, 'utf8')),
  );
  const r = await evaluateArm(a);
  assert.equal(r.qualityPassed, false);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});
