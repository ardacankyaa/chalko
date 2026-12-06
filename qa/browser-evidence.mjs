import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createBrowserInspector } from '../scripts/lib/browser-inspector.mjs';
export async function verifyBrowserEvidence() {
  const root = await mkdtemp(join(tmpdir(), 'chalko-browser-evidence-'));
  let heading = 'First observation';
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<header><span id="connected-project">/fixture/project</span></header><main><section class="page"><h1>' +
        heading +
        '</h1></section></main>',
    );
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const context = {
      project: { root: '/fixture/project', baseUrl: 'http://127.0.0.1:' + server.address().port + '/' },
      area: { id: 'home', path: '/', viewport: { width: 800, height: 600 } },
    },
    folder = join(root, 'run-evidence', 'pass-1'),
    checks = [];
  let inspector = createBrowserInspector({ evidenceRoot: root });
  const files = async () => {
    const result = new Map();
    for (const name of await readdir(folder))
      if (name.endsWith('.png'))
        result.set(
          name,
          createHash('sha256')
            .update(await readFile(join(folder, name)))
            .digest('hex'),
        );
    return result;
  };
  const scan = { id: 'run-evidence:1', kind: 'scan', pass: 1, category: 'functionality' },
    finding = { category: 'functionality', key: 'page-heading' };
  try {
    await inspector.inspect(scan, context);
    const confirm = { id: 'run-evidence:2', kind: 'confirm', pass: 1 };
    await inspector.inspect(confirm, context, finding);
    const before = await files();
    heading = 'Second observation with different pixels';
    await inspector.inspect({ ...confirm, id: 'run-evidence:3' }, context, finding);
    const after = await files();
    assert.equal(after.size, before.size + 1, 'Distinct same-area confirmations overwrote an earlier screenshot');
    for (const [name, hash] of before) assert.equal(after.get(name), hash, 'Earlier confirmation evidence changed');
    assert.ok(
      [...after].some(([n, h]) => !before.has(n) && ![...before.values()].includes(h)),
      'Fresh observation must capture changed pixels',
    );
    checks.push('Two same-area confirmations preserve distinct screenshots and unchanged earlier hashes.');
    heading = 'Retry observation';
    const count = after.size;
    await inspector.inspect({ ...confirm, id: 'run-evidence:3' }, context, finding);
    assert.equal((await files()).size, count + 1);
    checks.push('A retried job does not overwrite its previous attempt evidence.');
    await inspector.close();
    inspector = createBrowserInspector({ evidenceRoot: root });
    const old = await files();
    heading = 'Restart observation';
    await inspector.inspect(scan, context);
    const restarted = await files();
    assert.equal(restarted.size, old.size + 1);
    for (const [n, h] of old) assert.equal(restarted.get(n), h);
    checks.push('Restarted scan inspection preserves prior artifacts for the same run and pass.');
    const json = (await readdir(folder)).filter(n => n.endsWith('.json'));
    assert.equal(json.length, restarted.size);
    for (const name of json) {
      const r = JSON.parse(await readFile(join(folder, name), 'utf8'));
      assert.ok(r.jobId);
      assert.equal(
        createHash('sha256')
          .update(await readFile(r.screenshot))
          .digest('hex'),
        r.screenshotHash,
      );
    }
    checks.push('Every observation binds its job identity to its actual screenshot hash.');
    return { checks, observations: restarted.size };
  } finally {
    await inspector.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    const rel = relative(resolve(tmpdir()), resolve(root));
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  console.log(JSON.stringify(await verifyBrowserEvidence()));
