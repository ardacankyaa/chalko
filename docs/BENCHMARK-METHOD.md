# Matched-task benchmark method

This benchmark compares a native coding agent with CHALKO on the **same repair task, initial repository, public acceptance contracts and requested model configuration**. It measures the resulting code with an independent executable oracle. A successful native baseline may use fewer tokens or finish sooner; the report preserves that result.

## Fixture and independent quality gate

`qa/bench/fixture.mjs` creates two separate Git repositories under an explicitly selected ignored experiment directory. Their initial source revisions and task hashes must match. Neither arm can see the other workspace or evaluator records within its authorized scope.

The commerce fixture contains three demonstrated defect families across module boundaries:

- Checkout passes cart quantities incorrectly into the pricing helper.
- Checkout's stock calculation inherits an incorrect reservation expiry boundary from inventory.
- Invoice lookup omits the authorization module's tenant boundary.

The immutable task describes intended behavior, including valid existing cases. Public smoke checks initially pass while the independent oracle finds all three families. This intentionally tests whether passing weak tests is mistaken for correctness.

After execution, the evaluator starts fresh bounded Node subprocesses. Sixteen acceptance cases check quantities, repeated SKU totals/stock, exact expiry, unrelated reservations, tenant/owner/role combinations and existing behavior. Initial controls pass; failed controls after repair count as observed regressions. Family resolution requires all its independent cases to pass. `test/chalko-benchmark.test.mjs` verifies that repairing inventory alone resolves exactly that family, and that denying every invoice is detected as a regression.

A quality pass requires all oracle cases and public checks to pass, unchanged task/instructions/package/check files, no added override that replaces quality criteria, and an unchanged source revision throughout evaluation. Removing tests cannot produce success. An agent's final message and CHALKO's own gate are recorded separately and do not determine this independent outcome.

The evaluator runs outside both task folders. Its code is public in this repository, so this is a held-out workspace protocol, **not an adversarial secrecy or malware sandbox**. Executors must enforce workspace boundaries. These API-only cases establish no frontend, production, security-completeness or zero-defect guarantee.

## Execution protocol

Preregister the fixture version, exact requested model ID/effort, native CLI version, permissions, aggregate budgets, inner-turn limit, number/order of trials and stopping rules. Use fresh provider sessions and fresh matched pairs. Counterbalance order across pairs; do not always run the baseline first. Do not reuse the same root after an arm modifies it. Do not read either arm's evaluator outcome while the other is working or feed hidden-case failures to only one arm.

Keep provider/model/effort identical within each pair. CHALKO receives that same model and effort for fast, standard and deep profiles so this experiment isolates the harness workflow rather than model routing. Evaluate routing changes in a separate ablation. Compare Codex and Claude in separate strata rather than attributing their differences to CHALKO.

Use the profile definitions in `qa/bench/experiment.mjs`. Record the requested model and effort for both arms. Record the effective backend only when the provider attests it. A model the client cannot use should produce an explained failure.

The supplied executor owns process control. Defaults declare 8 agent invocations, 5 active minutes, a 200,000 processed-token post-call threshold, one worker and a 300-second per-process maximum. Both contexts contain the same limits. A running call can exceed a token threshold. Claude receives the same $1 per-invocation client budget in both arms; this is not an aggregate experiment bill. Codex has no equivalent dollar flag here. Verify enforcement in the actual executor; a JSON limit alone is not a guard.

The baseline is one native task invocation unless a different continuation policy was preregistered. CHALKO may use several invocations for review/repair/verification within its total limits. Claude's native wrapper has a per-invocation turn bound, so more CHALKO invocations can also allow more inner turns. Record this asymmetry. This is an end-to-end workflow comparison, not proof that harness instructions alone improve an equally sized model computation. Report both quality and resource cost; neither outcome is guaranteed.

## API example

Preparing a pair and validating its ground truth makes **no coding-model calls**:

```js
import { createMatchedPair } from './qa/bench/fixture.mjs';
import { runMatchedArm, compareMatchedPair, MODEL_PROFILES } from './qa/bench/experiment.mjs';
const pair = await createMatchedPair('artifacts/bench');
const profile = MODEL_PROFILES.astra; // Optional: MODEL_PROFILES.opus
```

A caller explicitly supplies execution. The following examples invoke installed authenticated CLIs and therefore must be deliberately run with the experiment budget authorized:

```js
import { runAgent } from './scripts/chalko/agents.mjs';
import { createTask, runTask } from './scripts/chalko/harness.mjs';

const baseline = await runMatchedArm(pair, 'baseline', {
  profile,
  execute: async c => {
    const result = await runAgent({ ...c.agentOptions, prompt: c.task });
    return { providerResults: [result], reportedStatus: result.status };
  },
});

const harness = await runMatchedArm(pair, 'harness', {
  profile,
  execute: async c => {
    const state = await createTask(c.root, 'fix', c.harnessOptions);
    await runTask(state, {
      invokeAgent: options => runAgent({ ...options, prompt: c.task + '\n\n' + options.prompt }),
    });
    return { usage: state.usage, agentCalls: state.calls, reportedStatus: state.status, gate: state.gate };
  },
});
const comparison = compareMatchedPair(pair, baseline, harness);
```

Both arms receive the same initial task; their orchestration differs. The independent evaluator runs only after each executor returns. The arm records and experiment metadata stay inside the ignored experiment directory. Preserve raw records and protocol versions before aggregating or publishing a sanitized summary. Start with a pilot, then use multiple tasks and repeated pairs for a broader claim; one small fixture is not a population result.

## Tokens, elapsed time and missing evidence

Record every native invocation, including failed/interrupted calls. A baseline executor can return `providerResults`; CHALKO can return its actual persisted aggregate `usage` and `agentCalls`. Provider input/output/cache counters are normalized using the harness's provider-aware accounting. Missing telemetry remains unknown; it is never zero. Cumulative resumed sessions must use their session high-water deltas. Do not add cached Codex input or reasoning subsets a second time. Client cost estimates are not invoices.

The report separates executor elapsed milliseconds from evaluator milliseconds and also records the end-to-end total. Durations come from the runtime clock, not model claims. Token ratios are reported only when both independent quality gates pass, telemetry is complete and both workflows finish. Native execution must report completed and CHALKO must supply its Verified gate. Elapsed comparisons also require completed workflows. Human waiting-time measurement is out of scope. A passing code oracle with a Needs review harness gate is retained as correct tested code with incomplete workflow; it cannot win completed-work savings. Raw totals remain visible when a cheaper arm fails. Token and elapsed improvements may be negative.

Do not equate successful case counts with general semantic coverage, real developer productivity, a measured false-positive rate or unnecessary-iteration classification. Record those measures as unknown until separately observed.

## Token components and post-call thresholds

New arm reports include usage.tokenComponents derived from the normalized ledger: total input, output, uncached input, cache reads and cache writes. Cache reads/writes are input components, not extra tokens to add twice. Claude raw input_tokens and Codex raw input_tokens have different cache semantics; the normalized processed total is used to reconstruct total input. Missing cache counters leave cacheAccountingStatus unknown and uncached/cache components null, even where processed totals remain known. An unknown invocation leaves full component totals unknown rather than presenting known partial counts as complete. Empty aggregate records are unavailable, and legacy totals without historical cache evidence do not become fully uncached input merely because normalization initializes cache counters.

Report cache composition and elapsed time alongside processed tokens. Invoice cost and subscription-quota consumption have separate accounting. An in-flight invocation can exceed a post-call threshold. Keep the actual usage and the overrun.

## Offline validation

```sh
node --test test/chalko-benchmark.test.mjs
```

These tests execute generated source and independent oracle subprocesses, use injected provider telemetry, and make no native model calls. They validate the benchmark machinery, not CHALKO's effectiveness against a real native baseline. Real trial evidence must be recorded and assessed separately.

## Additional async worker task and evaluator identity

createMatchedPair(base, {fixtureId: 'async-worker-v1'}) selects a second task with four seeded families: tenant-scoped identity, failed-send retry commit, in-flight duplicate ownership and partial-batch cursor advancement. Eighteen independently executed cases include preserved ordering, error identity, input contents, empty batches and separate-key progress. The public smoke initially passes. The transport is an in-memory callback; no real queue, database or network delivery is measured. Unknown fixture IDs are rejected before workspace generation.

New pairs pre-register evaluationProtocolHash. It binds the scorer, fixture metadata, both oracle runners, validation/fingerprint dependencies and Node version. Each arm checks that identity before execution; scoring checks it again afterward. Fixture mismatches and contradictory evaluator hashes cannot establish a matched comparison. Old raw reports retain their historical evaluator/provenance level.

Explicit authenticated examples (each arm retains the declared 8-call, 5-minute, 200,000 post-call-token limits):

```sh
node qa/bench/readiness.mjs
node qa/bench/smoke.mjs --run-model astra
node qa/bench/native.mjs --run-model astra baseline,harness independent async-worker-v1
node qa/bench/native.mjs --run-model astra harness,baseline combined-small async-worker-v1
```

The combined variant remains opt-in. Every native control, failed arm, unfinished workflow and higher-cost outcome remains in the aggregate. Current manual review packet questions are commerce-specific; prepare rejects the worker fixture instead of silently reusing unrelated questions.

## Deferred matched-trial protocol

Measuring human waiting time is out of scope while the active owner decision remains in force (no human-time studies may be built or run). If human-time or real-participant product comparisons are reactivated by the owner, preserve all of the following exact requirements without weakening them:

- **Participant baseline (product testing, not code reading):** Use real product-output testing and test engineering on a finished working artifact (covering functional behavior, visual presentation, and interaction feedback). Do not ask participants to inspect source code as the primary measurement. Automated source review remains part of CHALKO quality assurance alongside participant evaluation.
- **Retained multi-turn human baseline:** Retain the full human-feedback workflow: the initial model output, each real human review/request, every subsequent model repair turn, and the participant-accepted final revision. A single-shot native baseline serves only as a component calibration, not as the human-refined reference.
- **Exact parity & submitted inputs:** Keep the exact user-task bytes, initial files, requested model/effort, permissions, and declared acceptance criteria identical across arms. Record submitted adapter inputs; harness role/tool instructions may differ across arms and their tokens must be counted alongside auxiliary reviewer-model usage (remaining known or explicitly unknown).
- **Strict timing separation (no inference from silence):** Measure time blocked on required product-feedback responses separately from active review, provider/system waits, enrollment/setup waits, code-reading time, and explicitly attested away intervals. Never infer absence or measured labor from idle silence; keep stopwatch measurements, estimates, and missing values distinct.
- **Full-scope comparison & unfavorable outcomes:** Compare final output quality across the full declared scope, including visuals, UI/UX, and grounded improvement opportunities. Retain outcomes where CHALKO is slower, uses more tokens, or misses quality goals; never artificially prolong a zero-change human review to manufacture a benefit.
- **Criteria provenance, provisional results & narrow generalization:** Derive review criteria from recurring feedback categories captured by the real baseline (never tune criteria to make a run pass). Benefits that favor CHALKO stay provisional until the owner inspects the rendered outputs; prove one narrow task type (for example a single web UI task) before generalizing, and report quality, token, and human-time dimensions separately.
- **No synthetic substitution & revision binding:** Synthetic QA must never be reported as real participant evidence. Final participant acceptance must bind the exact final source revision, and any feedback outside the original task invalidates that matched comparison.
