import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../scripts/chalko/repository.mjs';
import { discover } from '../scripts/chalko/discovery.mjs';
import { verificationGate } from '../scripts/chalko/evidence.mjs';
import { projectReadiness } from '../scripts/chalko/hooks.mjs';
import { runGate } from '../scripts/chalko/gate.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';

async function mk(t, name = 'chalko-b2-') {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function cleanReviewResponse(opts) {
  const paths = JSON.parse(opts.prompt.split('Assigned paths: ')[1].split('\n')[0]);
  return {
    status: 'completed',
    providerInvoked: true,
    usage: { inputTokens: 1, outputTokens: 1 },
    text: JSON.stringify({
      reviewedFiles: paths,
      reviewedCriteria: [],
      ...(opts.reviewObjectives ? { reviewedObjectives: opts.reviewObjectives } : {}),
      findings: [],
      priorFindings: [],
      summary: 'clean',
      unreviewed: [],
      coverageLimits: [],
    }),
  };
}

test('existing real frontends and real .NET projects keep their stack detection and UI requirement', async t => {
  const cases = [
    {
      name: 'root index.html',
      files: { 'index.html': '<h1>Hi</h1>', 'package.json': JSON.stringify({ scripts: { test: 'node -e 0' } }) },
      expect: 'Web frontend',
    },
    {
      name: 'public/index.html',
      files: { 'public/index.html': '<h1>Hi</h1>', 'package.json': JSON.stringify({ scripts: { test: 'node -e 0' } }) },
      expect: 'Web frontend',
    },
    {
      name: 'src/App.tsx',
      files: {
        'src/App.tsx': 'export const App = () => null;',
        'package.json': JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node -e 0' } }),
      },
      expect: 'Web frontend',
    },
    {
      name: 'vite.config.mjs',
      files: {
        'vite.config.mjs': 'export default {};',
        'package.json': JSON.stringify({ scripts: { test: 'node -e 0' } }),
      },
      expect: 'Web frontend',
    },
    {
      name: 'vue dep only',
      files: {
        'src/main.js': 'export const x=1;',
        'package.json': JSON.stringify({ dependencies: { vue: '3.5.0' }, scripts: { test: 'node -e 0' } }),
      },
      expect: 'Web frontend',
    },
    {
      name: 'monorepo apps/web/public/index.html',
      files: {
        'apps/web/public/index.html': '<h1>Monorepo</h1>',
        'package.json': JSON.stringify({ scripts: { test: 'node -e 0' } }),
      },
      expect: 'Web frontend',
    },
    { name: 'real .NET csproj', files: { 'App.csproj': '<Project />', 'Program.cs': 'class P {}' }, expect: '.NET' },
    { name: 'real .NET vbproj', files: { 'App.vbproj': '<Project />' }, expect: '.NET' },
    { name: 'real .NET slnx', files: { 'Solution.slnx': '<Solution />' }, expect: '.NET' },
  ];
  for (const c of cases) {
    const dir = await mk(t);
    for (const [rel, content] of Object.entries(c.files)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), content);
    }
    const repo = await inspectRepository(dir);
    assert.ok(repo.stack.includes(c.expect), `${c.name} must detect ${c.expect}: ${JSON.stringify(repo.stack)}`);
    if (c.expect === 'Web frontend') {
      const gate = verificationGate(
        {
          revision: repo.revision,
          status: 'completed',
          manifest: { ...repo, checks: [{ id: 'unit', command: ['node', '-e', '0'], required: true, cwd: repo.root }] },
          evidence: [
            {
              checkId: 'unit',
              command: ['node', '-e', '0'],
              cwdHash: createHash('sha256').update(repo.root).digest('hex'),
              status: 'passed',
              exitCode: 0,
              revision: repo.revision,
              endRevision: repo.revision,
              startedAt: '2026-11-29T00:00:00.000Z',
              finishedAt: '2026-11-29T00:00:01.000Z',
              log: 'l',
            },
          ],
          reviewJobs: [{ id: 's', scopeHash: 'h', files: repo.files }],
          reviews: [{ jobId: 's', scopeHash: 'h', status: 'completed', reviewedFiles: repo.files, findings: [] }],
          findings: [],
        },
        repo.revision,
      );
      assert.equal(gate.status, 'Needs review', `${c.name} without ui:false must still require runtime-ui`);
      assert.deepEqual(gate.reasons, [
        'UI runtime/visual criteria need a required runtime-ui check; source inspection alone is insufficient',
      ]);
    }
  }
});

test('email-template backend fixture and CHALKO checkout avoid false .NET / email-dir Web frontend triggers', async t => {
  const dir = await mk(t);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e 0' } }));
  await writeFile(join(dir, 'server.mjs'), 'export const ok = true;\n');
  await writeFile(join(dir, 'helper.cs'), 'class Helper {}\n');
  await mkdir(join(dir, 'templates'), { recursive: true });
  await mkdir(join(dir, 'mail'), { recursive: true });
  await mkdir(join(dir, 'emails'), { recursive: true });
  await mkdir(join(dir, 'email-templates'), { recursive: true });
  await mkdir(join(dir, 'src', 'mail'), { recursive: true });
  await writeFile(join(dir, 'templates', 'email.html'), '<p>Reset password (no web framework)</p>\n');
  await writeFile(join(dir, 'mail', 'welcome.html'), '<p>Welcome</p>\n');
  await writeFile(join(dir, 'mail', 'email.css'), 'body { color: #111; }\n');
  await writeFile(join(dir, 'emails', 'reset.html'), '<p>Reset</p>\n');
  await writeFile(join(dir, 'email-templates', 'invoice.html'), '<p>Invoice</p>\n');
  await writeFile(join(dir, 'src', 'mail', 'notice.html'), '<p>Notice</p>\n');

  const repo = await inspectRepository(dir);
  assert.equal(repo.stack.includes('.NET'), false, 'lone .cs must not add .NET: ' + JSON.stringify(repo.stack));
  assert.equal(
    repo.stack.includes('Web frontend'),
    false,
    'email/mail dirs and unbacked templates/ must not add Web frontend: ' + JSON.stringify(repo.stack),
  );

  // Verify CHALKO repository itself does not falsely detect .NET from scripts/chalko/windows-job.cs.
  const chalkoRepo = await inspectRepository(join(import.meta.dirname, '..'));
  assert.equal(
    chalkoRepo.stack.includes('.NET'),
    false,
    'CHALKO repo itself must not detect .NET: ' + JSON.stringify(chalkoRepo.stack),
  );

  const dCustom = await mk(t);
  await writeFile(
    join(dCustom, 'package.json'),
    JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node -e 0' } }),
  );
  await writeFile(join(dCustom, 'index.html'), '<div id="root">App</div>\n');
  await writeFile(
    join(dCustom, 'chalko.config.json'),
    JSON.stringify({ ui: false, checks: [{ id: 'runtime-ui', command: ['node', '-e', '0'], required: true }] }),
  );
  const customManifest = await discover(dCustom);
  assert.equal(
    customManifest.uiDisabled,
    undefined,
    'custom runtime-ui check alongside ui:false must not set manifest.uiDisabled',
  );

  const gate = verificationGate(
    {
      revision: repo.revision,
      status: 'completed',
      manifest: { ...repo, checks: [{ id: 'unit', command: ['node', '-e', '0'], required: true, cwd: repo.root }] },
      evidence: [
        {
          checkId: 'unit',
          command: ['node', '-e', '0'],
          cwdHash: createHash('sha256').update(repo.root).digest('hex'),
          status: 'passed',
          exitCode: 0,
          revision: repo.revision,
          endRevision: repo.revision,
          startedAt: '2026-11-29T00:00:00.000Z',
          finishedAt: '2026-11-29T00:00:01.000Z',
          log: 'l',
        },
      ],
      reviewJobs: [{ id: 's', scopeHash: 'h', files: repo.files }],
      reviews: [{ jobId: 's', scopeHash: 'h', status: 'completed', reviewedFiles: repo.files, findings: [] }],
      findings: [],
    },
    repo.revision,
  );
  assert.equal(gate.status, 'Verified', JSON.stringify(gate.reasons));
});

test('explicit ui:false in chalko.config.json allows Verified on Web frontend while recording owner opt-out and keeping mid-session pin', async t => {
  const dir = await mk(t);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await writeFile(join(dir, 'index.html'), '<div id="root">App</div>\n');
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'app.js'), 'export const App = () => "ok";\n');
  await writeFile(join(dir, 'chalko.config.json'), JSON.stringify({ ui: false }));

  const manifest = await discover(dir);
  assert.ok(manifest.stack.includes('Web frontend'));
  assert.equal(manifest.uiDisabled, true);

  const readiness = await projectReadiness(dir, { options: { trustChecks: true }, harness: 'claude' });
  assert.equal(
    readiness.warnings.some(w => /Frontend stack detected but no rendered UI target/.test(w)),
    false,
  );

  const task = await createTask(dir, 'audit', {
    adapter: 'claude',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 10,
  });
  const done = await runTask(task, {
    executeCheck: async c => ({
      command: c.command,
      status: 'passed',
      exitCode: 0,
      output: 'ok',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
    }),
    invokeAgent: cleanReviewResponse,
  });
  assert.equal(done.status, 'verified', done.stopReason);
  assert.match(done.gate.scope, /ui: false/i);

  const rep = await statusReport(done);
  assert.equal(rep.gate.status, 'Verified');
  assert.ok(rep.coverageLimits.some(l => l.jobId === 'ui-check' && /ui: false/i.test(l.limit)));

  // Policy pin: agent cannot introduce ui:false mid-session in Stop-hook gate.
  const pinDir = await mk(t);
  const git = (...args) => execFileSync('git', ['-C', pinDir, ...args], { stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  await writeFile(
    join(pinDir, 'package.json'),
    JSON.stringify({ dependencies: { react: '19.0.0' }, scripts: { test: 'node -e 0' } }),
  );
  await writeFile(join(pinDir, 'index.html'), '<div id="root">App</div>\n');
  git('add', '.');
  git('commit', '-m', 'init');
  const first = await runGate({
    harness: 'claude',
    input: { session_id: 's-uipin', cwd: pinDir, hook_event_name: 'Stop', stop_hook_active: false },
    root: pinDir,
    options: { trustChecks: true, checksOnly: true, requireTests: false },
    deps: { env: {} },
  });
  assert.notEqual(first.status, 'Verified');
  await writeFile(join(pinDir, 'chalko.config.json'), JSON.stringify({ ui: false }));
  const tampered = await runGate({
    harness: 'claude',
    input: { session_id: 's-uipin', cwd: pinDir, hook_event_name: 'Stop', stop_hook_active: true },
    root: pinDir,
    options: { trustChecks: true, checksOnly: true, requireTests: false },
    deps: { env: {} },
  });
  assert.match(tampered.message, /chalko\.config\.json changed during this agent session/);
});

test('static HTML outside narrow allowlist, server templates, CSS+JS, and extended deps/configs detect Web frontend', async t => {
  const positiveCases = [
    // Item 1: static HTML in docs/, html/, site/, www/, public/, dist/, build/, out/, views/, resources/ and arbitrary paths
    { name: 'docs/index.html', files: { 'docs/index.html': '<h1>Docs</h1>' } },
    { name: 'html/page.html', files: { 'html/page.html': '<h1>Page</h1>' } },
    { name: 'site/index.html', files: { 'site/index.html': '<h1>Site</h1>' } },
    { name: 'www/index.html', files: { 'www/index.html': '<h1>Www</h1>' } },
    // dist/ is never read, and untracked build/ and out/ are generated output the inventory skips, so they are not detection cases here.
    { name: 'views/home.html', files: { 'views/home.html': '<h1>Views</h1>' } },
    { name: 'resources/index.html', files: { 'resources/index.html': '<h1>Res</h1>' } },
    { name: 'arbitrary portal/index.html', files: { 'portal/index.html': '<h1>Portal</h1>' } },
    // Item 2a: templates/ HTML with web frameworks
    {
      name: 'Python Flask templates/',
      files: {
        'requirements.txt': 'flask==3.0.0\njinja2>=3.1\n',
        'app.py': 'from flask import Flask\n',
        'templates/index.html': '<h1>Flask</h1>',
      },
    },
    {
      name: 'Python Django templates/',
      files: {
        'pyproject.toml': '[project]\ndependencies = ["django>=5.0"]\n',
        'app/templates/home.html': '<h1>Django</h1>',
      },
    },
    {
      name: 'Python FastAPI templates/',
      files: { 'requirements.txt': 'fastapi\njinja2\n', 'templates/ui.html': '<h1>FastAPI</h1>' },
    },
    { name: 'Rails templates/', files: { Gemfile: "gem 'rails'\n", 'templates/index.html': '<h1>Rails</h1>' } },
    {
      name: 'Laravel templates/',
      files: {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
        'resources/templates/home.html': '<h1>Laravel</h1>',
      },
    },
    {
      name: 'Express view engine templates/',
      files: {
        'package.json': JSON.stringify({ dependencies: { express: '^4.19.0', ejs: '^3.1.10' } }),
        'templates/home.html': '<h1>Express</h1>',
      },
    },
    {
      name: '.NET MVC wwwroot+Views',
      files: {
        'WebApp.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
        'Views/Home/Index.cshtml': '<h1>MVC</h1>',
        'wwwroot/app.css': 'body{}',
      },
    },
    {
      name: '.NET Web templates/',
      files: {
        'WebApp.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
        'templates/page.html': '<h1>Web</h1>',
      },
    },
    // Go standard library, Rust and Elixir server-rendered apps.
    {
      name: 'Go net/http + templates/',
      files: {
        'go.mod': 'module example.com/app\n\ngo 1.22\n',
        'main.go':
          'package main\nimport (\n "html/template"\n "net/http"\n)\nfunc main() { _ = template.New; _ = http.ListenAndServe }\n',
        'templates/index.html': '<h1>Go</h1>',
      },
    },
    {
      name: 'Rust axum + askama templates/',
      files: {
        'Cargo.toml': '[package]\nname = "app"\n[dependencies]\naxum = "0.7"\naskama = "0.12"\n',
        'src/main.rs': 'fn main() {}\n',
        'templates/index.html': '<h1>Rust</h1>',
      },
    },
    {
      name: 'Phoenix templates/',
      files: {
        'mix.exs': 'defp deps, do: [{:phoenix, "~> 1.7"}]\n',
        'lib/app_web/templates/page/index.html': '<h1>Phoenix</h1>',
      },
    },
    ...['tmpl', 'heex', 'eex', 'tera'].map(ext => ({
      name: `server ext .${ext}`,
      files: { [`web/page.${ext}`]: '<div>t</div>' },
    })),
    // Item 2b: server template extensions
    ...['cshtml', 'razor', 'erb', 'blade.php', 'ejs', 'hbs', 'pug', 'jinja', 'jinja2', 'njk', 'twig'].map(ext => ({
      name: `server ext .${ext}`,
      files: { [`views/page.${ext}`]: '<div>template</div>' },
    })),
    // Item 3: CSS/SCSS/Sass + JS/TS
    { name: 'css + js', files: { 'styles/app.css': 'body{color:red}', 'src/app.js': 'console.log(1);' } },
    { name: 'scss + mjs', files: { 'styles/app.scss': '$c: red;', 'server.mjs': 'export default 1;' } },
    {
      name: 'lone stylesheet in a Python backend (accepted false alarm)',
      files: { 'app.py': 'print(1)\n', 'static/report.less': '@c: red;' },
    },
    {
      name: 'sass + ts',
      files: { 'styles/app.sass': 'body\n  color: red', 'src/main.ts': 'export const x: number = 1;' },
    },
    // Item 4: deps and configs
    ...[
      'ember-source',
      '@hotwired/stimulus',
      'htmx.org',
      'alpinejs',
      'electron',
      '@stencil/core',
      '@11ty/eleventy',
      'vitepress',
      'quasar',
      '@sveltejs/kit',
      'lit',
      'solid-js',
    ].map(dep => ({
      name: `dep ${dep}`,
      files: { 'package.json': JSON.stringify({ dependencies: { [dep]: '^1.0.0' } }) },
    })),
    { name: 'ember-cli-build.js', files: { 'ember-cli-build.js': 'module.exports = {};' } },
    { name: '.eleventy.js', files: { '.eleventy.js': 'module.exports = () => ({});' } },
  ];

  for (const c of positiveCases) {
    const dir = await mk(t);
    for (const [rel, content] of Object.entries(c.files)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), content);
    }
    const repo = await inspectRepository(dir);
    assert.ok(repo.stack.includes('Web frontend'), `${c.name} must detect Web frontend: ${JSON.stringify(repo.stack)}`);
  }
});
