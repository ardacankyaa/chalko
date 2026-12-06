import { readFile, writeFile, mkdtemp, realpath, lstat } from 'node:fs/promises';
import { resolve, relative, join, isAbsolute, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fingerprint } from '../scripts/chalko/repository.mjs';
import { privateDirectory } from '../scripts/chalko/harness.mjs';
import { replaceFile } from '../scripts/lib/atomic-replace.mjs';
import { parseCaptureMetrics, parseCaptureMetricInfo } from '../scripts/chalko/visual-apply.mjs';
import { visionInputReceipts } from '../scripts/chalko/vision-input.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (base, path) => {
  const rel = relative(base, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
/** Project-specific producer: retains the independent observed-response checks. */
export async function publishPanelCapture({ sourceRoot, readabilityFolder, report }) {
  const root = await realpath(sourceRoot),
    artifacts = await realpath(join(root, 'artifacts')),
    folder = await realpath(resolve(root, readabilityFolder));
  if (!inside(artifacts, folder) || (await lstat(resolve(root, readabilityFolder))).isSymbolicLink())
    throw Error('Readability capture outside private artifacts');
  const revision = await fingerprint(root);
  if (
    report.passed !== true ||
    report.sourceStable !== true ||
    report.assetsMatched !== true ||
    report.revision !== revision ||
    report.endRevision !== revision ||
    !Array.isArray(report.assetBindings) ||
    report.assetBindings.length !== 6 ||
    report.assetBindings.some(
      v => !Array.isArray(v.bindings) || !v.bindings.length || v.bindings.some(b => b.matches !== true),
    )
  )
    throw Error('Current source-bound readability report required');
  const selected = [
    { id: 'overview-desktop', width: 1440 },
    { id: 'overview-mobile', width: 390 },
  ].map(view => {
    const matches = report.screenshots.filter(
      s => s.route === 'overview' && s.language === 'en' && s.width === view.width,
    );
    if (matches.length !== 1) throw Error('Required overview capture missing or ambiguous');
    return { ...view, screenshot: matches[0] };
  });
  const inputs = [];
  for (const view of selected) {
    const s = view.screenshot;
    if (typeof s.file !== 'string' || !/^[a-zA-Z0-9_-]+\.png$/.test(s.file)) throw Error('Invalid screenshot filename');
    const file = join(folder, s.file),
      info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw Error('Invalid screenshot file');
    const data = await readFile(file);
    if (data.length !== s.bytes || sha(data) !== s.sha256) throw Error('Screenshot differs from rendered report');
    const metrics = parseCaptureMetrics(s.metrics),
      metricInfo = parseCaptureMetricInfo(s.metricInfo, metrics);
    inputs.push({ id: view.id, data, expectedHash: s.sha256, metrics, metricInfo });
  }
  visionInputReceipts(inputs);
  await privateDirectory(join(root, '.chalko'));
  await privateDirectory(join(root, '.chalko/captures'));
  const destination = await mkdtemp(join(root, '.chalko/captures/panel-')),
    views = [];
  for (const input of inputs) {
    const file = join(destination, input.id + '.png');
    await writeFile(file, input.data, { flag: 'wx', mode: 0o600 });
    views.push({
      id: input.id,
      path: relative(root, file).split(sep).join('/'),
      sha256: input.expectedHash,
      ...(Object.keys(input.metrics).length ? { metrics: input.metrics, metricInfo: input.metricInfo } : {}),
    });
  }
  if ((await fingerprint(root)) !== revision) throw Error('Source changed before publishing visual capture');
  const packet = {
    schema: 1,
    revision,
    capturedAt: new Date().toISOString(),
    views,
    producer: {
      id: 'chalko-panel-readability-v1',
      reportHash: sha(JSON.stringify(report, null, 2)),
      scope:
        'Two declared English overview views. Original report binds observed same-origin response bodies to trusted source assets; it does not inspect arbitrary pages. Per-view metrics are the documented deterministic measurements from the same render, with coverage recorded per metric.',
    },
  };
  const target = join(root, '.chalko/captures/review.json'),
    temporary = target + '.' + randomUUID() + '.tmp';
  const text = JSON.stringify(packet, null, 2) + '\n';
  await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
  await replaceFile(temporary, target);
  return {
    packet: '.chalko/captures/review.json',
    views: views.map(v => v.id),
    revision,
    capturePacketHash: sha(text),
  };
}
