import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep, delimiter } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createTask, readTaskSnapshot } from '../scripts/chalko/harness.mjs';
import { stopSupervisor, supervisorStatus } from '../scripts/chalko/supervisor.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../scripts/chalko.mjs', import.meta.url));
const sid = '12345678-1234-4234-8234-123456789abc';
const compiler = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const skipReason =
  process.platform !== 'win32'
    ? 'synthetic executable uses the Windows native CLI launcher'
    : !existsSync(compiler)
      ? 'Windows Framework64 C# compiler is unavailable'
      : false;

// This executable implements only the exact local CLI shapes used by CHALKO.
// It never starts, forwards to, or resolves the installed Codex executable.
const fakeCodexSource = String.raw`using System;
using System.IO;
using System.Linq;

class SyntheticCodex {
    static string StatePath { get { return Environment.GetEnvironmentVariable("CHALKO_TEST_CODEX_STATE"); } }
    static string Mode { get { return Environment.GetEnvironmentVariable("CHALKO_TEST_CODEX_MODE") ?? "preflight"; } }
    static string Sid = "12345678-1234-4234-8234-123456789abc";

    static void Append(string suffix, string value) {
        File.AppendAllText(StatePath + suffix, value + Environment.NewLine);
    }
    static int NextProbe() {
        string path = StatePath + ".probes";
        int count = File.Exists(path) ? Int32.Parse(File.ReadAllText(path)) : 0;
        count++;
        File.WriteAllText(path, count.ToString());
        return count;
    }
    static string QuotaResult(long reset) {
        return "{\"ordinaryUsageAllowed\":false,\"rateLimits\":{\"limitId\":\"codex\",\"normalModelSlug\":\"model-a\",\"primary\":{\"usedPercent\":100,\"resetsAt\":" + reset + "},\"secondary\":null,\"rateLimitReachedType\":\"rate_limit_reached\"}}";
    }
    static string ReadyResult() {
        return "{\"ordinaryUsageAllowed\":true,\"rateLimits\":{\"limitId\":\"codex\",\"normalModelSlug\":\"model-a\",\"primary\":{\"usedPercent\":10,\"resetsAt\":1},\"secondary\":null,\"rateLimitReachedType\":null}}";
    }
    static int RunProbe() {
        string line;
        while ((line = Console.ReadLine()) != null) {
            if (line.Contains("\"method\":\"initialize\"")) {
                Console.WriteLine("{\"id\":1,\"result\":{\"userAgent\":\"codex/0.167.0\"}}");
            } else if (line.Contains("\"method\":\"account/rateLimits/read\"")) {
                int count = NextProbe();
                bool quota = Mode == "preflight" ? count == 1 : count == 2;
                if (quota) {
                    long reset = DateTimeOffset.UtcNow.AddSeconds(6).ToUnixTimeSeconds();
                    Console.WriteLine("{\"id\":2,\"result\":" + QuotaResult(reset) + "}");
                    Append(".observations", "probe " + count + " synthetic quota");
                } else {
                    Console.WriteLine("{\"id\":2,\"result\":" + ReadyResult() + "}");
                    Append(".observations", "probe " + count + " synthetic ready");
                }
            }
        }
        return 0;
    }
    static int RunExec(string[] args) {
        string prompt = Console.In.ReadToEnd();
        bool resume = false;
        string resumedId = null;
        for (int i = 0; i + 1 < args.Length; i++) {
            if (args[i] == "resume") { resume = true; resumedId = args[i + 1]; break; }
        }
        Append(".exec", String.Join("\t", args));
        if (Mode != "preflight" && !resume) {
            Console.WriteLine("{\"type\":\"thread.started\",\"thread_id\":\"" + Sid + "\"}");
            Console.WriteLine("{\"type\":\"turn.failed\",\"error\":{\"message\":\"synthetic interrupted turn\"}}");
            return 1;
        }
        if (Mode != "preflight" && (!resume || resumedId != Sid)) {
            Console.Error.WriteLine("Synthetic Codex fixture rejected an unexpected resume request.");
            return 19;
        }
        string review = Environment.GetEnvironmentVariable("CHALKO_TEST_CODEX_REVIEW");
        string escaped = review.Replace("\\", "\\\\").Replace("\"", "\\\"");
        Console.WriteLine("{\"type\":\"thread.started\",\"thread_id\":\"" + Sid + "\"}");
        Console.WriteLine("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"" + escaped + "\"}}");
        Console.WriteLine("{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":20,\"output_tokens\":10}}");
        return 0;
    }
    static int Main(string[] args) {
        if (StatePath == null) return 98;
        if (Array.IndexOf(args, "mcp") >= 0) {
            Console.WriteLine("[]");
            return 0;
        }
        if (Array.IndexOf(args, "app-server") >= 0) return RunProbe();
        if (Array.IndexOf(args, "exec") >= 0) return RunExec(args);
        Console.Error.WriteLine("Unsupported synthetic Codex fixture command.");
        return 97;
    }
}`;

async function fixture(t, mode, maxTokens = null) {
  if (skipReason) {
    t.skip(skipReason);
    return null;
  }
  const base = await mkdtemp(join(tmpdir(), 'chalko-codex-supervisor-'));
  const root = join(base, 'project'),
    tools = join(base, 'tools');
  const source = join(base, 'synthetic-codex.cs'),
    binary = join(tools, 'codex.exe');
  const statePath = join(base, 'provider-state');
  await mkdir(root);
  await mkdir(tools);
  await writeFile(source, fakeCodexSource);
  await writeFile(join(root, 'sample.js'), 'export const answer = 42;\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node check.mjs' } }));
  await writeFile(join(root, 'check.mjs'), 'process.exit(0);\n');
  try {
    await exec(compiler, ['/nologo', '/target:exe', '/optimize+', '/out:' + binary, source], {
      timeout: 20000,
      windowsHide: true,
    });
  } catch (error) {
    await removeFixture(base);
    throw new Error(
      'Could not compile the synthetic Codex protocol fixture: ' +
        String(error.stdout || error.stderr || error.message).slice(0, 1000),
    );
  }
  const previous = {
    PATH: process.env.PATH,
    state: process.env.CHALKO_TEST_CODEX_STATE,
    mode: process.env.CHALKO_TEST_CODEX_MODE,
    review: process.env.CHALKO_TEST_CODEX_REVIEW,
  };
  process.env.PATH = tools + delimiter + (previous.PATH || '');
  process.env.CHALKO_TEST_CODEX_STATE = statePath;
  process.env.CHALKO_TEST_CODEX_MODE = mode;
  t.after(async () => {
    try {
      await stopSupervisor(root);
    } finally {
      process.env.PATH = previous.PATH ?? '';
      if (previous.state === undefined) delete process.env.CHALKO_TEST_CODEX_STATE;
      else process.env.CHALKO_TEST_CODEX_STATE = previous.state;
      if (previous.mode === undefined) delete process.env.CHALKO_TEST_CODEX_MODE;
      else process.env.CHALKO_TEST_CODEX_MODE = previous.mode;
      if (previous.review === undefined) delete process.env.CHALKO_TEST_CODEX_REVIEW;
      else process.env.CHALKO_TEST_CODEX_REVIEW = previous.review;
      await removeFixture(base);
    }
  });
  const task = await createTask(root, 'audit', {
    adapter: 'codex',
    trustChecks: true,
    concurrency: 1,
    maxAgentCalls: 4,
    maxMinutes: 2,
    maxTokens,
    reviewStrategy: 'combined-small',
  });
  const job = task.reviewJobs[0];
  process.env.CHALKO_TEST_CODEX_REVIEW = JSON.stringify({
    findings: [],
    summary: 'Synthetic local Codex protocol fixture',
    reviewedFiles: job.files,
    reviewedCriteria: job.criteriaFiles ?? [],
    ...(job.reviewObjectives ? { reviewedObjectives: job.reviewObjectives } : {}),
  });
  return { root, statePath, taskId: task.id };
}
function assertTempTarget(base) {
  const rel = relative(resolve(tmpdir()), resolve(base));
  assert.ok(
    rel &&
      !isAbsolute(rel) &&
      rel !== '..' &&
      !rel.startsWith('..' + sep) &&
      rel.startsWith('chalko-codex-supervisor-'),
    'fixture target must stay within its owned OS temp directory',
  );
}
async function removeFixture(base) {
  assertTempTarget(base);
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
async function invokeResume(root) {
  try {
    return {
      code: 0,
      ...(await exec(process.execPath, [cli, 'resume', root, '--background', '--json'], {
        cwd: root,
        timeout: 20000,
        maxBuffer: 300000,
        windowsHide: true,
        env: process.env,
      })),
    };
  } catch (error) {
    return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}
async function until(root, wanted, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const status = await supervisorStatus(root);
    if (['blocked', 'failed'].includes(status.phase) && !wanted(status))
      assert.fail('Supervisor entered ' + status.phase + ': ' + JSON.stringify(status));
    if (wanted(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail(
    'Supervisor did not reach its expected checkpoint; current status: ' + JSON.stringify(await supervisorStatus(root)),
  );
}
async function fileIfPresent(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}
async function startAndWaitForQuota(fx, expectedProviderCalls, expectedUnknownCalls) {
  const started = await invokeResume(fx.root);
  assert.equal(started.code, 2, started.stderr);
  assert.equal(JSON.parse(started.stdout).taskId, fx.taskId);
  await until(fx.root, status => status.phase === 'waiting_limit');
  const saved = await readTaskSnapshot(fx.root);
  assert.equal(saved.id, fx.taskId);
  assert.equal(saved.status, 'waiting_limit');
  assert.ok(Date.parse(saved.retryAt) > Date.now());
  assert.equal(saved.calls, expectedProviderCalls);
  assert.equal(saved.usage.unknownCalls, expectedUnknownCalls);
  return saved;
}

test(
  'synthetic Codex preflight quota resumes the same task without charging calls or unknown usage',
  { skip: skipReason },
  async t => {
    const fx = await fixture(t, 'preflight', 80);
    if (!fx) return;
    const waiting = await startAndWaitForQuota(fx, 0, 0);
    assert.equal(await fileIfPresent(fx.statePath + '.exec'), '', 'the quota preflight must not launch the model');
    assert.match(await fileIfPresent(fx.statePath + '.observations'), /probe 1 synthetic quota/);
    const terminal = await until(
      fx.root,
      status => ['complete', 'needs_review', 'blocked'].includes(status.phase),
      18000,
    );
    assert.equal(terminal.phase, 'complete', terminal.reason);
    const saved = await readTaskSnapshot(fx.root);
    assert.equal(saved.id, fx.taskId);
    assert.equal(saved.status, 'verified');
    assert.equal(saved.calls, 1);
    assert.equal(saved.usage.unknownCalls, 0);
    assert.equal(saved.usage.totalBudgetTokens, 30);
    assert.ok(Date.parse(waiting.retryAt) <= Date.now());
    assert.equal((await fileIfPresent(fx.statePath + '.exec')).trim().split(/\r?\n/).length, 1);
    assert.match(await fileIfPresent(fx.statePath + '.observations'), /probe 2 synthetic ready/);
  },
);

test(
  'synthetic Codex post-failure quota resumes the saved session when usage is uncapped and preserves unknown usage',
  { skip: skipReason },
  async t => {
    const fx = await fixture(t, 'failure', null);
    if (!fx) return;
    const waiting = await startAndWaitForQuota(fx, 1, 1);
    const first = (await fileIfPresent(fx.statePath + '.exec')).trim().split(/\r?\n/);
    assert.equal(first.length, 1);
    assert.ok(!first[0].split('\t').includes('resume'));
    const savedBefore = await readTaskSnapshot(fx.root);
    assert.equal(savedBefore.reviewJobs[0].sessionId, sid);
    assert.equal(savedBefore.pendingMutation, false);
    const terminal = await until(
      fx.root,
      status => ['complete', 'needs_review', 'blocked'].includes(status.phase),
      18000,
    );
    assert.equal(terminal.phase, 'complete', terminal.reason);
    const saved = await readTaskSnapshot(fx.root);
    assert.equal(saved.id, fx.taskId);
    assert.equal(saved.status, 'verified');
    assert.equal(saved.calls, 2);
    assert.equal(saved.usage.unknownCalls, 1, 'missing telemetry remains unknown after the resumed turn');
    const invocations = (await fileIfPresent(fx.statePath + '.exec')).trim().split(/\r?\n/);
    assert.equal(invocations.length, 2);
    assert.ok(invocations[1].split('\t').includes('resume'));
    assert.ok(invocations[1].split('\t').includes(sid));
    assert.match(await fileIfPresent(fx.statePath + '.observations'), /probe 3 synthetic ready/);
  },
);

test('synthetic Codex quota does not bypass the max-token unknown-usage guard', { skip: skipReason }, async t => {
  const fx = await fixture(t, 'failure', 80);
  if (!fx) return;
  const waiting = await startAndWaitForQuota(fx, 1, 1);
  const terminal = await until(
    fx.root,
    status => ['complete', 'needs_review', 'blocked'].includes(status.phase),
    18000,
  );
  assert.equal(terminal.phase, 'blocked');
  const saved = await readTaskSnapshot(fx.root);
  assert.equal(saved.id, fx.taskId);
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.usage.lastUnknownReason, 'Provider usage unavailable');
  assert.match(saved.stopReason, /usage unavailable/i);
  assert.match(saved.stopReason, /Incomplete review scopes:.*usage_limit_reached/i);
  assert.equal(saved.calls, 1);
  assert.equal(saved.usage.unknownCalls, 1);
  assert.ok(Date.parse(waiting.retryAt) <= Date.now());
  assert.equal(
    (await fileIfPresent(fx.statePath + '.exec')).trim().split(/\r?\n/).length,
    1,
    'the resumed provider call must not be dispatched past unknown usage',
  );
  assert.match(await fileIfPresent(fx.statePath + '.observations'), /probe 2 synthetic quota/);
  assert.doesNotMatch(await fileIfPresent(fx.statePath + '.observations'), /probe 3 synthetic ready/);
});
