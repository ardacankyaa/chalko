import { mkdir, lstat, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hash } from '../../scripts/chalko/evidence.mjs';
import { registeredProductChecks } from './product-checks.mjs';
const mode = process.argv[2] ?? '--contracts',
  profile = process.argv[3];
if (
  process.argv.length > 4 ||
  !['--capture', '--contracts'].includes(mode) ||
  (profile !== undefined && profile !== '--full-product')
)
  throw Error('Use --capture or --contracts, optionally followed by --full-product');
const root = await realpath(process.cwd()),
  r = await registeredProductChecks(root, { fullProduct: profile === '--full-product' });
let capturePacketHash;
if (mode === '--capture') {
  for (const name of ['.chalko', '.chalko/captures']) {
    const p = resolve(root, name);
    try {
      await mkdir(p);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const s = await lstat(p);
    if (!s.isDirectory() || s.isSymbolicLink() || (await realpath(p)) !== p) throw Error('Unsafe capture directory');
  }
  const views = [];
  for (const i of r.images) {
    const name = i.id + '-' + r.sourceRevision + '.png',
      p = join(root, '.chalko/captures', name);
    try {
      const s = await lstat(p);
      if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw Error('Unsafe capture file');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await writeFile(p, i.data);
    views.push({
      id: i.id,
      path: '.chalko/captures/' + name,
      sha256: i.sha256,
      ...(i.metrics ? { metrics: i.metrics, metricInfo: i.metricInfo, examples: i.examples } : {}),
    });
  }
  const packet = join(root, '.chalko/captures/review.json');
  try {
    const s = await lstat(packet);
    if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw Error('Unsafe capture packet');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const text = JSON.stringify({
    schema: 1,
    revision: r.sourceRevision,
    capturedAt: r.finishedAt,
    views,
    states: r.states,
    interactionChecks: r.interactionChecks,
  });
  await writeFile(packet, text);
  capturePacketHash = hash(text);
}
console.log(JSON.stringify({ ...r, capturePacketHash, images: r.images.map(({ data, ...i }) => i) })); // Capture success proves that current pixels exist, never that product assertions passed.
process.exitCode = mode === '--capture' ? 0 : r.passed ? 0 : 1;
