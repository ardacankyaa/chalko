import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRepository } from '../src/project/repository.mjs';

async function mk(t, name = 'chalko-b2-') {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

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
