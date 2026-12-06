import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, access, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { createTask, runTask, loadTask, saveTask, statusReport } from '../scripts/chalko/harness.mjs';
import { hash } from '../scripts/chalko/evidence.mjs';
import { protectedValidationFiles } from '../scripts/chalko/protection.mjs';
import { runAgent } from '../scripts/chalko/agents.mjs';
import { runSupervisor } from '../scripts/chalko/supervisor.mjs';
import { withVerdicts } from './support/prior-verdicts.mjs';
import { main } from '../scripts/chalko.mjs';

async function removeTemp(target, prefix) {
  const parent = await realpath(tmpdir()),
    actual = await realpath(target),
    path = relative(parent, actual);
  assert.ok(
    basename(actual).startsWith(prefix) && path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep),
    'fixture target must stay within its owned OS temp directory',
  );
  await rm(actual, { recursive: true, force: true });
}
async function fixture(t, { visual = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chalko-opencode-integration-'));
  t.after(() => removeTemp(root, 'chalko-opencode-integration-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  await writeFile(join(root, 'app.js'), 'export const answer=42;\n');
  if (visual)
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({
        checks: [{ id: 'runtime-ui', command: ['node', 'capture.mjs'] }],
        visualReview: {
          packet: '.chalko/captures/review.json',
          views: ['desktop'],
          criteria: 'Keep the declared desktop controls distinct.',
        },
      }),
    );
  return root;
}

const passed = async ({ command }) => ({
  command,
  status: 'passed',
  exitCode: 0,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  output: 'synthetic check',
});
function reviewText(prompt) {
  const paths = JSON.parse(prompt.split('Assigned paths: ')[1].split('\n')[0]);
  const criteria = JSON.parse(prompt.split('Required criteria paths: ')[1].split('\n')[0]);
  const objectives = JSON.parse(prompt.match(/reviewedObjectives: (\[[^\]]+\])/)[1]);
  return JSON.stringify({
    findings: [],
    summary: 'Synthetic inline source review',
    reviewedFiles: paths,
    reviewedCriteria: criteria,
    reviewedObjectives: objectives,
    unreviewed: [],
    coverageLimits: [],
    priorFindings: [],
  });
}

test('OpenCode keeps the exact assigned prompt, model, and native session across a persisted quota-wait reload', async t => {
  const root = await fixture(t),
    model = 'opencode/big-pickle';
  const state = await createTask(root, 'audit', {
    adapter: 'opencode',
    models: { standard: { model } },
    trustChecks: true,
    concurrency: 1,
  });
  assert.equal(state.options.reviewContext, 'inline-small');
  assert.equal(state.options.repairStrategy, 'proposal');
  const invocations = [];
  const invokeAgent = async options => {
    invocations.push(options);
    if (invocations.length === 1) {
      await options.onSession('ses_native01');
      return {
        status: 'quota',
        providerInvoked: true,
        reason: 'api_rate_limit',
        retryAt: new Date(Date.now() + 60_000).toISOString(),
        sessionId: 'ses_native01',
        usage: null,
        text: '',
        command: ['opencode', 'run', '--format', 'json'],
        exitCode: 1,
      };
    }
    return {
      status: 'completed',
      providerInvoked: true,
      sessionId: options.sessionId,
      usage: null,
      text: reviewText(options.prompt),
      command: ['opencode', 'run', '--format', 'json'],
      exitCode: 0,
    };
  };
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.usage.unknownCalls, 1);
  assert.equal(state.reviewJobs[0].sessionId, 'ses_native01');
  assert.equal(state.reviewJobs[0].quotaRoute.model, model);
  const stored = await loadTask(root);
  stored.retryAt = new Date(Date.now() - 1).toISOString();
  await saveTask(stored);
  const resumed = await loadTask(root);
  await runTask(resumed, { executeCheck: passed, invokeAgent });
  assert.equal(resumed.status, 'verified', resumed.stopReason);
  assert.equal(invocations.length, 2);
  assert.equal(invocations[0].model, model);
  assert.equal(invocations[1].model, model);
  assert.equal(invocations[0].effort, undefined);
  assert.equal(invocations[1].effort, undefined);
  assert.equal(invocations[1].sessionId, 'ses_native01');
  assert.equal(invocations[1].prompt, invocations[0].prompt);
  assert.equal(resumed.usage.unknownCalls, 2);
});

test(
  'synthetic local OpenCode quota resumes a saved repair proposal through the supervisor and verifies the host-applied edit',
  { skip: process.platform === 'darwin' && 'OpenCode is not qualified on macOS' },
  async t => {
    const base = await mkdtemp(join(tmpdir(), 'chalko-opencode-repair-'));
    t.after(() => removeTemp(base, 'chalko-opencode-repair-'));
    const root = join(base, 'project'),
      checks = join(root, 'checks');
    await mkdir(checks, { recursive: true });
    const original = 'export const answer = 42;\n',
      replacement = 'export const answer = 43;\n';
    const digest = source => createHash('sha256').update(source).digest('hex');
    await writeFile(join(root, 'app.mjs'), original);
    await writeFile(
      join(checks, 'contract.mjs'),
      `import assert from 'node:assert/strict';import{answer}from'../app.mjs';assert.equal(answer,43);\n`,
    );
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({ checks: [{ id: 'contract', command: [process.execPath, 'checks/contract.mjs'] }] }),
    );
    const counter = join(base, 'calls.txt'),
      receiptPrefix = join(base, 'receipt-'),
      cli = join(base, 'fixture-opencode.mjs'),
      expectedHash = digest(original);
    const cliSource = `import{readFile,writeFile}from'node:fs/promises';
const counter=${JSON.stringify(counter)},receiptPrefix=${JSON.stringify(receiptPrefix)},project=${JSON.stringify(root)},expectedHash=${JSON.stringify(expectedHash)},replacement=${JSON.stringify(replacement)};
const index=Number(await readFile(counter,'utf8').catch(()=> '0'));await writeFile(counter,String(index+1));
let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
const args=process.argv.slice(2),model=args[args.indexOf('--model')+1],sessionAt=args.indexOf('--session'),sessionArg=sessionAt<0?null:args[sessionAt+1];
await writeFile(receiptPrefix+index+'.json',JSON.stringify({prompt,args,model,sessionArg}));
const session=['ses_review01','ses_plan01','ses_plan01','ses_review02'][index];
const emit=value=>console.log(JSON.stringify(value));
const cfg=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.opencode.options;
let response;
try{response=await fetch(cfg.baseURL+'/chat/completions',{method:'POST',headers:{'content-type':'application/json',...cfg.headers,'x-opencode-session':session,authorization:'Bearer public'},body:JSON.stringify({model:'big-pickle',stream:true,messages:[{role:'user',content:prompt}]})});await response.arrayBuffer();}
catch(error){if(index!==1)throw error;}
if(index!==1&&response?.status>=200&&response?.status<300){
 let text;
 if(index===2)text=JSON.stringify({edits:[{path:'app.mjs',expectedHash,content:replacement}],summary:'Synthetic bounded local proposal'});
 else{
  const files=JSON.parse(prompt.split('Assigned paths: ')[1].split('\\n')[0]);
  const criteria=JSON.parse(prompt.split('Required criteria paths: ')[1].split('\\n')[0]);
  const objectives=JSON.parse(prompt.match(/reviewedObjectives: (\\[[^\\]]+\\])/)[1]);
  const broken=prompt.includes('export const answer = 42;');
  const findings=broken?[{title:'Wrong exported answer',severity:'high',path:'app.mjs',line:1,expected:'43',actual:'42',reproduction:['Run checks/contract.mjs'],evidence:['app.mjs:1 exports 42']}]:[];
  text=JSON.stringify({findings,summary:'Synthetic local protocol review',reviewedFiles:files,reviewedCriteria:criteria,reviewedObjectives:objectives,unreviewed:[],coverageLimits:[],priorFindings:[]});
 }
 emit({type:'step_start',sessionID:session,part:{id:'step-start',type:'step-start'}});
 emit({type:'text',sessionID:session,part:{id:'text',type:'text',text}});
 emit({type:'step_finish',sessionID:session,part:{id:'step-finish',type:'step-finish',reason:'stop',tokens:{input:17,output:4,reasoning:0,cache:{read:0,write:0}}}});
}
`;
    await writeFile(cli, cliSource);
    const model = 'opencode/big-pickle',
      state = await createTask(root, 'fix', {
        adapter: 'opencode',
        models: { standard: { model } },
        trustChecks: true,
        repairStrategy: 'proposal',
        concurrency: 1,
        maxAgentCalls: 8,
        maxMinutes: 2,
      });
    assert.equal(state.options.maxTokens, null);
    const protectedPaths = await protectedValidationFiles(state.manifest);
    assert.ok(protectedPaths.includes('checks/contract.mjs'));
    const protectedBefore = Object.fromEntries(
      await Promise.all(protectedPaths.map(async path => [path, digest(await readFile(join(root, path)))])),
    );
    const relayCalls = [],
      invocations = [],
      deps = {
        command: [process.execPath, cli],
        isolationRoot: join(base, 'private-runtime'),
        relayUpstream: 'http://127.0.0.1:4147/v1/chat/completions',
        inspectVersion: async () => ({ status: 'passed', output: '1.18.31' }),
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ProgramData: join(base, 'managed-opencode'),
        },
        now: () => Date.now(),
        fetchApi: async (url, init) => {
          relayCalls.push({ url, init, body: JSON.parse(Buffer.from(init.body).toString('utf8')) });
          if (relayCalls.length === 2)
            return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded' } }), {
              status: 429,
              headers: { 'content-type': 'application/json', 'Retry-After': '1' },
            });
          return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      };
    const invokeAgent = async options => {
      invocations.push({
        purpose: options.purpose,
        model: options.model,
        tier: options.tier,
        effort: options.effort,
        prompt: options.prompt,
        sessionId: options.sessionId,
      });
      const result = await runAgent(options, deps);
      if (options.purpose === 'inline-review' && result.status === 'completed') {
        const broken = (await readFile(join(root, 'app.mjs'), 'utf8')).includes('answer = 42');
        return withVerdicts(options.prompt, result, () => broken);
      }
      return result;
    };
    await runTask(state, { invokeAgent });
    assert.equal(state.status, 'waiting_limit', state.stopReason);
    assert.equal(state.pendingMutation, false);
    assert.equal(state.iterations, 0);
    assert.equal(state.repairs.length, 0);
    assert.ok(state.findings.some(f => f.path === 'app.mjs' && f.status !== 'resolved'));
    assert.equal(state.reviewJobs[0].sessionId, 'ses_review01');
    assert.equal(state.repairPlanJob.sessionId, 'ses_plan01');
    assert.equal(state.repairPlanJob.quotaRoute.model, model);
    assert.equal(state.usage.unknownCalls, 2);
    const saved = await loadTask(root);
    assert.equal(saved.status, 'waiting_limit');
    assert.equal(saved.repairPlanJob.sessionId, 'ses_plan01');
    assert.equal(saved.options.maxTokens, null);
    const remaining = Math.max(0, Date.parse(saved.retryAt) - Date.now());
    assert.ok(remaining <= 1500, 'the local fixture must use only a short bounded Retry-After');
    if (remaining) await new Promise(resolve => setTimeout(resolve, remaining + 20));
    let resumedState;
    const supervisor = await runSupervisor(root, {
      maxRestarts: 0,
      invoke: async resumeRoot => {
        assert.equal(resumeRoot, root);
        resumedState = await loadTask(root);
        await runTask(resumedState, { invokeAgent });
        return { code: resumedState.status === 'verified' ? 0 : resumedState.status === 'needs_review' ? 2 : 3 };
      },
    });
    assert.equal(supervisor.phase, 'complete', supervisor.reason);
    assert.equal(supervisor.taskId, state.id);
    const final = await loadTask(root),
      report = await statusReport(final);
    assert.equal(final.status, 'verified', final.stopReason);
    assert.equal(report.gate.status, 'Verified');
    assert.equal(final.calls, 4);
    assert.equal(final.usage.unknownCalls, 4);
    assert.equal(final.repairs.length, 1);
    assert.equal(final.repairs[0].method, 'proposal');
    assert.equal(final.repairs[0].application.written[0].toHash, digest(replacement));
    assert.equal(await readFile(join(root, 'app.mjs'), 'utf8'), replacement);
    assert.ok(
      report.checks.some(
        check =>
          check.id === 'contract' &&
          check.current &&
          check.evidence?.status === 'passed' &&
          check.evidence.exitCode === 0,
      ),
    );
    assert.ok(
      final.reviews.some(review => review.priorVerdicts && Object.values(review.priorVerdicts).includes('resolved')),
    );
    const finalProtected = await protectedValidationFiles(final.manifest);
    assert.deepEqual(finalProtected, protectedPaths);
    const protectedAfter = Object.fromEntries(
      await Promise.all(finalProtected.map(async path => [path, digest(await readFile(join(root, path)))])),
    );
    assert.deepEqual(protectedAfter, protectedBefore);
    const records = await Promise.all(
      [1, 2].map(index => readFile(receiptPrefix + index + '.json', 'utf8').then(JSON.parse)),
    );
    assert.equal(records[0].prompt, records[1].prompt);
    assert.equal(records[0].model, model);
    assert.equal(records[1].model, model);
    assert.equal(records[0].sessionArg, null);
    assert.equal(records[1].sessionArg, 'ses_plan01');
    assert.equal(records[0].args.includes('--variant'), false);
    assert.equal(records[1].args.includes('--variant'), false);
    assert.equal(relayCalls.length, 4);
    assert.ok(relayCalls.every(call => call.url === 'http://127.0.0.1:4147/v1/chat/completions'));
    assert.equal(relayCalls[1].body.model, 'big-pickle');
    assert.equal(relayCalls[1].body.stream, true);
    assert.equal(relayCalls[1].body.tools, undefined);
    assert.equal(relayCalls[1].body.messages[0].content, records[0].prompt);
    assert.equal(relayCalls[2].body.messages[0].content, records[1].prompt);
    assert.equal(relayCalls[1].init.headers['x-opencode-session'], 'ses_plan01');
    assert.equal(relayCalls[2].init.headers['x-opencode-session'], 'ses_plan01');
    assert.equal(relayCalls[1].init.headers.authorization, undefined);
    assert.equal(relayCalls[2].init.headers.authorization, undefined);
    const plans = invocations.filter(call => call.purpose === 'edit-proposal');
    assert.equal(plans.length, 2);
    assert.equal(plans[0].prompt, plans[1].prompt);
    assert.equal(plans[0].model, plans[1].model);
    assert.equal(plans[0].tier, plans[1].tier);
    assert.equal(plans[0].effort, undefined);
    assert.equal(plans[1].effort, undefined);
    assert.equal(plans[0].sessionId, undefined);
    assert.equal(plans[1].sessionId, 'ses_plan01');
    assert.equal(Number(await readFile(counter, 'utf8')), 4);
  },
);

test('CLI rejects OpenCode token caps, effort variants, and native repair before creating a task', async t => {
  const root = await fixture(t),
    base = ['--agent', 'opencode', '--model', 'opencode/big-pickle'];
  await assert.rejects(main(['audit', root, ...base, '--max-tokens', '100']), /--max-tokens is unavailable/);
  await assert.rejects(main(['audit', root, ...base, '--effort', 'medium']), /effort variants are not qualified/);
  await assert.rejects(main(['fix', root, ...base, '--repair-strategy', 'native']), /proposal repair only/);
  await assert.rejects(access(join(root, '.chalko')));
});

test('CLI help scopes OpenCode to inline review and proposal repair while hook adapters stay unchanged', async () => {
  const log = console.log;
  let help = '';
  console.log = (...values) => {
    help += values.join(' ') + '\n';
  };
  try {
    await main(['--help']);
  } finally {
    console.log = log;
  }
  assert.match(help, /--agent claude\|codex\|antigravity\|antigravity-sdk\|api\|opencode/);
  assert.match(help, /OpenCode requires inline-small/);
  assert.match(help, /OpenCode uses proposal repair only/);
  assert.match(help, /Requires --model opencode\/<built-in-model>/);
  assert.match(help, /--max-tokens N.*unsupported by OpenCode/);
  assert.match(help, /--effort LEVEL.*unsupported by OpenCode/);
  assert.match(help, /OpenCode usage is unknown; no credentials are passed; declared visual review blocks/);
  assert.match(help, /doctor \[folder\] \[--agent codex\|claude\|antigravity\]/);
  assert.match(help, /gate --harness claude\|codex\|antigravity/);
  assert.doesNotMatch(help, /gate --harness [^\n]*opencode/);
});

test('OpenCode requires an explicit built-in-provider model before review dispatch', async t => {
  const root = await fixture(t);
  await assert.rejects(createTask(root, 'audit', { adapter: 'opencode' }), /explicit OpenCode model/);
  await assert.rejects(
    createTask(root, 'audit', { adapter: 'opencode', models: { standard: { model: 'other/model' } } }),
    /opencode\/\<built-in-model\>/i,
  );
  await assert.rejects(
    createTask(root, 'audit', { adapter: 'opencode', models: { standard: { model: 'opencode/not-anonymous-model' } } }),
    /Supported IDs: opencode\/big-pickle/,
  );
  await assert.rejects(access(join(root, '.chalko')));
});

test('changing the OpenCode model invalidates saved clean reviews and starts a fresh native session', async t => {
  const root = await fixture(t),
    firstModel = 'opencode/big-pickle',
    nextModel = 'opencode/nemotron-3-ultra-free';
  const state = await createTask(root, 'audit', {
    adapter: 'opencode',
    models: { standard: { model: firstModel } },
    trustChecks: true,
    concurrency: 1,
  });
  let firstSession;
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async options => {
      firstSession = options.sessionId;
      await options.onSession('ses_modelold01');
      return {
        status: 'completed',
        providerInvoked: true,
        sessionId: 'ses_modelold01',
        usage: null,
        text: reviewText(options.prompt),
        command: [],
        exitCode: 0,
      };
    },
  });
  assert.equal(state.status, 'verified');
  const oldScope = state.reviewJobs[0].scopeHash;
  assert.equal(state.reviews.length, 1);
  assert.equal(state.reviews[0].sessionId, 'ses_modelold01');
  const changed = await loadTask(root);
  changed.options.models.standard.model = nextModel;
  await saveTask(changed);
  const resumed = await loadTask(root),
    calls = [];
  await runTask(resumed, {
    executeCheck: passed,
    invokeAgent: async options => {
      calls.push(options);
      return {
        status: 'completed',
        providerInvoked: true,
        usage: null,
        text: reviewText(options.prompt),
        command: [],
        exitCode: 0,
      };
    },
  });
  assert.equal(resumed.status, 'verified', resumed.stopReason);
  assert.notEqual(resumed.reviewJobs[0].scopeHash, oldScope);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, nextModel);
  assert.equal(calls[0].sessionId, undefined);
  assert.equal(resumed.reviews.length, 1);
  assert.equal(resumed.reviews[0].scopeHash, resumed.reviewJobs[0].scopeHash);
  assert.equal(resumed.reviews[0].sessionId, undefined);
  assert.equal(firstSession, undefined);
  assert.equal(resumed.usage.unknownCalls, 2);
});

test('OpenCode model change replaces the persisted repair-plan session and route', async t => {
  const root = await fixture(t),
    firstModel = 'opencode/big-pickle',
    nextModel = 'opencode/nemotron-3-ultra-free';
  const state = await createTask(root, 'fix', {
    adapter: 'opencode',
    models: { standard: { model: firstModel } },
    trustChecks: true,
    repairStrategy: 'proposal',
    concurrency: 1,
    maxAgentCalls: 8,
  });
  const invocations = [];
  let reviewCount = 0,
    proposalCount = 0;
  const invokeAgent = async options => {
    invocations.push(options);
    if (options.purpose === 'inline-review') {
      const data = JSON.parse(reviewText(options.prompt));
      if (reviewCount++ === 0)
        data.findings = [
          {
            path: 'app.js',
            line: 1,
            title: 'Wrong answer',
            severity: 'high',
            expected: '43',
            actual: '42',
            reproduction: ['Read the exported answer'],
            evidence: ['app.js:1 exports 42'],
          },
        ];
      return withVerdicts(
        options.prompt,
        { status: 'completed', providerInvoked: true, usage: null, text: JSON.stringify(data) },
        () => true,
      );
    }
    assert.equal(options.purpose, 'edit-proposal');
    proposalCount++;
    if (proposalCount === 1) {
      await options.onSession('ses_planold01');
      return {
        status: 'quota',
        providerInvoked: true,
        sessionId: 'ses_planold01',
        reason: 'api_rate_limit',
        retryAt: new Date(Date.now() + 60000).toISOString(),
        usage: null,
        text: '',
      };
    }
    return {
      status: 'blocked',
      providerInvoked: false,
      reason: 'synthetic provider stop',
      sessionId: options.sessionId,
      usage: null,
      text: '',
    };
  };
  await runTask(state, { executeCheck: passed, invokeAgent });
  assert.equal(state.status, 'waiting_limit');
  assert.equal(state.repairPlanJob.sessionId, 'ses_planold01');
  assert.equal(state.repairPlanJob.modelsHash, hash(state.options.models));
  const stored = await loadTask(root);
  stored.options.models.standard.model = nextModel;
  stored.retryAt = new Date(0).toISOString();
  await saveTask(stored);
  const resumed = await loadTask(root);
  await runTask(resumed, { executeCheck: passed, invokeAgent });
  assert.equal(resumed.status, 'blocked');
  const freshReview = invocations.filter(options => options.purpose === 'inline-review').at(-1);
  const freshPlan = invocations.filter(options => options.purpose === 'edit-proposal').at(-1);
  assert.equal(freshReview.model, nextModel);
  assert.equal(freshReview.sessionId, undefined);
  assert.equal(freshPlan.model, nextModel);
  assert.equal(freshPlan.sessionId, undefined);
  assert.equal(resumed.repairPlanJob.adapter, 'opencode');
  assert.equal(resumed.repairPlanJob.modelsHash, hash(resumed.options.models));
  assert.equal(resumed.repairPlanJob.sessionId, undefined);
  assert.equal(resumed.repairPlanJob.quotaRoute, undefined);
  assert.equal(proposalCount, 2);
});

test('OpenCode missing inline context blocks after one diagnostic call without repeating the same snapshot', async t => {
  const root = await fixture(t),
    state = await createTask(root, 'audit', {
      adapter: 'opencode',
      models: { standard: { model: 'opencode/big-pickle' } },
      trustChecks: true,
      concurrency: 1,
    });
  let calls = 0;
  await runTask(state, {
    executeCheck: passed,
    invokeAgent: async () => {
      calls++;
      return {
        status: 'completed',
        providerInvoked: true,
        usage: null,
        text: JSON.stringify({ needsContext: true, reason: 'The bounded snapshot lacks one required source detail.' }),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(state.calls, 1);
  assert.equal(state.usage.unknownCalls, 1);
  assert.equal(state.status, 'blocked');
  assert.match(
    state.stopReason,
    /OpenCode review needs supporting context: The bounded snapshot lacks one required source detail/,
  );
  assert.equal(state.reviews.length, 0);
  assert.equal(state.reviewFailures.length, 1);
  assert.equal(state.reviewJobs[0].nativeReviewRequired, false);
  assert.equal(
    state.events.some(event => event.type === 'review-context-requested'),
    false,
  );
  assert.notEqual((await statusReport(state)).gate.status, 'Verified');
});

test('OpenCode dispatch rejects native tools, every visual transport shape, caps, budget and unqualified effort; false checks stay disabled', async () => {
  const base = {
    adapter: 'opencode',
    purpose: 'inline-review',
    readOnly: true,
    model: 'opencode/big-pickle',
    root: '',
    prompt: 'Synthetic wrapper guard fixture',
  };
  const disabled = await runAgent({ ...base, registeredProductChecks: false });
  assert.equal(disabled.providerInvoked, false);
  assert.equal(
    disabled.reason,
    'opencode_model_or_prompt_invalid',
    'false must pass the wrapper gate and reach bounded adapter preflight',
  );
  for (const override of [
    { registeredProductChecks: true },
    { registeredProductChecks: 'false' },
    { imageInputs: [] },
    { imagePaths: [] },
    { imageContent: [] },
    { imageReceipts: [] },
    { maxTokens: 64 },
    { maxBudgetUsd: 1 },
    { effort: 'high' },
    { purpose: 'visual-review' },
    { purpose: 'visual-diagnosis' },
  ]) {
    const result = await runAgent({ ...base, ...override });
    assert.equal(result.status, 'blocked', JSON.stringify(override));
    assert.equal(result.providerInvoked, false, JSON.stringify(override));
    assert.notEqual(result.reason, 'opencode_model_or_prompt_invalid', JSON.stringify(override));
  }
});

test('declared visual criteria stay intact and block OpenCode at task creation and resume', async t => {
  const root = await fixture(t, { visual: true }),
    configPath = join(root, 'chalko.config.json'),
    before = await readFile(configPath, 'utf8');
  await assert.rejects(
    createTask(root, 'audit', { adapter: 'opencode', models: { standard: { model: 'opencode/big-pickle' } } }),
    /declared visualReview criteria/,
  );
  assert.equal(await readFile(configPath, 'utf8'), before);
  const state = await createTask(root, 'audit', { adapter: 'codex', trustChecks: true });
  state.options.adapter = 'opencode';
  state.options.models = { standard: { model: 'opencode/big-pickle' } };
  state.options.reviewContext = 'inline-small';
  state.options.reviewStrategy = 'combined-inline';
  state.options.repairStrategy = 'proposal';
  let invocations = 0,
    checks = 0;
  await runTask(state, {
    executeCheck: async options => {
      checks++;
      return passed(options);
    },
    invokeAgent: async () => {
      invocations++;
      return { status: 'completed', text: '{}' };
    },
  });
  assert.equal(state.status, 'blocked');
  assert.match(state.stopReason, /declared visualReview criteria/);
  assert.equal(invocations, 0);
  assert.equal(checks, 0);
  assert.match(await readFile(configPath, 'utf8'), /Keep the declared desktop controls distinct/);
});
