import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIntegration, buildSetupGuide, reviewContext, assertReviewScope } from '../src/integration.mjs';
import { createRun, nextJob, claimJob, applyResult } from '../src/engine.mjs';
const input = {
  harness: 'codex',
  hubRoot: 'C:/Tools/CHALKO',
  projectRoot: 'C:/Projects/Shop App',
  reviewUrl: 'http://localhost:3000',
  route: '/checkout',
  goal: 'Review checkout without modifying source files.',
};
test('existing-project setup produces scoped read-only files without touching the project', () => {
  const result = buildIntegration(input);
  assert.ok(result.files.length >= 4);
  const config = JSON.parse(result.files.find(f => f.id === 'review').content);
  assert.equal(config.project.root, input.projectRoot);
  assert.equal(config.policy.autoRepair, false);
  assert.equal(config.areas[0].path, '/checkout');
  assert.equal(config.project.baseUrl, 'http://localhost:3000/');
  assert.ok(result.files.find(f => f.id === 'prompt').content.includes('claim_review_job'));
});
test('downloadable setup guide embeds the project files and preserves existing settings', () => {
  const bundle = buildIntegration({
    ...input,
    projectRoot: "C:/Dev's Shop",
    goal: 'Review a Markdown panel with ````` examples.',
  });
  const guide = buildSetupGuide(bundle);
  assert.ok(guide.includes("preflight 'C:/Dev''s Shop'"));
  for (const mark of ['\u2018', '\u2019', '\u201a', '\u201b']) {
    const windows = buildSetupGuide(buildIntegration({ ...input, projectRoot: 'C:/Dev' + mark + 's Shop' }));
    assert.ok(windows.includes("preflight 'C:/Dev" + mark + mark + "s Shop'"));
  }
  assert.match(guide, /Merge this entry into the existing file/);
  for (const file of bundle.files) {
    assert.ok(guide.includes('## ' + file.path + '\n'));
    assert.ok(guide.includes(file.content));
  }
  assert.ok(guide.includes('``````text'));
  const deepseek = buildSetupGuide(buildIntegration({ ...input, harness: 'deepseek', projectRoot: "/tmp/Dev's Shop" }));
  assert.ok(deepseek.includes(`preflight '/tmp/Dev'"'"'s Shop'`));
  assert.match(deepseek, /dsh --profile tui --patch \.\/chalko\.cordis\.yml/);
  assert.equal(buildIntegration({ ...input, projectRoot: 'C:/' }).projectRoot, 'C:/');
});
test('Codex gets TOML while Claude Code and Cursor get their native JSON paths', () => {
  const codex = buildIntegration(input).files.find(f => f.id === 'mcp');
  assert.equal(codex.path, '.codex/config.toml');
  assert.match(codex.content, /\[mcp_servers\.chalko\]/);
  for (const [harness, path] of [
    ['claude', '.mcp.json'],
    ['cursor', '.cursor/mcp.json'],
  ]) {
    const f = buildIntegration({ ...input, harness }).files.find(f => f.id === 'mcp');
    assert.equal(f.path, path);
    const entry = JSON.parse(f.content).mcpServers.chalko;
    assert.equal(entry.command, 'node');
    assert.ok(!entry.args.includes('--allow-repair'));
    assert.equal(entry.args[0], 'C:/Tools/CHALKO/scripts/mcp-server.mjs');
    assert.ok(entry.args.includes('C:/Projects/Shop App/.chalko/review.state.json'));
  }
});
test('Unix and quoted paths survive native config generation', () => {
  const setup = buildIntegration({
    ...input,
    harness: 'claude',
    hubRoot: '/home/user/Hub "A"',
    projectRoot: '/home/user/shop',
  });
  assert.equal(
    JSON.parse(setup.files.find(f => f.id === 'mcp').content).mcpServers.chalko.args[0],
    '/home/user/Hub "A"/scripts/mcp-server.mjs',
  );
});

test('Antigravity shares workspace MCP and skill setup across CLI and desktop without enabling native review', () => {
  const bundle = buildIntegration({ ...input, harness: 'antigravity' });
  const mcp = bundle.files.find(f => f.id === 'mcp'),
    skill = bundle.files.find(f => f.id === 'skill');
  assert.equal(mcp.path, '.agents/mcp_config.json');
  assert.equal(mcp.merge, true);
  assert.equal(skill.path, '.agents/skills/harness-review/SKILL.md');
  const server = JSON.parse(mcp.content).mcpServers.chalko;
  assert.equal(server.command, 'node');
  assert.equal(server.env, undefined);
  assert.deepEqual(server.args, [
    'C:/Tools/CHALKO/scripts/mcp-server.mjs',
    '--config',
    'C:/Projects/Shop App/.chalko/review.config.json',
    '--state',
    'C:/Projects/Shop App/.chalko/review.state.json',
  ]);
  const guide = buildSetupGuide(bundle);
  assert.match(guide, /install-hooks 'C:\/Projects\/Shop App' --harness antigravity --trust-checks --dry-run/);
  assert.match(guide, /no --agent selection.*checks only/i);
  assert.match(guide, /native Antigravity CLI source review is qualified only/i);
  assert.match(guide, /read-only proposals for the host to apply/i);
  assert.match(guide, /any observed tool attempt disqualifies/i);
  assert.match(guide, /cannot wake.*host/i);
  assert.match(guide, /queue.*Verified/i);
  assert.match(guide, /\.agents\/hooks\.json/);
  assert.match(guide, /antigravity\.google\/docs\/hooks/);
  assert.ok(!guide.includes('--agent claude'), 'setup does not silently select another provider');
});
test('relative roots and executable URLs are rejected', () => {
  assert.throws(() => buildIntegration({ ...input, projectRoot: '../existing' }), /absolute/i);
  assert.throws(() => buildIntegration({ ...input, reviewUrl: 'javascript:alert(1)' }), /HTTP/i);
  assert.throws(() => buildIntegration({ ...input, reviewUrl: 'http://user:secret@localhost' }), /credentials/i);
});
test('MCP work includes the actual target root, goal, route, viewport and acceptance criteria', () => {
  const config = {
    project: { root: '/tmp/example', baseUrl: 'http://localhost:3000/' },
    goal: 'Check checkout',
    areas: [
      {
        id: 'checkout',
        label: 'Checkout',
        path: '/checkout',
        role: 'customer',
        viewport: { width: 390, height: 844 },
        acceptance: ['Only one charge'],
      },
    ],
  };
  const state = createRun(config);
  const context = reviewContext(state, state.jobs[0]);
  assert.equal(context.project.root, '/tmp/example');
  assert.equal(context.goal, 'Check checkout');
  assert.equal(context.area.path, '/checkout');
  assert.equal(context.area.viewport.width, 390);
  assert.deepEqual(context.area.acceptance, ['Only one charge']);
});
test('a checkpoint from another target cannot silently attach to this project', () => {
  const config = {
    project: { root: '/tmp/a', baseUrl: 'http://localhost:3000/' },
    goal: 'A',
    areas: [{ id: 'a', label: 'A' }],
  };
  const state = createRun(config);
  assert.doesNotThrow(() => assertReviewScope(state, config));
  assert.throws(
    () => assertReviewScope(state, { ...config, project: { ...config.project, root: '/tmp/b' } }),
    /checkpoint|scope/i,
  );
});
test('revoking repair permission also prevents an already queued repair', () => {
  const state = createRun({ areas: [{ id: 'a', label: 'A' }] });
  const f = {
    key: 'x',
    title: 'X',
    severity: 'low',
    expected: 'A',
    actual: 'B',
    evidence: ['trace'],
    reproduction: ['Open'],
  };
  for (let i = 0; i < 3; i++) {
    const j = nextJob(state);
    claimJob(state, j.id);
    applyResult(state, j.id, { findings: i === 0 ? [f] : [] });
  }
  const c = nextJob(state);
  claimJob(state, c.id);
  applyResult(state, c.id, { confirmed: true });
  assert.equal(nextJob(state).kind, 'repair');
  state.policy.autoRepair = false;
  assert.equal(nextJob(state), null);
  assert.equal(state.status, 'awaiting_decision');
});
test('setup routes cannot leave the app origin through backslashes or origin-changing forms', () => {
  for (const route of ['/\\evil.example/x', '/x\\..\\y', '//evil.example', '/\\\\evil.example'])
    assert.throws(() => buildIntegration({ ...input, route }), /route/i);
  assert.doesNotThrow(() => buildIntegration({ ...input, route: '/checkout?step=2#pay' }));
});

test('API-capable harnesses export their own stdio MCP shapes with the same project scope', () => {
  const setup = kind => buildIntegration({ ...input, harness: kind }).files.find(file => file.id === 'mcp');
  const omp = setup('omp'),
    first = setup('opencode'),
    second = setup('opencode-v2'),
    deepseek = setup('deepseek');
  assert.equal(omp.path, '.omp/mcp.json');
  assert.equal(first.path, 'opencode.json');
  assert.equal(second.path, 'opencode.jsonc');
  assert.equal(deepseek.path, 'chalko.cordis.yml');
  assert.equal(deepseek.merge, false);
  const server = JSON.parse(omp.content).mcpServers.chalko;
  assert.equal(server.type, 'stdio');
  assert.deepEqual(JSON.parse(first.content).mcp.chalko.command, [server.command, ...server.args]);
  assert.deepEqual(JSON.parse(second.content).mcp.servers.chalko.command, [server.command, ...server.args]);
  const patch = JSON.parse(deepseek.content)[0].insert[0];
  assert.equal(patch.name, '@deepseek-ai/dsh-mcp-client');
  assert.equal(patch.config.serverName, 'chalko');
  assert.deepEqual(patch.config.args, server.args);
});
test('assertReviewScope rejects mode mismatches between checkpoint and config', () => {
  const config = {
    mode: 'adapter',
    project: { root: '/tmp/a', baseUrl: 'http://localhost:3000/' },
    goal: 'A',
    areas: [{ id: 'a', label: 'A' }],
  };
  const state = createRun(config);
  assert.doesNotThrow(() => assertReviewScope(state, config));
  assert.throws(() => assertReviewScope(state, { ...config, mode: 'demo' }), /mode differs/i);
  assert.throws(() => assertReviewScope(state, { ...config, mode: 'adaptor' }), /Invalid run mode/);
});
test('exported skill inside a target project points its CLI reference link to the CHALKO installation', () => {
  for (const harness of ['codex', 'claude', 'antigravity']) {
    const skill = buildIntegration({ ...input, harness }).files.find(f => f.id === 'skill');
    assert.match(skill.content, /\[CLI reference\]\(file:\/\/\/C:\/Tools\/CHALKO\/docs\/CHALKO\.md\)/, harness);
  }
});
