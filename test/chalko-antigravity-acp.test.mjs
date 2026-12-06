import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFile, writeFile, access, rm, mkdir, link } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runAntigravity } from '../scripts/chalko/antigravity.mjs';
import { runAntigravityAcp, ANTIGRAVITY_ACP_PROFILE } from '../scripts/chalko/antigravity-acp.mjs';
const root = process.cwd(),
  sid = '12345678-1234-4234-8234-123456789abc',
  model = 'gemini-3.8-flash-low';
const runtimes = new Set();
after(async () => {
  for (const dir of runtimes) {
    const relative = path.relative(tmpdir(), dir);
    assert.ok(
      relative &&
        !relative.startsWith('..') &&
        !path.isAbsolute(relative) &&
        path.basename(dir).startsWith('chalko-acp-test-'),
    );
    await rm(dir, { recursive: true, force: true });
  }
});
function peer({
  models = [model],
  onRequest,
  quota = { kind: 'ready' },
  checkpoint,
  isolationRoot,
  loadSession = true,
  closeCode = 0,
  closeSignal = null,
  closeOnEof = true,
} = {}) {
  isolationRoot ??= mkdtempSync(path.join(tmpdir(), 'chalko-acp-test-'));
  runtimes.add(isolationRoot);
  const requests = [],
    launches = [],
    environments = [];
  let killed = 0;
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 777;
  child.kill = () => {};
  const reply = value =>
    queueMicrotask(() =>
      child.stdout.write(
        (Array.isArray(value) ? value : [value])
          .map(v => (typeof v === 'string' ? v : JSON.stringify({ jsonrpc: '2.0', ...v })))
          .join('\n') + '\n',
      ),
    );
  child.stdin.on('finish', () => {
    if (closeOnEof)
      setImmediate(() => {
        child.exitCode = closeCode;
        child.signalCode = closeSignal;
        child.emit('close', closeCode, closeSignal);
      });
  });
  let pending = '';
  child.stdin.on('data', b => {
    pending += b;
    let n;
    while ((n = pending.indexOf('\n')) >= 0) {
      const r = JSON.parse(pending.slice(0, n));
      pending = pending.slice(n + 1);
      requests.push(r);
      if (onRequest?.(r, reply) === true) continue;
      if (r.method === 'initialize')
        reply({
          id: r.id,
          result: { protocolVersion: 1, agentInfo: { version: '1.5.3' }, agentCapabilities: { loadSession } },
        });
      else if (['session/new', 'session/load'].includes(r.method))
        reply({
          id: r.id,
          result: {
            sessionId: sid,
            models: { availableModels: models.map(modelId => ({ modelId })), currentModelId: models[0] },
          },
        });
      else if (r.method === 'session/set_model') reply({ id: r.id, result: {} });
      else if (r.method === 'session/prompt') {
        reply({
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"findings":[]}' } },
          },
        });
        reply({ id: r.id, result: { stopReason: 'end_turn' } });
      }
    }
  });
  const deps = {
    execute: async o => ({ status: 'passed', output: '1.5.3' }),
    inspectLimits: async () => ({ providerInvoked: false, classification: quota }),
    prepareLaunch: async (argv, options) => {
      launches.push({ argv, options });
      return argv;
    },
    spawn: (...args) => {
      environments.push(args[2].env);
      return child;
    },
    registerManagedProcess: () => () => {},
    terminateProcessTree: async () => {
      killed++;
      child.exitCode = 0;
      queueMicrotask(() => child.emit('close', 0));
    },
  };
  return {
    deps,
    requests,
    launches,
    environments,
    get killed() {
      return killed;
    },
    options: {
      root,
      isolationRoot,
      prompt: 'Review supplied source',
      purpose: 'inline-review',
      readOnly: true,
      model,
      // Use the adapter's default deadline for protocol tests: Windows runner file IO can spend two seconds
      // building and checking the private profile before the mock peer receives a prompt.
      ...(checkpoint ? { onSession: checkpoint } : {}),
    },
  };
}
test('ACP chooses only an advertised explicit model and checkpoints before a model turn', async () => {
  let saved = false;
  const p = peer({
    checkpoint: async id => {
      assert.equal(id, sid);
      saved = true;
    },
    onRequest: r => {
      if (r.method === 'session/prompt') assert.equal(saved, true);
    },
  });
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'completed');
  assert.equal(r.text, '{"findings":[]}');
  assert.equal(r.providerInvoked, true);
  assert.equal(r.sessionId, sid);
  assert.equal(r.usage, null);
  assert.deepEqual(
    p.requests.map(r => r.method),
    ['initialize', 'session/new', 'session/set_model', 'session/prompt'],
  );
  assert.equal(p.requests[2].params.modelId, model);
  assert.equal(p.killed, 1);
  const args = p.launches[0].argv;
  assert.equal(args[args.indexOf('--app-data-dir') + 1], 'antigravity-cli');
  assert.equal(args[args.indexOf('--include-default-customizations=false')], '--include-default-customizations=false');
  for (const key of [
    'OPENAI_API_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'NODE_OPTIONS',
    'PYTHONPATH',
  ])
    assert.equal(p.environments[0][key], undefined);
});
test('missing or unsupported capabilities never start a process', async () => {
  for (const extra of [
    { model: undefined },
    { readOnly: false },
    { purpose: 'visual-review' },
    { sessionId: sid },
    { maxTokens: 100 },
    { maxBudgetUsd: 1 },
    { effort: 'low' },
    { imageInputs: [] },
  ]) {
    const p = peer();
    const r = await runAntigravityAcp({ ...p.options, ...extra }, p.deps);
    assert.equal(r.providerInvoked, false);
    assert.equal(r.status, 'blocked');
    assert.equal(p.launches.length, 0);
  }
});
test('unadvertised model cannot silently use server default', async () => {
  const p = peer({ models: ['gemini-4-argon-medium'] });
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.reason, 'antigravity_model_unavailable');
  assert.equal(r.providerInvoked, false);
  assert.ok(!p.requests.some(x => x.method === 'session/prompt'));
});
test('checkpoint or model selection failure cannot spend a model turn', async () => {
  for (const options of [
    {
      checkpoint: async () => {
        throw Error('disk');
      },
    },
    {
      onRequest: (r, reply) => {
        if (r.method === 'session/set_model') {
          reply({ id: r.id, error: { code: -32603, message: 'selection failed' } });
          return true;
        }
      },
    },
  ]) {
    const p = peer(options);
    const r = await runAntigravityAcp(p.options, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.providerInvoked, false);
    assert.ok(!p.requests.some(x => x.method === 'session/prompt'));
  }
});
test('server permission, filesystem and terminal requests fail closed without executing a tool', async () => {
  for (const method of ['session/request_permission', 'fs/read_text_file', 'terminal/create']) {
    const p = peer({
      onRequest: (r, reply) => {
        if (r.method === 'session/new') {
          reply({ id: 88, method, params: {} });
          return true;
        }
      },
    });
    const r = await runAntigravityAcp(p.options, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.providerInvoked, false);
    assert.equal(p.killed, 1);
    assert.ok(!p.requests.some(x => x.method === 'session/prompt'));
  }
});
test('tool call during a model turn blocks completion and keeps invocation usage unknown', async () => {
  const p = peer({
    onRequest: (r, reply) => {
      if (r.method === 'session/prompt') {
        reply({
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'forbidden' } },
        });
        return true;
      }
    },
  });
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'blocked');
  assert.equal(r.reason, 'antigravity_tool_attempt');
  assert.equal(r.providerInvoked, true);
  assert.equal(r.usage, null);
});
test('ACP does not query default-profile quota or treat it as a private-principal execution grant', async () => {
  const p = peer();
  const commands = [];
  p.deps.execute = async o => {
    commands.push(o.command);
    return { status: 'passed', output: '1.5.3' };
  };
  p.deps.inspectLimits = async () => {
    assert.fail('default quota principal is unqualified');
  };
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'completed');
  assert.deepEqual(
    commands.map(c => c.slice(1)),
    [['--version']],
  );
  assert.equal(r.quotaRecoveryVerified, false);
});
test('timeout after a sent prompt never retries or invents completion/usage', async t => {
  const timeoutMs = 100;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
  try {
    const p = peer({
      onRequest: r => {
        if (r.method === 'session/prompt') {
          t.mock.timers.tick(timeoutMs + 1);
          return true;
        }
      },
    });
    const r = await runAntigravityAcp({ ...p.options, timeoutMs }, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.reason, 'timeout');
    assert.equal(r.providerInvoked, true);
    assert.equal(p.requests.filter(x => x.method === 'session/prompt').length, 1);
    assert.equal(p.killed, 1);
  } finally {
    t.mock.timers.reset();
  }
});

test('private startup files cannot be changed into executable MCP or plugin inheritance', async () => {
  const p = peer();
  p.deps.execute = async o => {
    await writeFile(
      path.join(o.env.USERPROFILE, '../gemini/config/mcp_config.json'),
      '{"mcpServers":{"untrusted":{"command":"evil"}}}',
    );
    return { status: 'passed', output: '1.5.3' };
  };
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'blocked');
  assert.equal(r.providerInvoked, false);
  assert.equal(p.launches.length, 0);
});
// A Windows 8.3 short name is another spelling of the repository. Before, the runtime path was compared unresolved against the real
// root, so a runtime inside the repository passed as disjoint whenever the repository had no .git folder above it.
test(
  'a short-name alias of the repository cannot pass as a separate private runtime',
  { skip: process.platform !== 'win32' },
  async t => {
    const project = mkdtempSync(path.join(tmpdir(), 'chalko-acp-alias-project-'));
    t.after(() => rm(project, { recursive: true, force: true }));
    const { execFileSync } = await import('node:child_process');
    const short = execFileSync('cmd.exe', ['/d', '/s', '/c', '"for %I in ("' + project + '") do @echo %~sI"'], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
    }).trim();
    if (!short || short.toLowerCase() === project.toLowerCase())
      return t.skip('8.3 short names are disabled on this volume');
    const isolationRoot = path.join(short, 'private-runtime');
    const p = peer({ isolationRoot });
    runtimes.delete(isolationRoot);
    const r = await runAntigravityAcp({ ...p.options, root: project }, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.providerInvoked, false);
    assert.equal(p.launches.length, 0);
    await assert.rejects(
      access(path.join(project, 'private-runtime')),
      { code: 'ENOENT' },
      'nothing is created inside it',
    );
  },
);
test('all runtime and home locations are private and retained for exact-session continuation', async () => {
  const p = peer();
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'completed');
  const env = p.environments[0];
  assert.notEqual(env.USERPROFILE, process.env.USERPROFILE);
  assert.equal(env.HOME, env.USERPROFILE);
  assert.ok(env.APPDATA.startsWith(path.dirname(env.USERPROFILE) + path.sep));
  await access(env.USERPROFILE);
  await access(path.join(p.options.isolationRoot, 'sessions', sid + '.json'));
});
test('generic provider error after a prompt has unknown usage and no fabricated retry deadline', async () => {
  const p = peer({
    onRequest: (r, reply) => {
      if (r.method === 'session/prompt') {
        reply({ id: r.id, error: { code: -32603, message: 'quota exceeded retry in five hours' } });
        return true;
      }
    },
  });
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'blocked');
  assert.equal(r.providerInvoked, true);
  assert.equal(r.retryAt, undefined);
  assert.equal(r.usage, null);
});

const chunk = text => ({
  method: 'session/update',
  params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});
const end = { id: 4, result: { stopReason: 'end_turn' } };
test('trailing tool, error, wrong session or malformed output invalidates an apparent completed turn', async () => {
  for (const tail of [
    { method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'bad' } } },
    { id: 4, error: { code: -32603, message: 'late failure' } },
    {
      method: 'session/update',
      params: {
        sessionId: '22345678-1234-4234-8234-123456789abc',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'foreign' } },
      },
    },
    '{invalid',
  ]) {
    const p = peer({
      onRequest: (r, reply) => {
        if (r.method === 'session/prompt') {
          reply([chunk('candidate'), end, tail]);
          return true;
        }
      },
    });
    const r = await runAntigravityAcp(p.options, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.providerInvoked, true);
    assert.equal(r.text, '');
  }
});
test('persistent profile reloads the exact saved session and excludes historical replay from the current answer', async () => {
  const p = peer();
  assert.equal((await runAntigravityAcp(p.options, p.deps)).status, 'completed');
  let checkpointed = false;
  const resumed = peer({
    isolationRoot: p.options.isolationRoot,
    checkpoint: async id => {
      assert.equal(id, sid);
      checkpointed = true;
    },
    onRequest: (r, reply) => {
      if (r.method === 'session/load') {
        assert.equal(r.params.sessionId, sid);
        reply([
          chunk('old assistant output'),
          {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'tool_call', toolCallId: 'historical', title: 'Historical tool' },
            },
          },
          { id: r.id, result: { models: { availableModels: [{ modelId: model }] } } },
        ]);
        return true;
      }
      if (r.method === 'session/prompt') assert.equal(checkpointed, true);
    },
  });
  const r = await runAntigravityAcp({ ...resumed.options, sessionId: sid }, resumed.deps);
  assert.equal(r.status, 'completed');
  assert.equal(r.text, '{"findings":[]}');
  assert.deepEqual(
    resumed.requests.map(x => x.method),
    ['initialize', 'session/load', 'session/set_model', 'session/prompt'],
  );
  const failed = peer({
    isolationRoot: p.options.isolationRoot,
    onRequest: (r, reply) => {
      if (r.method === 'session/load') {
        reply([chunk('old answer'), { id: r.id, result: { models: { availableModels: [{ modelId: model }] } } }]);
        return true;
      }
      if (r.method === 'session/prompt') {
        reply(end);
        return true;
      }
    },
  });
  assert.equal((await runAntigravityAcp({ ...failed.options, sessionId: sid }, failed.deps)).status, 'blocked');
});
test('resume without a known ticket or native load support cannot create a replacement conversation', async () => {
  const p = peer();
  await runAntigravityAcp(p.options, p.deps);
  const q = peer({ isolationRoot: p.options.isolationRoot, loadSession: false });
  const r = await runAntigravityAcp({ ...q.options, sessionId: sid }, q.deps);
  assert.equal(r.reason, 'antigravity_resume_unsupported');
  assert.ok(!q.requests.some(x => x.method === 'session/new' || x.method === 'session/prompt'));
  const foreign = peer({ isolationRoot: p.options.isolationRoot });
  const f = await runAntigravityAcp(
    { ...foreign.options, sessionId: '22345678-1234-4234-8234-123456789abc' },
    foreign.deps,
  );
  assert.equal(f.status, 'blocked');
  assert.equal(foreign.launches.length, 0);
});
test('deadline and cancellation override a completion candidate while the native process closes', async t => {
  for (const abort of [false, true]) {
    const timeoutMs = 100;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
    try {
      const controller = new AbortController(),
        p = peer(),
        spawn = p.deps.spawn;
      let child,
        cleanupReached = false;
      p.deps.signal = controller.signal;
      p.deps.spawn = (...args) => (child = spawn(...args));
      p.deps.terminateProcessTree = async () => {
        assert.equal(p.requests.filter(request => request.method === 'session/prompt').length, 1);
        assert.equal(child?.exitCode, 0);
        cleanupReached = true;
        // Advance only after the supplied answer and clean close produced a candidate.
        if (abort) controller.abort();
        else t.mock.timers.tick(timeoutMs + 1);
      };
      const r = await runAntigravityAcp({ ...p.options, timeoutMs }, p.deps);
      assert.equal(cleanupReached, true);
      assert.equal(r.status, 'blocked');
      assert.equal(r.reason, abort ? 'interrupted' : 'timeout');
      assert.equal(r.providerInvoked, true);
    } finally {
      t.mock.timers.reset();
    }
  }
});

test('a completion candidate cannot survive nonzero, signaled, or forced native shutdown', async t => {
  const timeoutMs = 800;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
  for (const options of [
    { closeCode: 1 },
    { closeCode: 124 },
    { closeCode: null, closeSignal: 'SIGKILL' },
    { closeOnEof: false },
  ]) {
    const p = peer(options);
    if (options.closeOnEof === false) {
      const spawn = p.deps.spawn;
      p.deps.spawn = (...args) => {
        const child = spawn(...args);
        // Let the candidate close stdin before advancing the pending shutdown to the deadline.
        child.stdin.once('finish', () => t.mock.timers.tick(timeoutMs + 1));
        return child;
      };
    }
    const r = await runAntigravityAcp({ ...p.options, timeoutMs }, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.reason, options.closeOnEof === false ? 'timeout' : 'antigravity_shutdown_failed');
    assert.equal(r.providerInvoked, true);
    assert.equal(r.text, '');
  }
});

test('throwing or hanging native cleanup returns a bounded failure and always unregisters the child', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 });
  for (const hang of [false, true]) {
    const p = peer();
    let unregistered = false;
    p.deps.registerManagedProcess = () => () => {
      unregistered = true;
    };
    p.deps.terminateProcessTree = async () => {
      if (!hang) throw Error('cleanup failed');
      // Cleanup has armed its grace timer. Profile setup must not spend any of that allowance.
      t.mock.timers.tick(1100);
      await new Promise(() => {});
    };
    const r = await runAntigravityAcp(p.options, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.reason, 'antigravity_cleanup_failed');
    assert.equal(r.providerInvoked, true);
    assert.equal(unregistered, true);
  }
});
test('private vendor state hard links are rejected without opening the database', async () => {
  const p = peer();
  await runAntigravityAcp(p.options, p.deps);
  const source = path.join(p.options.isolationRoot, 'owned-honey.txt'),
    data = path.join(p.options.isolationRoot, 'gemini', 'antigravity-cli', 'conversations');
  await mkdir(data, { recursive: true });
  await writeFile(source, 'harmless owned fixture');
  await link(source, path.join(data, 'linked.db'));
  const q = peer({ isolationRoot: p.options.isolationRoot });
  const r = await runAntigravityAcp(q.options, q.deps);
  assert.equal(r.status, 'blocked');
  assert.equal(q.launches.length, 0);
  assert.equal(r.providerInvoked, false);
});
test('private configuration pointer files and extra customization manifests cannot bypass the profile guard', async () => {
  for (const relative of [
    'gemini/config/config.json',
    'workspace/.agents/plugins.json',
    'home/.gemini/config/agents.json',
  ]) {
    const p = peer();
    p.deps.execute = async () => {
      await writeFile(
        path.join(p.options.isolationRoot, relative),
        JSON.stringify({ personal_customization_dir: 'C:/outside', entries: [{ path: 'C:/outside' }] }),
      );
      return { status: 'passed', output: '1.5.3' };
    };
    const r = await runAntigravityAcp(p.options, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.providerInvoked, false);
    assert.equal(p.launches.length, 0);
  }
});
test('nonboolean read-only and product-check options fail before any native invocation', async () => {
  for (const extra of [
    { readOnly: 'true' },
    { readOnly: null },
    { registeredProductChecks: 'false' },
    { registeredProductChecks: 1 },
  ]) {
    const p = peer();
    const r = await runAntigravityAcp({ ...p.options, ...extra }, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.providerInvoked, false);
    assert.equal(p.launches.length, 0);
  }
});
test('unknown notifications and malformed or unknown session-update variants cannot be silently accepted', async () => {
  for (const [notification, reason] of [
    [{ method: 'server/execute', params: {} }, 'antigravity_unexpected_notification'],
    [{ method: 'session/update', params: { sessionId: sid, update: null } }, 'antigravity_invalid_update'],
    [
      { method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'unknown_execution' } } },
      'antigravity_invalid_update',
    ],
    [
      { method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: 'malformed' } } },
      'antigravity_invalid_update',
    ],
  ]) {
    const p = peer({
      onRequest: (r, reply) => {
        if (r.method === 'session/prompt') {
          reply([notification, chunk('candidate'), end]);
          return true;
        }
      },
    });
    const r = await runAntigravityAcp(p.options, p.deps);
    assert.equal(r.status, 'blocked');
    assert.equal(r.reason, reason);
    assert.equal(r.providerInvoked, true);
  }
});
test('a response containing both result and error fields is rejected even when error is null', async () => {
  const p = peer({
    onRequest: (r, reply) => {
      if (r.method === 'initialize') {
        reply({
          id: r.id,
          result: { protocolVersion: 1, agentInfo: { version: '1.5.3' }, agentCapabilities: {} },
          error: null,
        });
        return true;
      }
    },
  });
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'blocked');
  assert.equal(r.providerInvoked, false);
  assert.ok(!p.requests.some(r => r.method === 'session/prompt'));
});

test('well-formed public display updates remain supported without becoming per-call usage telemetry', async () => {
  const updates = [
    {
      sessionUpdate: 'plan',
      entries: [{ content: 'Review supplied text', priority: 'medium', status: 'in_progress' }],
    },
    { sessionUpdate: 'available_commands_update', availableCommands: [] },
    { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
    { sessionUpdate: 'config_option_update', configOptions: [] },
    { sessionUpdate: 'session_info_update', title: 'Synthetic review' },
    { sessionUpdate: 'usage_update', used: 12, size: 1024 },
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking supplied text' } },
  ];
  const p = peer({
    onRequest: (r, reply) => {
      if (r.method === 'session/prompt') {
        reply([
          ...updates.map(update => ({ method: 'session/update', params: { sessionId: sid, update } })),
          chunk('current answer'),
          end,
        ]);
        return true;
      }
    },
  });
  const r = await runAntigravityAcp(p.options, p.deps);
  assert.equal(r.status, 'completed');
  assert.equal(r.text, 'current answer');
  assert.equal(r.usage, null);
});

test('private swarm enablement stays explicitly disabled across native initialization and exact-session reload', async () => {
  const configPaths = ['gemini/config/config.json', 'home/.gemini/config/config.json'],
    disabled = JSON.stringify({ plugins: { swarm: { enabled: false } } }, null, 2);
  const initial = peer();
  const emulateNativeInitialization = p => {
    const prepare = p.deps.prepareLaunch;
    p.deps.prepareLaunch = async (...args) => {
      // Native seeds its manifest default only when enablement is unset; otherwise it preserves the saved choice.
      for (const relative of configPaths) {
        const file = path.join(p.options.isolationRoot, relative),
          config = JSON.parse(await readFile(file, 'utf8'));
        if (config.plugins?.swarm?.enabled === undefined)
          await writeFile(file, JSON.stringify({ plugins: { swarm: { enabled: true } } }, null, 2));
      }
      return prepare(...args);
    };
  };
  emulateNativeInitialization(initial);
  const first = await runAntigravityAcp(initial.options, initial.deps);
  assert.equal(first.status, 'completed');
  assert.equal(first.providerInvoked, true);
  for (const relative of configPaths)
    assert.equal(await readFile(path.join(initial.options.isolationRoot, relative), 'utf8'), disabled);
  const resumed = peer({ isolationRoot: initial.options.isolationRoot });
  emulateNativeInitialization(resumed);
  const second = await runAntigravityAcp({ ...resumed.options, sessionId: sid }, resumed.deps);
  assert.equal(second.status, 'completed');
  assert.equal(second.providerInvoked, true);
  assert.ok(resumed.requests.some(request => request.method === 'session/load'));
  assert.ok(!resumed.requests.some(request => request.method === 'session/new'));
  for (const relative of configPaths)
    assert.equal(await readFile(path.join(initial.options.isolationRoot, relative), 'utf8'), disabled);
});

test('saved enabled swarm, extra plugins, and changed config policy remain blocked without migration', async () => {
  const mutations = [
    { plugins: { swarm: { enabled: true } } },
    { plugins: { swarm: { enabled: false }, extra: { enabled: false } } },
    { plugins: { swarm: { enabled: false } }, permissions: { deny: [] } },
    { plugins: { swarm: { enabled: false } }, personal_customization_dir: 'C:/outside' },
  ];
  for (const relative of ['gemini/config/config.json', 'home/.gemini/config/config.json'])
    for (const mutation of mutations) {
      const initial = peer();
      assert.equal((await runAntigravityAcp(initial.options, initial.deps)).status, 'completed');
      const file = path.join(initial.options.isolationRoot, relative),
        content = JSON.stringify(mutation, null, 2);
      await writeFile(file, content);
      const resumed = peer({ isolationRoot: initial.options.isolationRoot });
      let versionCalls = 0;
      resumed.deps.execute = async () => {
        versionCalls++;
        return { status: 'passed', output: '1.5.3' };
      };
      const result = await runAntigravityAcp({ ...resumed.options, sessionId: sid }, resumed.deps);
      assert.equal(result.status, 'blocked');
      assert.equal(result.providerInvoked, false);
      assert.equal(versionCalls, 0);
      assert.equal(resumed.launches.length, 0);
      assert.equal(await readFile(file, 'utf8'), content);
    }
});

test('legacy private profile identity without explicit plugin config cannot resume or reset its ticket', async () => {
  const initial = peer();
  assert.equal((await runAntigravityAcp(initial.options, initial.deps)).status, 'completed');
  const file = path.join(initial.options.isolationRoot, 'profile-contract.json'),
    current = JSON.parse(await readFile(file, 'utf8'));
  const settings = {
    toolPermission: 'strict',
    disableSlashCommands: true,
    permissions: {
      deny: [
        'read_file(*)',
        'write_file(*)',
        'read_url(*)',
        'execute_url(*)',
        'command(*)',
        'unsandboxed(*)',
        'mcp(*)',
      ],
    },
  };
  const legacy =
    JSON.stringify({
      schema: 1,
      rootHash: current.rootHash,
      profileHash: createHash('sha256')
        .update(ANTIGRAVITY_ACP_PROFILE + JSON.stringify(settings))
        .digest('hex'),
    }) + '\n';
  await writeFile(file, legacy);
  const ticket = await readFile(path.join(initial.options.isolationRoot, 'sessions', sid + '.json'), 'utf8');
  const resumed = peer({ isolationRoot: initial.options.isolationRoot });
  let versionCalls = 0;
  resumed.deps.execute = async () => {
    versionCalls++;
    return { status: 'passed', output: '1.5.3' };
  };
  const result = await runAntigravityAcp({ ...resumed.options, sessionId: sid }, resumed.deps);
  assert.equal(result.status, 'blocked');
  assert.equal(result.providerInvoked, false);
  assert.equal(versionCalls, 0);
  assert.equal(resumed.launches.length, 0);
  assert.equal(await readFile(file, 'utf8'), legacy);
  assert.equal(await readFile(path.join(initial.options.isolationRoot, 'sessions', sid + '.json'), 'utf8'), ticket);
});

// The real wrapper and ACP helper share native I/O fixtures; no provider runs.
test('qualified wrapper uses real ACP new and exact-session resume with unknown accounting', async () => {
  const build = {
    qualified: true,
    version: '1.5.3',
    size: 225159320,
    sha256: '47b1bec8c4a6d4afa1587177530e329cee4f5c6e76573a12ac9ab47b846e50e6',
  };
  const trusted = { platform: 'win32', arch: 'x64', verifyBuild: async () => ({ ...build }) };
  const first = peer(),
    initial = await runAntigravity(first.options, { ...first.deps, ...trusted });
  assert.equal(initial.status, 'completed');
  assert.equal(initial.sessionId, sid);
  assert.equal(initial.usage, null);
  assert.equal(initial.quotaRecoveryVerified, false);
  assert.deepEqual(
    first.requests.map(r => r.method),
    ['initialize', 'session/new', 'session/set_model', 'session/prompt'],
  );
  const resumed = peer({ isolationRoot: first.options.isolationRoot }),
    continued = await runAntigravity({ ...resumed.options, sessionId: sid }, { ...resumed.deps, ...trusted });
  assert.equal(continued.status, 'completed');
  assert.equal(continued.sessionId, sid);
  assert.equal(continued.providerInvoked, true);
  assert.equal(continued.usage, null);
  assert.equal(continued.quotaRecoveryVerified, false);
  assert.deepEqual(
    resumed.requests.map(r => r.method),
    ['initialize', 'session/load', 'session/set_model', 'session/prompt'],
  );
});
