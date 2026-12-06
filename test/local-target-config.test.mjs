import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { startServer } from '../scripts/serve.mjs';
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-local-target-')),
    apps = [];
  t.after(async () => {
    for (const app of apps.reverse()) await app.close();
    const r = relative(resolve(tmpdir()), resolve(root));
    assert.ok(r && !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
    await rm(root, { recursive: true, force: true });
  });
  const config = {
    mode: 'adapter',
    project: { root: root.replaceAll('\\', '/'), baseUrl: 'http://127.0.0.1:39867/existing-app/' },
    goal: 'Explicit target',
    areas: [{ id: 'home', label: 'Home', path: '/' }],
    policy: { cleanPasses: 2, maxCalls: 20, autoRepair: false },
  };
  return {
    config,
    start: async (extra = {}) => {
      const app = await startServer({
        projectRoot: root,
        staticRoot: resolve('web'),
        port: 0,
        local: true,
        config,
        inspector: { inspect: async () => ({ findings: [] }), close: async () => {} },
        ...extra,
      });
      apps.push(app);
      return app;
    },
    closed: app => apps.splice(apps.indexOf(app), 1),
  };
}
test('explicit application URL is preserved and caller configuration is not mutated', async t => {
  const f = await setup(t),
    before = JSON.stringify(f.config),
    app = await f.start();
  assert.equal(app.controller.snapshot().project.baseUrl, f.config.project.baseUrl);
  assert.equal(app.controller.snapshot().state.project.baseUrl, 'http://127.0.0.1:39867/existing-app/');
  assert.equal(JSON.stringify(f.config), before);
});
test('restarting the panel on another port retains an unchanged explicit target scope', async t => {
  const f = await setup(t),
    first = await f.start(),
    old = first.url;
  await first.close();
  f.closed(first);
  const second = await f.start();
  assert.notEqual(second.url, old);
  assert.equal(second.controller.snapshot().project.baseUrl, f.config.project.baseUrl);
});
test('explicit repair opt-in applies with a supplied config and does not mutate it', async t => {
  const f = await setup(t),
    app = await f.start({ allowRepair: true });
  assert.equal(app.controller.snapshot().state.policy.autoRepair, true);
  assert.equal(f.config.policy.autoRepair, false);
});
test('a changed explicit target still requires a separate review checkpoint', async t => {
  const f = await setup(t),
    first = await f.start();
  await first.close();
  f.closed(first);
  await assert.rejects(
    () =>
      f.start({
        config: { ...f.config, project: { ...f.config.project, baseUrl: 'http://127.0.0.1:39868/different-app/' } },
      }),
    /scope differs/i,
  );
});
// The project root is resolved to its real path. A requested target that spells the same folder another way (a Windows 8.3 short
// name on GitHub runners, a junction or a link) is the same project; any other folder is still refused.
test('a target that is an alias of the selected project is accepted as its real path; another folder is refused', async t => {
  const f = await setup(t);
  const { symlink, mkdir, realpath } = await import('node:fs/promises');
  const alias = f.config.project.root + '-alias';
  await symlink(f.config.project.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => rm(alias, { recursive: true, force: true }));
  const aliased = await f.start({ config: { ...f.config, project: { ...f.config.project, root: alias } } });
  assert.equal(
    aliased.controller.snapshot().project.root,
    (await realpath(f.config.project.root)).replaceAll('\\', '/'),
  );
  const other = f.config.project.root + '-other';
  await mkdir(other);
  t.after(() => rm(other, { recursive: true, force: true }));
  await assert.rejects(
    f.start({ config: { ...f.config, project: { ...f.config.project, root: other } } }),
    /must be the selected project root/,
  );
});
