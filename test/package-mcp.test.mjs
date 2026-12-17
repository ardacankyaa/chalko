import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const call = (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args });
const handshake = [
  request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  }),
  request(undefined, 'notifications/initialized'),
  request(2, 'ping'),
  request(3, 'tools/list'),
];
const names = [
  'get_review_state',
  'claim_review_job',
  'report_review_result',
  'report_review_quota',
  'set_review_paused',
];

test('the installed npm package separates stdio discovery from configured review', t => {
  const root = mkdtempSync(join(tmpdir(), 'chalko-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const project = join(root, 'blank project');
  mkdirSync(project);
  writeFileSync(join(root, 'package.json'), '{"private":true}');
  const npm = (cwd, ...args) => {
    const cli =
      process.env.npm_execpath ||
      (process.platform === 'win32' && join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'));
    return execFileSync(
      cli ? process.execPath : 'npm',
      [...(cli ? [cli] : []), ...args, '--offline', '--ignore-scripts'],
      { cwd, encoding: 'utf8', timeout: 60000 },
    );
  };
  const [pack] = JSON.parse(npm(process.cwd(), 'pack', '--json', '--pack-destination', root));
  npm(root, 'install', '--no-audit', '--no-fund', '--omit=optional', './' + pack.filename);
  const pkg = join(root, 'node_modules/@ardacankyaa/chalko');
  const manifest = read(join(pkg, 'package.json'));
  const cli = [join(pkg, manifest.bin.chalko), 'mcp'];
  const direct = [join(pkg, 'scripts/mcp-server.mjs')];
  function run(args, messages = handshake, error) {
    const result = spawnSync(process.execPath, args, {
      cwd: project,
      encoding: 'utf8',
      timeout: 30000,
      input: messages.map(m => JSON.stringify(m)).join('\n') + '\n',
    });
    assert.ifError(result.error);
    assert.equal(result.status, error ? 1 : 0, result.stderr);
    if (error) {
      assert.equal(result.stdout, '');
      assert.match(result.stderr, error);
      return;
    }
    assert.equal(result.stderr, '');
    const replies = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.deepEqual(
      replies.map(r => r.id),
      messages.filter(m => m.id !== undefined).map(m => m.id),
    );
    return replies.map(r => r.result);
  }
  function discover(entry) {
    const [init, ping, list, ...blocked] = run(entry, [
      ...handshake,
      ...names.map((name, i) => call(i + 4, name, { paused: true })),
    ]);
    assert.equal(init.serverInfo.version, manifest.version);
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.match(init.instructions, /--config/);
    assert.deepEqual(ping, {});
    assert.deepEqual(
      list.tools.map(tool => tool.name),
      names,
    );
    for (const result of blocked) {
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /--config/);
    }
  }
  discover(cli);
  discover(direct);
  // Explicit state or repair intent must not silently fall back to discovery without a config.
  for (const args of [['--state', 'review.json'], ['--allow-repair']]) run([...direct, ...args], handshake, /ENOENT/);

  for (const args of [
    ['--config'],
    ['--config', '--state', 'x'],
    ['--state'],
    ['--state', 'x'],
    ['--allow-repair'],
    ['--config', 'a', '--config', 'b'],
    ['--json'],
    ['.'],
  ])
    run([...cli, ...args], handshake, /^CHALKO: .+\r?\n$/);
  for (const entry of [cli, direct]) run([...entry, '--config', 'missing.json'], handshake, /ENOENT/);
  assert.deepEqual(readdirSync(project), []);
  const config = join(project, 'demo.config.json');
  const state = join(project, 'review state.json');
  const configured = [...cli, '--config', config, '--state', state];
  writeFileSync(config, '{');
  for (const entry of [configured, direct]) run(entry, handshake, /JSON/i);
  for (const invalid of [{ project: {} }, { mode: 'demo' }, { project: { root: project, baseUrl: 'invalid' } }]) {
    writeFileSync(config, JSON.stringify(invalid));
    run(configured, handshake, /project root|adapter mode/);
  }
  assert.deepEqual(readdirSync(project), ['demo.config.json']);
  writeFileSync(config, JSON.stringify({ project: { root: project, baseUrl: 'http://someone@localhost/' } }));
  run(configured, handshake, /Do not include credentials/);
  const example = read(join(pkg, 'examples/review.config.json'));
  assert.ok(read(join(pkg, 'examples/mcp.config.json')).mcpServers.chalko);
  example.project.root = project;
  writeFileSync(config, JSON.stringify({ ...example, areas: [{ ...example.areas[0], risk: 'typo' }] }));
  run(configured, handshake, /Invalid coverage/);
  assert.deepEqual(readdirSync(project), ['demo.config.json']);
  example.policy.autoRepair = true;
  writeFileSync(config, JSON.stringify(example));
  discover(cli);
  assert.deepEqual(readdirSync(project), ['demo.config.json']);
  const value = result => JSON.parse(result.content[0].text);
  const lock = join(project, '.chalko/mcp-review.json.lock');
  mkdirSync(join(project, '.chalko'));
  writeFileSync(lock, 'reserved');
  discover(cli);
  assert.equal(readFileSync(lock, 'utf8'), 'reserved');
  const results = run(configured, [
    ...handshake,
    call(4, 'get_review_state'),
    call(5, 'set_review_paused', { paused: true }),
    // An ID-less tool call must not resume a user's paused review. Zero is a valid request ID.
    call(undefined, 'set_review_paused', { paused: false }),
    call(0, 'get_review_state'),
  ]);
  assert.equal(value(results[3]).policy.autoRepair, false);
  assert.equal(value(results[5]).status, 'paused');
  assert.equal(read(state).status, 'paused');
  const resumed = run([...direct, '--state', state, '--allow-repair'], [call(1, 'get_review_state')]);
  assert.equal(value(resumed[0]).status, 'paused');
  assert.equal(value(resumed[0]).policy.autoRepair, true);
  assert.equal(value(run(configured, [call(1, 'get_review_state')])[0]).policy.autoRepair, false);
});

test('server.json describes the published npm package and its stdio command serves MCP discovery', t => {
  const server = read('server.json'),
    manifest = read('package.json'),
    [pkg] = server.packages;
  assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(server.name, 'io.github.ardacankyaa/chalko');
  assert.ok(
    server.description.length > 0 && server.description.length <= 100,
    'the registry caps descriptions at 100 characters',
  );
  assert.equal(server.websiteUrl, manifest.homepage);
  assert.equal(server.repository.source, 'github');
  assert.equal(server.version, manifest.version);
  assert.equal(server.repository.url + '.git', manifest.repository.url.replace(/^git\+/, ''));
  assert.equal(server.packages.length, 1);
  assert.deepEqual(
    {
      registryType: pkg.registryType,
      registryBaseUrl: pkg.registryBaseUrl,
      identifier: pkg.identifier,
      version: pkg.version,
      runtimeHint: pkg.runtimeHint,
      transport: pkg.transport,
    },
    {
      registryType: 'npm',
      registryBaseUrl: 'https://registry.npmjs.org',
      identifier: manifest.name,
      version: manifest.version,
      runtimeHint: 'npx',
      transport: { type: 'stdio' },
    },
  );
  // npx runs the package's only bin, so the declared arguments must start the server from that bin.
  assert.deepEqual(Object.keys(manifest.bin), ['chalko']);
  const args = pkg.packageArguments.map(a => (assert.equal(a.type, 'positional'), a.value));
  // Run from an empty folder, as a registry client would, so nothing in the checkout is picked up.
  const cwd = mkdtempSync(join(tmpdir(), 'chalko-server-json-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
  const result = spawnSync(process.execPath, [join(process.cwd(), manifest.bin.chalko), ...args], {
    cwd,
    input: handshake.map(m => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(readdirSync(cwd), [], 'discovery writes nothing');
  const replies = result.stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(replies.find(r => r.id === 1).result.serverInfo.version, server.version);
  assert.deepEqual(
    replies.find(r => r.id === 3).result.tools.map(tool => tool.name),
    names,
  );
});
