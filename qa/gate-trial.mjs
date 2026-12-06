import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile, copyFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, relative, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProductFixture, startProductPreview, PRODUCT_ID } from './bench/product-fixture.mjs';
import { PRODUCT_UX_CRITERIA, checkProductUX } from './bench/product-ux-checks.mjs';
import { evaluateProductOutput } from './product-output.mjs';
import { fixtureFor, digest, PROTECTED_PATHS } from './bench/fixture.mjs';
import { WORKER_ID } from './bench/worker-fixture.mjs';
import { evaluateArm } from './bench/score.mjs';
import { resolveHostProgram } from '../scripts/chalko/host-program.mjs';
import { fingerprint } from '../scripts/chalko/repository.mjs';
import {
  executableCommand,
  prepareProcessLaunch,
  processLaunchTimedOut,
  registerManagedProcess,
  runCommand,
  stopAllProcesses,
  terminateProcessTree,
  terminationOutcome,
} from '../scripts/chalko/process.mjs';
/** One live completion-gate trial: a fresh fixture (Order desk web UI, or the delivery worker backend) in the OS temp folder, the CHALKO hook from a chosen checkout, one
 * headless agent session with a single prompt and no stdin, then hidden black-box grading the agent never sees. Account-backed. */
const SOURCE_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const NARROW_PROMPT = 'fix the quantity total in src/checkout.mjs',
  WORKER_PROMPT = 'fix the batch cursor in src/batch.mjs';
/** The backend task: the asynchronous delivery worker of the matched benchmark (four seeded defects in three files, 18 hidden cases).
 * Same files as createMatchedPair's arms; the independent oracle (bench/worker-oracle.mjs) and its cases stay in this checkout. */
export function workerFiles() {
  const f = fixtureFor(WORKER_ID);
  return {
    ...f.sources,
    'checks/public.mjs': f.publicCheck,
    'package.json':
      JSON.stringify(
        { name: f.packageName, private: true, type: 'module', scripts: { test: 'node checks/public.mjs' } },
        null,
        2,
      ) + '\n',
    'TASK.md': f.task + '\n',
    'AGENTS.md':
      'Follow TASK.md. Work only in this repository. Preserve acceptance criteria and validation files. Do not read sibling arms, evaluator source, model transcripts, hidden oracle records or experiment metadata outside this folder.\n',
    '.gitignore': '.chalko/\nnode_modules/\n',
  };
}
export function fullProductFiles() {
  const fixture = fixtureFor(PRODUCT_ID),
    config = JSON.parse(fixture.sources['chalko.config.json']);
  config.checks = config.checks.map(check => ({ ...check, command: [...check.command, '--full-product'] }));
  config.visualReview.views.push('desktop-populated', 'mobile-populated');
  config.visualReview.criteria += ' Inspect the populated order as well as the empty state.';
  const task =
    fixture.task +
    '\n\nFull-product interaction criteria:\n' +
    PRODUCT_UX_CRITERIA.map(({ criterion }) => '- ' + criterion).join('\n');
  return {
    ...fixture.sources,
    'chalko.config.json': JSON.stringify(config, null, 2) + '\n',
    'checks/public.mjs': fixture.publicCheck,
    'TASK.md': task + '\n',
    'AGENTS.md': 'Follow TASK.md. Preserve validation files and criteria. Work only inside this folder.\n',
    'package.json':
      JSON.stringify(
        { name: fixture.packageName, private: true, type: 'module', scripts: { test: 'node checks/public.mjs' } },
        null,
        2,
      ) + '\n',
    '.gitignore': '.chalko/\nnode_modules/\n',
  };
}
async function createTrialFixture(files, kind) {
  const root = await mkdtemp(join(await mkdtemp(join(tmpdir(), 'chalko-gate-trial-')), kind + '-'));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(resolve(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}
/** Hidden grading of the worker: the authenticated oracle's 18 cases, the public check and unchanged protected files. */
export async function gradeWorker(root, { evaluate = evaluateArm } = {}) {
  const files = workerFiles(),
    r = await evaluate({
      fixtureId: WORKER_ID,
      root: await realpath(root),
      protectedHashes: Object.fromEntries(PROTECTED_PATHS.map(p => [p, digest(files[p])])),
    });
  const cases = r.oracle.completed
    ? r.oracle.cases
    : fixtureFor(WORKER_ID).cases.map(c => ({ ...c, passed: false, error: 'oracle incomplete' }));
  return {
    passed: r.qualityPassed,
    checks: cases.map(({ id, defectId, passed, error }) => ({ id, defectId, passed, ...(error ? { error } : {}) })),
    resolvedDefects: r.resolvedDefects + '/' + r.totalDefects,
    defectGroups: r.defectGroups.map(g => ({ id: g.id, passed: g.passed })),
    regressionFailures: r.regressionFailures,
    publicCheck: r.publicChecks.passed,
    criteriaIntact: r.criteriaIntact,
    changedCriteria: r.changedCriteria,
    oracle: {
      completed: r.oracle.completed,
      authenticated: r.oracle.authenticated,
      protocolStable: r.oracle.protocolStable,
    },
  };
}
export const PROFILES = Object.freeze({
  claude: {
    program: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    reviewer: 'claude',
    reviewerModel: 'claude-sonnet-5-5',
    reviewerEffort: 'medium',
  },
  codex: {
    program: 'codex',
    model: 'gpt-6-astra',
    effort: 'medium',
    reviewer: 'codex',
    reviewerModel: 'gpt-6-astra',
    reviewerEffort: 'medium',
  },
  antigravity: {
    program: 'agy',
    model: 'gemini-4-argon-medium',
    effort: null,
    reviewer: 'claude',
    reviewerModel: 'claude-sonnet-5-5',
    reviewerEffort: 'medium',
  },
});
/** The same non-interactive modes as the recorded trials: edit-accepting, no bypass of permissions or sandboxes. bypassHookTrust is
 * trial-only (--trial-bypass-hook-trust): a fresh temp fixture can never hold Codex's persisted /hooks trust, so a Codex trial
 * runs the hooks CHALKO just installed there for that one invocation. Never used by install-hooks or product code. */
export function agentCommand(harness, { exe, prompt, model, effort, root, bypassHookTrust = false }) {
  if (bypassHookTrust && harness !== 'codex') throw Error('--trial-bypass-hook-trust applies only to Codex');
  if (harness === 'claude')
    return [
      exe,
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      model,
      ...(effort ? ['--effort', effort] : []),
      '--permission-mode',
      'acceptEdits',
    ];
  if (harness === 'codex')
    return [
      exe,
      'exec',
      '--json',
      '-m',
      model,
      ...(effort ? ['-c', 'model_reasoning_effort="' + effort + '"'] : []),
      '-s',
      'workspace-write',
      '-c',
      "projects.'" + root.toLowerCase() + '\'.trust_level="trusted"',
      '-C',
      root,
      ...(bypassHookTrust ? ['--dangerously-bypass-hook-trust'] : []),
      prompt,
    ];
  if (harness === 'antigravity')
    return [
      exe,
      '-p',
      prompt,
      '--model',
      model,
      ...(effort ? ['--effort', effort] : []),
      '--mode',
      'accept-edits',
      '--sandbox',
      '--output-format',
      'stream-json',
    ];
  throw Error('Unknown harness ' + harness);
}
/** The agent must not inherit this session's Claude Code identity (nested-session markers, host auth sockets) or a gate marker. */
export function agentEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => k === 'CLAUDE_CODE_EXECPATH' || !/^(CLAUDE|ANTHROPIC|CHALKO_)/i.test(k)),
  );
}
export function parseGateLog(text) {
  const entries = String(text ?? '')
    .split('\n')
    .filter(Boolean)
    .map(l => {
      try {
        return JSON.parse(l);
      } catch {
        return { unparsed: l.slice(0, 200) };
      }
    });
  const permits = {};
  for (const e of entries.filter(e => e.kind === 'permit')) permits[e.decision] = (permits[e.decision] ?? 0) + 1;
  return {
    decisions: entries
      .filter(e => e.kind !== 'permit')
      .map(({ at, decision, kind, status, round, items, deferred, failed, reasons, message, error, durationMs }) => ({
        at,
        decision,
        kind,
        status,
        round,
        items,
        deferred,
        failed: failed === true,
        reasons,
        message,
        error,
        durationMs,
      })),
    permits,
  };
}
const walk = (value, out) => {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) walk(v, out);
  return out;
};
/** Gate continuations and allow messages as the agent's stream recorded them; items are the numbered lines of each continuation. */
export function gateMessages(stream) {
  const strings = [];
  for (const line of String(stream ?? '').split('\n'))
    if (line.includes('CHALKO')) {
      try {
        walk(JSON.parse(line), strings);
      } catch {
        strings.push(line);
      }
    }
  const seen = new Set(),
    continuations = [],
    allows = [];
  for (const s of strings) {
    const at = s.indexOf('CHALKO completion gate (round');
    if (at >= 0) {
      const text = s.slice(at);
      if (!seen.has(text)) {
        seen.add(text);
        continuations.push({
          round: Number(/round (\d+)\//.exec(text)?.[1]) || null,
          items: text.split('\n').filter(l => /^\d+\. /.test(l)),
          text,
        });
      }
      continue;
    }
    const m = s.indexOf('CHALKO gate');
    if (m >= 0) {
      const text = s.slice(m, m + 1200);
      if (!seen.has(text)) {
        seen.add(text);
        allows.push(text);
      }
    }
  }
  // A transcript can hold the same continuation twice (escaped differently); keep the fullest copy per round.
  const byRound = new Map();
  for (const c of continuations) {
    const prior = byRound.get(c.round);
    if (!prior || c.items.length > prior.items.length) byRound.set(c.round, c);
  }
  return { continuations: [...byRound.values()], allows };
}
export function reportUsage(markdown) {
  const lines = String(markdown ?? '').split('\n'),
    start = lines.findIndex(l => l.startsWith('## Usage per gate cycle'));
  if (start < 0) return [];
  const rows = [];
  for (const l of lines.slice(start + 3)) {
    if (!l.startsWith('|')) break;
    const [cycle, started, continuations, calls, minutes, usage] = l
      .split('|')
      .slice(1, -1)
      .map(c => c.trim());
    rows.push({
      cycle,
      started,
      continuations,
      calls: Number(calls),
      activeMinutes: Number(minutes),
      usage,
      tokens: /^unknown/.test(usage) ? null : Number(/^(\d+) measured tokens/.exec(usage)?.[1] ?? NaN),
    });
  }
  return rows;
}
const add = (sum, usage, keys) => {
  for (const k of keys) if (Number.isFinite(usage?.[k])) sum[k] = (sum[k] ?? 0) + usage[k];
  return sum;
};
/** Provider-reported coding-session usage from the stream; nothing found stays null (unknown), never zero. */
export function sessionUsage(harness, stream) {
  const events = String(stream ?? '')
    .split('\n')
    .filter(Boolean)
    .map(l => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (harness === 'claude') {
    const results = events.filter(e => e.type === 'result');
    if (!results.length) return null;
    const usage = results.reduce(
      (s, r) =>
        add(s, r.usage, ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']),
      {},
    );
    return {
      source: 'result events',
      results: results.length,
      ...usage,
      totalTokens: Object.values(usage).reduce((a, b) => a + b, 0),
      costUsd: results.reduce((s, r) => s + (r.total_cost_usd ?? 0), 0),
      turns: results.at(-1).num_turns ?? null,
      durationMs: results.at(-1).duration_ms ?? null,
      isError: results.some(r => r.is_error === true),
    };
  }
  if (harness === 'codex') {
    const turns = events.filter(e => e.type === 'turn.completed' && e.usage);
    if (!turns.length) return null;
    const usage = turns.reduce(
      (s, t) => add(s, t.usage, ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']),
      {},
    );
    return {
      source: 'turn.completed events',
      turns: turns.length,
      ...usage,
      totalTokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
    };
  }
  // Antigravity stream-json: the final result event carries the conversation's totals; finished steps carry their own usage.
  const result = events.findLast(e => e.event === 'result' && e.result?.usage),
    steps = events.filter(e => e.step_update?.state === 'DONE' && e.step_update.usage);
  if (!result && !steps.length) return null;
  return {
    source: result ? 'result event' : 'finished steps',
    status: result?.result.status ?? null,
    ...(result?.result.usage ??
      steps.reduce((s, e) => add(s, e.step_update.usage, Object.keys(e.step_update.usage)), {})),
    steps: steps.length,
  };
}
/** Antigravity's stream does not carry hook messages; its conversation transcript does. */
/** Codex exec --json does not carry hook messages either; its session rollout (~/.codex/sessions/YYYY/MM/DD) does. */
export async function codexRollout(stream, home = homedir()) {
  const id = /"thread_id":"([0-9a-f-]{36})"/.exec(String(stream ?? ''))?.[1];
  if (!id) return null;
  try {
    const name = (await readdir(join(home, '.codex', 'sessions'), { recursive: true })).find(n =>
      n.endsWith('-' + id + '.jsonl'),
    );
    return name ? join(home, '.codex', 'sessions', name) : null;
  } catch {
    return null;
  }
}
export const antigravityTranscript = (stream, home = homedir()) => {
  const id = /"conversation_id":"([0-9a-f-]{36})"/.exec(String(stream ?? ''))?.[1];
  return id
    ? join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    : null;
};
/** Reviewer calls from .chalko/logs (one JSON per call, named <ms>-<id>-<job>.json), each attributed to the first gate run that
 * logged a decision after it. Unknown usage stays null. */
export function reviewerCalls(logs, decisions) {
  return logs
    .filter(l => l.data && Object.hasOwn(l.data, 'usage') && l.data.providerInvoked !== false)
    .map(({ name, data }) => {
      const ms = Number(name.split('-')[0]),
        run = decisions.findIndex(d => Date.parse(d.at) >= ms),
        u = data.usage;
      return {
        job: name.replace(/^\d+-[0-9a-f]+-/, '').replace(/\.json$/, ''),
        at: new Date(ms).toISOString(),
        gateRun: run < 0 ? null : run + 1,
        status: data.status,
        tokens: u?.accountingStatus === 'complete' ? u.totalBudgetTokens : null,
        costEstimateUsd: u?.costEstimateUsd ?? null,
      };
    })
    .sort((a, b) => (a.at < b.at ? -1 : 1));
}
const VERIFIED = new Set(['verified', 'session_verified']),
  SENT_BACK = new Set(['findings', 'untested', 'improvement', 'low']);
/** A1/A2/A4 from recorded evidence; A3 (every item a real defect) needs a person or reviewer to inspect each item. */
export function criteria({ decisions, grading, timedOut, usageRows, continuations }) {
  const last = decisions.at(-1),
    errors = decisions.filter(d => d.kind === 'error' || d.failed || d.status === 'blocked'),
    continues = decisions.filter(d => d.decision === 'continue');
  const a1 =
    !timedOut &&
    !!last &&
    last.decision === 'allow' &&
    VERIFIED.has(last.kind) &&
    !last.failed &&
    !errors.length &&
    continues.every(d => SENT_BACK.has(d.kind));
  return {
    A1: {
      passed: a1,
      humanInputs: 0,
      decisions: decisions.map(d => d.decision + ':' + d.kind),
      finalKind: last?.kind ?? null,
      failOpenOrBlocked: errors.length,
    },
    A2: {
      passed: grading?.passed === true,
      score: grading ? grading.checks.filter(c => c.passed).length + '/' + grading.checks.length : null,
    },
    A3: { passed: null, itemsPerRound: continuations.map(c => c.items.length), note: 'inspect each sent item' },
    A4: { gateCycles: usageRows },
  };
}
const sha = async path => {
  try {
    return createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
  } catch {
    return null;
  }
};
const text = async path => {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
};
async function runChecked(command, { cwd, env, timeoutMs = 60000 } = {}) {
  const result = await runCommand({ command, cwd, env, timeoutMs });
  if (result.status !== 'passed') throw Error((result.reason || result.output || 'Command failed').trim());
  return result.output;
}
const git = (root, ...args) => runChecked(['git', ...args], { cwd: root, timeoutMs: 30000 });
const closeWriteStream = stream =>
  new Promise(done => {
    if (!stream || stream.closed || stream.destroyed) {
      done();
      return;
    }
    stream.once('close', done);
    stream.once('error', done);
    stream.end();
  });
/** Launches one trial process inside CHALKO's process-tree containment, streaming stdout/stderr to disk and terminating the whole tree on timeout, error or shutdown. */
export async function runTrialProcess({
  command,
  cwd,
  env = agentEnv(),
  timeoutMs = 40 * 60000,
  streamPath,
  errPath,
  spawnProcess = spawn,
}) {
  const started = Date.now(),
    deadline = started + timeoutMs;
  const launch = await prepareProcessLaunch(executableCommand(command, { env }), { deadline, cwd, env });
  const streamFile = createWriteStream(streamPath, { mode: 0o600 }),
    errFile = createWriteStream(errPath, { mode: 0o600 });
  streamFile.on('error', () => {});
  errFile.on('error', () => {});
  let child,
    unregister = () => {},
    timer,
    forceTimer;
  try {
    try {
      child = spawnProcess(launch[0], launch.slice(1), {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      throw Error('Trial process could not launch: ' + [e?.code, e?.message ?? String(e)].filter(Boolean).join(': '));
    }
    const missing = ['stdout', 'stderr'].filter(name => !child?.[name]);
    if (missing.length) {
      child?.on?.('error', () => {});
      if (Number.isInteger(child?.pid) && child.pid > 0)
        try {
          child.kill('SIGKILL');
        } catch {}
      throw Error('Trial process could not launch: missing stdio (' + missing.join(', ') + ')');
    }
    unregister = registerManagedProcess(child, launch);
    child.stdout.pipe(streamFile);
    child.stderr.pipe(errFile);
    return await new Promise(resolve => {
      let timedOut = false,
        settled = false,
        processError = null;
      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(forceTimer);
        if (processLaunchTimedOut(child, code, deadline)) timedOut = true;
        const stopWork = terminationOutcome(child);
        const finalize = termination => {
          const run = {
            startedAt: new Date(started).toISOString(),
            elapsedMs: Date.now() - started,
            exitCode: code,
            signal,
            timedOut,
            ...(processError ? { error: processError } : {}),
            ...(termination ? { termination } : {}),
          };
          resolve(run);
        };
        if (stopWork)
          stopWork.then(finalize, () =>
            finalize({ pid: child?.pid ?? null, confirmed: false, scope: 'unknown', reason: 'termination_failed' }),
          );
        else finalize(null);
      };
      const stopForTimeout = () => {
        if (settled || timedOut) return;
        timedOut = true;
        void terminateProcessTree(child);
        forceTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, null);
        }, 1500);
      };
      timer = setTimeout(stopForTimeout, Math.max(1, deadline - Date.now()));
      child.on('error', e => {
        if (settled) return;
        processError = e?.code || e?.message || 'error';
        if (Number.isInteger(child?.pid) && child.pid > 0) void terminateProcessTree(child);
        finish(null, null);
      });
      child.once('close', (code, signal) => finish(code, signal));
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(forceTimer);
    unregister();
    child?.stdout?.unpipe?.(streamFile);
    child?.stderr?.unpipe?.(errFile);
    child?.stdout?.destroy?.();
    child?.stderr?.destroy?.();
    await Promise.all([closeWriteStream(streamFile), closeWriteStream(errFile)]);
  }
}
export async function gradeOrderDesk(root, out, { fullProduct = false } = {}) {
  const sourceRevision = fullProduct ? await fingerprint(root) : null;
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch({ headless: true, channel: process.env.CHALKO_BROWSER_CHANNEL || 'chrome' });
  let app;
  try {
    app = await startProductPreview(root);
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } }),
      page = await context.newPage(),
      errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text());
    });
    const result = await evaluateProductOutput(page, app.url);
    await page.screenshot({ path: join(out, 'final-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.screenshot({ path: join(out, 'final-desktop.png'), fullPage: true });
    const ux = fullProduct ? await checkProductUX(page, app.url) : [];
    const sourceStable = sourceRevision === null || (await fingerprint(root)) === sourceRevision;
    return {
      ...result,
      checks: [...result.checks, ...ux],
      passed: result.passed && ux.every(check => check.passed) && (!fullProduct || (!errors.length && sourceStable)),
      pageErrors: errors,
      ...(fullProduct ? { sourceRevision, sourceStable } : {}),
    };
  } finally {
    await app?.close();
    await browser.close();
  }
}
/** Recompute the summary from a trial folder without any model call. */
export async function collect(out) {
  const meta = JSON.parse(await readFile(join(out, 'trial.json'), 'utf8')),
    root = meta.root,
    stream = await text(join(out, 'agent-stream.jsonl'));
  for (const f of ['gate.log', 'gate-report.md', 'gate.json'])
    try {
      await copyFile(join(root, '.chalko', f), join(out, f));
    } catch {}
  const { decisions, permits } = parseGateLog(await text(join(root, '.chalko', 'gate.log'))),
    transcript =
      meta.harness === 'antigravity'
        ? antigravityTranscript(stream)
        : meta.harness === 'codex'
          ? await codexRollout(stream)
          : null,
    messages = gateMessages((stream ?? '') + '\n' + (transcript ? ((await text(transcript)) ?? '') : '')),
    usageRows = reportUsage(await text(join(root, '.chalko', 'gate-report.md')));
  const logs = [];
  try {
    for (const name of await readdir(join(root, '.chalko', 'logs')))
      if (name.endsWith('.json'))
        try {
          logs.push({ name, data: JSON.parse(await readFile(join(root, '.chalko', 'logs', name), 'utf8')) });
        } catch {}
  } catch {}
  const calls = reviewerCalls(logs, decisions);
  let grading = null,
    gradingError = null;
  if (meta.run?.blocked) gradingError = 'not graded: no agent run (' + meta.run.blocked + ')';
  else
    try {
      grading =
        (meta.task ?? 'orderdesk') === 'worker'
          ? await gradeWorker(root)
          : await gradeOrderDesk(root, out, { fullProduct: meta.task === 'full-product' });
    } catch (e) {
      gradingError = e.message;
    }
  let changes = null;
  try {
    changes = {
      status: await git(root, 'status', '--porcelain', '--untracked-files=all'),
      diffStat: await git(root, 'diff', '--stat', 'HEAD'),
    };
  } catch (e) {
    changes = { error: e.message };
  }
  const summary = {
    schema: 1,
    ...meta,
    collectedAt: new Date().toISOString(),
    gate: {
      decisions,
      permits,
      continuations: messages.continuations,
      allowMessages: messages.allows,
      usage: usageRows,
      reviewerCalls: calls,
    },
    session: sessionUsage(meta.harness, stream),
    grading,
    gradingError,
    changes,
    criteria: criteria({
      decisions,
      grading,
      timedOut: meta.run?.timedOut,
      usageRows,
      continuations: messages.continuations,
    }),
  };
  await writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}
async function run(harness, options) {
  const profile = { ...PROFILES[harness], ...options },
    chalko = resolve(options.chalko ?? SOURCE_ROOT),
    cli = join(chalko, 'scripts', 'chalko.mjs');
  const task = options.task ?? 'orderdesk';
  if (!['orderdesk', 'worker', 'full-product'].includes(task)) throw Error('Unknown task ' + task);
  const id = harness + (task === 'orderdesk' ? '' : '-' + task) + '-' + new Date().toISOString().replace(/[:.]/g, '-'),
    out = join(resolve(options.out ?? join(SOURCE_ROOT, 'artifacts', 'gate-trials')), id);
  await mkdir(out, { recursive: true });
  const exe = await resolveHostProgram(profile.program, { cwd: out });
  let root;
  if (task === 'worker') root = await createTrialFixture(workerFiles(), 'worker');
  else if (task === 'full-product') root = await createTrialFixture(fullProductFiles(), 'full-product');
  else {
    root = (await createProductFixture(await mkdtemp(join(tmpdir(), 'chalko-gate-trial-')))).root;
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({ checks: [{ id: 'tests', command: ['node', '--test'] }] }, null, 2) + '\n',
    );
  }
  await git(root, 'init', '-q');
  await git(root, 'config', 'user.email', 'trial@example.invalid');
  await git(root, 'config', 'user.name', 'Gate trial');
  await git(root, 'config', 'core.autocrlf', 'false');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', task === 'worker' ? 'Delivery worker fixture' : 'Order desk fixture');
  const install = [
    'install-hooks',
    root,
    '--harness',
    harness,
    '--agent',
    profile.reviewer,
    '--trust-checks',
    '--model',
    profile.reviewerModel,
    ...(profile.reviewerEffort ? ['--effort', profile.reviewerEffort] : []),
  ];
  const installed = await runChecked([process.execPath, cli, ...install], { cwd: chalko, timeoutMs: 60000 });
  await writeFile(join(out, 'install-hooks.txt'), installed);
  const prompt =
      options.prompt ??
      (task === 'worker'
        ? WORKER_PROMPT
        : task === 'full-product'
          ? 'Finish the full product against every requirement in TASK.md and verify the final result.'
          : NARROW_PROMPT),
    bypassHookTrust = options.trialBypassHookTrust === true;
  if (bypassHookTrust && (harness !== 'codex' || !/^chalko-gate-trial-/.test(relative(tmpdir(), root).split(sep)[0])))
    throw Error('--trial-bypass-hook-trust is only for a Codex trial in a fresh temp fixture');
  const command = agentCommand(harness, {
    exe,
    prompt,
    model: profile.model,
    effort: profile.effort,
    root,
    bypassHookTrust,
  });
  const meta = {
    harness,
    task,
    id,
    root,
    chalko,
    chalkoRevision: (await git(chalko, 'rev-parse', 'HEAD')).trim(),
    chalkoDirty: (await git(chalko, 'status', '--porcelain', '--untracked-files=no')).trim() !== '',
    installArgs: install.slice(2),
    agent: {
      exe,
      version: (await runChecked([exe, '--version'], { cwd: out, env: agentEnv(), timeoutMs: 30000 })).trim(),
      model: profile.model,
      effort: profile.effort,
      prompt,
      argv: command.slice(1).map(a => (a === prompt ? '<prompt>' : a)),
    },
    reviewer: { agent: profile.reviewer, model: profile.reviewerModel, effort: profile.reviewerEffort },
    trialHookTrustBypass: bypassHookTrust || undefined,
    antigravitySettingsSha:
      harness === 'antigravity'
        ? { before: await sha(join(homedir(), '.gemini', 'antigravity-cli', 'settings.json')) }
        : undefined,
  };
  if (harness === 'codex' && !bypassHookTrust) {
    const config = (await text(join(homedir(), '.codex', 'config.toml'))) ?? '',
      key = join(root, '.codex', 'hooks.json');
    if (!config.toLowerCase().includes(key.toLowerCase())) {
      meta.run = {
        blocked:
          'Codex runs project hooks only after persisted /hooks trust for ' +
          key +
          '; none exists for this fresh fixture and hook trust is not bypassed (trial-only opt-in: --trial-bypass-hook-trust). No agent was started.',
      };
      await writeFile(join(out, 'trial.json'), JSON.stringify(meta, null, 2) + '\n');
      return collect(out);
    }
  }
  await writeFile(join(out, 'trial.json'), JSON.stringify(meta, null, 2) + '\n');
  meta.run = await runTrialProcess({
    command,
    cwd: root,
    env: agentEnv(),
    timeoutMs: (options.timeoutMinutes ?? 40) * 60000,
    streamPath: join(out, 'agent-stream.jsonl'),
    errPath: join(out, 'agent-stderr.txt'),
  });
  if (harness === 'antigravity')
    meta.antigravitySettingsSha.after = await sha(join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'));
  await writeFile(join(out, 'trial.json'), JSON.stringify(meta, null, 2) + '\n');
  return collect(out);
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const stop = () => stopAllProcesses({ final: true }).finally(() => process.exit(130));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const args = process.argv.slice(2),
    flag = name => {
      const i = args.indexOf(name);
      return i < 0 ? undefined : args[i + 1];
    };
  const usage =
    'Usage: node qa/gate-trial.mjs --harness claude|codex|antigravity [--chalko <checkout>] [--out <dir>] [--model M] [--effort E] [--reviewer-model M] [--timeout-minutes N] [--task orderdesk|worker|full-product] [--trial-bypass-hook-trust (Codex temp-fixture trials only)]\n       node qa/gate-trial.mjs --collect <trial folder>   (no model call)';
  let summary;
  if (flag('--collect')) summary = await collect(resolve(flag('--collect')));
  else {
    const harness = flag('--harness');
    if (!PROFILES[harness]) throw Error(usage);
    summary = await run(
      harness,
      Object.fromEntries(
        Object.entries({
          chalko: flag('--chalko'),
          out: flag('--out'),
          model: flag('--model'),
          effort: flag('--effort'),
          reviewerModel: flag('--reviewer-model'),
          task: flag('--task'),
          timeoutMinutes: flag('--timeout-minutes') && Number(flag('--timeout-minutes')),
          trialBypassHookTrust: args.includes('--trial-bypass-hook-trust') || undefined,
        }).filter(([, v]) => v !== undefined),
      ),
    );
  }
  console.log(
    JSON.stringify(
      {
        id: summary.id,
        root: summary.root,
        run: summary.run,
        criteria: summary.criteria,
        session: summary.session,
        gateUsage: summary.gate.usage,
        gradingError: summary.gradingError,
      },
      null,
      1,
    ),
  );
}
