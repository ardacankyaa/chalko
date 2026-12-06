import { evaluateAdapterContract, assertCapability, SUPPORTED_RUNTIME_ADAPTERS } from '../../src/adapter-contract.mjs';
import { ANTIGRAVITY_QUALIFIED_MODELS } from './antigravity.mjs';
import { apiEndpoint } from './api-agent.mjs';
import { OPENCODE_ANONYMOUS_MODELS } from './opencode-relay.mjs';

export const DEFAULTS = {
  reviewContext: 'tools',
  reviewStrategy: 'independent',
  repairStrategy: 'auto',
  adapter: 'claude',
  concurrency: 2,
  maxAgentCalls: 24,
  maxIterations: 3,
  maxMinutes: 20,
  maxTokens: null,
  trustChecks: false,
  checksOnly: false,
  improveUX: false,
  partialAudit: false,
  requireScopeBudgetFit: false,
  smokeCalls: 0,
  timeoutMs: 180000,
  models: {},
  maxBudgetUsd: 1,
};
const OPENCODE_MODEL = /^opencode\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const validOpenCodeModel = model =>
  typeof model === 'string' &&
  OPENCODE_MODEL.test(model) &&
  OPENCODE_ANONYMOUS_MODELS.includes(model.slice('opencode/'.length));
const OPENCODE_MODEL_LIST = OPENCODE_ANONYMOUS_MODELS.map(model => 'opencode/' + model).join(', ');

export const ROUTING_TIERS = Object.freeze(['fast', 'standard', 'deep']);
/** Adapters qualified as a separate reviewer (--review-agent), and as the agent beside one. Both use tools,
 * report usage and take images, so review and repair keep the same contracts; other adapters are not qualified for the split. */
export const REVIEW_ADAPTERS = Object.freeze(['claude', 'codex']);
/** Adapters that accept static image inputs and qualify as a separate visual reviewer (--visual-agent), including alongside non-vision agents such as Antigravity. */
export const VISUAL_REVIEW_ADAPTERS = Object.freeze(['claude', 'codex', 'api']);
const REVIEW_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The options a review call runs with: the configured reviewer and its own models, or the agent's options when none is configured
 * (every task saved before 5.12). Repair, edit proposals and visual diagnosis always use the agent's options. */
export function reviewerOptions(options) {
  if (!options?.reviewAdapter) return options;
  return {
    ...options,
    adapter: options.reviewAdapter,
    models: options.reviewModels ?? {},
    clientMode:
      options.reviewAdapter === options.adapter
        ? options.clientMode
        : options.reviewAdapter === 'codex'
          ? 'codex-exec'
          : undefined,
  };
}
/** The options a call runs with: independent review calls (source, architecture, security, visual review) use the configured
 * reviewer; repair, edit proposals and visual diagnosis are the agent's own work. */
const PRODUCER_KINDS = new Set(['repair', 'repair-plan', 'visual-diagnosis']);
export const isProducerCall = (job, readOnly) => !readOnly || PRODUCER_KINDS.has(job?.kind);
/** Opt-in second review: the options a second-opinion twin review runs with. The second reviewer has its own
 * models; Codex runs through codex exec unless it is the agent's own provider, which keeps the agent's client mode. Without a second
 * reviewer (every task saved before this change) it is the ordinary reviewer. */
export function secondReviewerOptions(options) {
  const adapter = options?.secondReviewAdapter;
  if (!adapter) return reviewerOptions(options);
  return {
    ...options,
    adapter,
    models: options.secondReviewModels ?? {},
    clientMode: adapter === options.adapter ? options.clientMode : adapter === 'codex' ? 'codex-exec' : undefined,
  };
}
/** The reviewer of one review job: the second reviewer for a second-opinion twin (review-planner.mjs withSecondOpinions), otherwise the
 * configured reviewer. */
export function jobReviewerOptions(options, job) {
  return job?.secondOpinion === true && options?.secondReviewAdapter
    ? secondReviewerOptions(options)
    : reviewerOptions(options);
}
/** The options a visual review call runs with: --visual-agent if configured, otherwise the source reviewer. */
export function visualReviewerOptions(options) {
  const adapter = options?.visualReviewAdapter;
  if (!adapter) return reviewerOptions(options);
  return {
    ...options,
    adapter,
    models: options.visualReviewModels ?? {},
    ...(adapter === 'api' && options.visualApiEndpoint ? { apiEndpoint: options.visualApiEndpoint } : {}),
    clientMode: adapter === options.adapter ? options.clientMode : adapter === 'codex' ? 'codex-exec' : undefined,
  };
}
export function callOptionsFor(options, job, readOnly) {
  if (isProducerCall(job, readOnly)) return options;
  if (job?.kind === 'visual' || job?.purpose === 'visual-review') return visualReviewerOptions(options);
  return jobReviewerOptions(options, job);
}
/** The second reviewer's identity for review planning (withSecondOpinions), or null when the second review is off. */
export function secondReviewProfile(options) {
  return options?.secondReviewAdapter
    ? { adapter: options.secondReviewAdapter, models: options.secondReviewModels ?? {} }
    : null;
}
const validModelProfile = models =>
  !!models &&
  typeof models === 'object' &&
  !Array.isArray(models) &&
  !Object.entries(models).some(
    ([tier, p]) =>
      !ROUTING_TIERS.includes(tier) ||
      !p ||
      typeof p !== 'object' ||
      Array.isArray(p) ||
      (p.model !== undefined && (typeof p.model !== 'string' || !p.model || p.model.length > 200)) ||
      (p.effort !== undefined && !REVIEW_EFFORTS.includes(p.effort)) ||
      Object.keys(p).some(k => !['model', 'effort'].includes(k)),
  );
/** Whether the configured second reviewer differs from the primary reviewer by provider or effective model/effort profile. */
export function secondReviewerDistinctness(options) {
  if (!options?.secondReviewAdapter) return null;
  const first = reviewerOptions(options),
    second = secondReviewerOptions(options);
  if (second.adapter !== first.adapter) return 'different-provider';
  const sameTier = tier => {
    const a = tierProfile(first, tier),
      b = tierProfile(second, tier);
    return (a.model ?? null) === (b.model ?? null) && (a.effort ?? null) === (b.effort ?? null);
  };
  return sameTier('standard') && sameTier('deep') ? 'same-profile' : 'different-profile';
}
/** --second-review (its default adapter is the other provider than the reviewer: --review-agent if set, else --agent) or
 * --second-review-agent. Off by default. Only Claude and Codex qualify, as for --review-agent, and the agent must be one of them. With a
 * separate reviewer the second reviewer must use the agent's or the reviewer's provider: quota waits are kept per role (agent,
 * reviewer), and a second review adds no third role. The resolved adapter is saved, so a resume keeps the same second reviewer. */
export function checkSecondReviewer(options) {
  if (options.secondReview !== undefined && typeof options.secondReview !== 'boolean')
    throw Error('Invalid second review option (--second-review)');
  const requested = options.secondReview === true;
  delete options.secondReview;
  const enabled = requested || (options.secondReviewAdapter !== undefined && options.secondReviewAdapter !== null);
  if (!enabled) {
    if (options.secondReviewModels !== undefined && options.secondReviewModels !== null)
      throw Error('--second-review-model/--second-review-effort need --second-review or --second-review-agent');
    delete options.secondReviewAdapter;
    delete options.secondReviewModels;
    return;
  }
  if (!REVIEW_ADAPTERS.includes(options.adapter))
    throw Error('A second review (--second-review) needs --agent ' + REVIEW_ADAPTERS.join(' or '));
  if (options.secondReviewAdapter === undefined || options.secondReviewAdapter === null) {
    const reviewer = options.reviewAdapter ?? options.adapter;
    options.secondReviewAdapter = reviewer === 'claude' ? 'codex' : 'claude';
  }
  if (!REVIEW_ADAPTERS.includes(options.secondReviewAdapter))
    throw Error('A second review (--second-review-agent) is qualified only for ' + REVIEW_ADAPTERS.join(' and '));
  if (
    options.reviewAdapter &&
    options.secondReviewAdapter !== options.adapter &&
    options.secondReviewAdapter !== options.reviewAdapter
  )
    throw Error(
      'The second reviewer (' +
        options.secondReviewAdapter +
        ') must use the provider of --agent (' +
        options.adapter +
        ') or --review-agent (' +
        options.reviewAdapter +
        '): quota waits are kept for the agent and the reviewer, so a second review cannot add a third quota role. Pass --second-review-agent ' +
        options.adapter +
        (options.reviewAdapter !== options.adapter ? ' or ' + options.reviewAdapter : '') +
        ' (a different --second-review-model or --second-review-effort keeps it a different profile).',
    );
  const models = options.secondReviewModels ?? {};
  if (!validModelProfile(models))
    throw Error('Invalid second reviewer model profile (--second-review-model/--second-review-effort)');
  options.secondReviewModels = models;
  // A second opinion with the same provider and effective model/effort profile as the first reviewer is the same review twice.
  if (secondReviewerDistinctness(options) === 'same-profile')
    throw Error(
      'The second reviewer (' +
        options.secondReviewAdapter +
        ') uses the same provider and default model or effective model/effort profile as the first reviewer: use the other provider, or set a different --second-review-model or --second-review-effort. A task keeps its second reviewer; start a new task (--new) to change providers.',
    );
}
function checkReviewer(options) {
  if (options.reviewAdapter === undefined || options.reviewAdapter === null) {
    if (options.reviewModels !== undefined && options.reviewModels !== null)
      throw Error('--review-model/--review-effort need --review-agent');
    delete options.reviewAdapter;
    delete options.reviewModels;
    return;
  }
  if (!REVIEW_ADAPTERS.includes(options.reviewAdapter))
    throw Error('A separate reviewer (--review-agent) is qualified only for ' + REVIEW_ADAPTERS.join(' and '));
  if (!REVIEW_ADAPTERS.includes(options.adapter))
    throw Error('A separate reviewer (--review-agent) needs --agent ' + REVIEW_ADAPTERS.join(' or '));
  const models = options.reviewModels ?? {};
  if (
    typeof models !== 'object' ||
    Array.isArray(models) ||
    Object.entries(models).some(
      ([tier, p]) =>
        !ROUTING_TIERS.includes(tier) ||
        !p ||
        typeof p !== 'object' ||
        Array.isArray(p) ||
        (p.model !== undefined && (typeof p.model !== 'string' || !p.model || p.model.length > 200)) ||
        (p.effort !== undefined && !REVIEW_EFFORTS.includes(p.effort)) ||
        Object.keys(p).some(k => !['model', 'effort'].includes(k)),
    )
  )
    throw Error('Invalid reviewer model profile (--review-model/--review-effort)');
  options.reviewModels = models;
}
function checkVisualReviewer(options, requireModel) {
  if (options.visualReviewAdapter === undefined || options.visualReviewAdapter === null) {
    if (options.visualReviewModels !== undefined && options.visualReviewModels !== null)
      throw Error('--visual-model/--visual-effort need --visual-agent');
    delete options.visualReviewAdapter;
    delete options.visualReviewModels;
    delete options.visualApiEndpoint;
    return;
  }
  if (!VISUAL_REVIEW_ADAPTERS.includes(options.visualReviewAdapter))
    throw Error('A separate visual reviewer (--visual-agent) supports ' + VISUAL_REVIEW_ADAPTERS.join(', '));
  if (
    options.reviewAdapter &&
    options.visualReviewAdapter !== options.adapter &&
    options.visualReviewAdapter !== options.reviewAdapter
  )
    throw Error(
      'The visual reviewer (' +
        options.visualReviewAdapter +
        ') must use the provider of --agent (' +
        options.adapter +
        ') or --review-agent (' +
        options.reviewAdapter +
        ') so quota tracking stays bounded to two roles.',
    );
  const models = options.visualReviewModels ?? {};
  if (!validModelProfile(models)) throw Error('Invalid visual reviewer model profile (--visual-model/--visual-effort)');
  if (options.visualReviewAdapter === 'api') {
    if (requireModel) options.visualApiEndpoint = apiEndpoint(options.visualApiEndpoint ?? options.apiEndpoint);
    const standard = models.standard ?? {},
      model = standard.model ?? process.env.CHALKO_API_MODEL;
    if (requireModel && !model) throw Error('Select a visual API model with --visual-model or CHALKO_API_MODEL');
    options.visualReviewModels = { ...models, standard: { ...standard, ...(model ? { model } : {}) } };
  } else {
    options.visualReviewModels = models;
  }
}
const TIER_DEFAULT_EFFORT = Object.freeze({ fast: 'low', standard: 'medium', deep: 'high' });
/** The model and effort a call on one risk tier runs with. --model/--effort are saved as models.standard, --deep-model/--deep-effort and --fast-model/--fast-effort as
 * models.deep/models.fast. Precedence, field by field: the tier's own setting, then the explicit --model/--effort selection
 * (models.standard), then the built-in tier default (Claude/Codex effort low/medium/high; no model, so the CLI keeps its own default).
 * An explicit `--model`/`--effort` must apply to deep-tier calls too; ignoring it would run the CLI default model at high
 * effort. Routing reads the saved options and never rewrites them, so the checkpoint and its modelsHash are unchanged and an
 * older task.json with only models.standard gets the same routing on resume. OpenCode and Antigravity have no separate effort. */
export function tierProfile(options, risk) {
  const models = options?.models ?? {},
    configured = models[risk] ?? {},
    standard = models.standard ?? {};
  const model = configured.model ?? standard.model;
  if (['opencode', 'antigravity'].includes(options?.adapter)) return { model, tier: risk };
  const effort =
    configured.effort || standard.effort || (options?.adapter === 'api' ? undefined : TIER_DEFAULT_EFFORT[risk]);
  return { model, effort, tier: risk };
}
/** The earlier routing that ignored explicit model/effort for non-standard tiers, kept only to recognise evidence that routing produced. */
function legacyTierProfile(options, risk) {
  const models = options?.models ?? {},
    configured = models[risk] ?? {},
    standard = models.standard ?? {};
  if (options?.adapter === 'api')
    return { model: configured.model ?? standard.model, effort: configured.effort ?? standard.effort, tier: risk };
  if (['opencode', 'antigravity'].includes(options?.adapter))
    return { model: configured.model ?? standard.model, tier: risk };
  return { model: configured.model, effort: configured.effort || TIER_DEFAULT_EFFORT[risk], tier: risk };
}
const sameProfile = (a, b) => (a?.model ?? null) === (b?.model ?? null) && (a?.effort ?? null) === (b?.effort ?? null);
const tiersOf = route => (ROUTING_TIERS.includes(route?.tier) ? [route.tier] : ROUTING_TIERS);
/** Strict: the call ran with exactly the profile the current routing gives its tier (any tier when the tier is unknown). Status uses
 * it to flag recorded calls that the routing line does not describe. */
export function routeMatchesCurrent(options, route) {
  return tiersOf(route).some(tier => sameProfile(route, tierProfile(options, tier)));
}
/** Whether saved review evidence (a review record, its crash-recovery copy or a delta base) may still count. Evidence is stale only
 * when it ran on the route the pre-fix routing gave the current selection and the current routing gives that tier another profile:
 * the earlier routing bug (a selection saved only as models.standard sent deep/fast calls to the CLI default model and tier effort).
 * The test looks only at the record's route and the current selection, not at why they differ, so it errs toward re-review and never
 * keeps evidence the bug produced. A review re-runs once when its route equals the pre-fix route for its tier and the current route
 * differs. That includes a task run without flags and later resumed with --model/--effort only: its deep and fast reviews ran on the
 * tier defaults, which is the pre-fix route for that selection, so they are reviewed again while its standard reviews are kept. Any
 * other route (another provider, or a model/effort that is not the pre-fix route for the current selection) keeps its review, as
 * before. A record with no route is accepted only when the old routing gave every tier the profile it gets now. Visual-review records
 * are not route-checked yet (open item). */
export function routeIsCurrent(options, route) {
  if (route && typeof route === 'object') {
    if (routeMatchesCurrent(options, route)) return true;
    return !tiersOf(route).some(
      tier =>
        sameProfile(route, legacyTierProfile(options, tier)) &&
        !sameProfile(legacyTierProfile(options, tier), tierProfile(options, tier)),
    );
  }
  return ROUTING_TIERS.every(tier => sameProfile(legacyTierProfile(options, tier), tierProfile(options, tier)));
}
/** The current profile a record's route is compared against (for events and status). */
export function currentRouteFor(options, route) {
  return tierProfile(options, ROUTING_TIERS.includes(route?.tier) ? route.tier : 'standard');
}
/** Effective per-tier routing for preflight and status: what each tier will run with and where each field comes from
 * ('explicit': the --model/--effort selection; 'tier': a different --deep-model, --deep-effort, --fast-model or --fast-effort setting; 'default': the tier default;
 * 'provider-default': nothing is passed and the provider CLI picks; 'unsupported': the adapter takes no separate effort). */
export function routingPreview(options) {
  const models = options?.models ?? {},
    noEffort = ['opencode', 'antigravity'].includes(options?.adapter),
    set = v => v !== undefined && v !== '';
  const source = (risk, field) => {
    const own = models[risk]?.[field],
      standard = models.standard?.[field];
    if (set(own)) return risk === 'standard' || own === standard ? 'explicit' : 'tier';
    return set(standard) ? 'explicit' : 'default';
  };
  return Object.fromEntries(
    ROUTING_TIERS.map(risk => {
      const p = tierProfile(options, risk);
      return [
        risk,
        {
          model: p.model ?? null,
          effort: p.effort ?? null,
          modelSource: p.model === undefined ? 'provider-default' : source(risk, 'model'),
          effortSource: noEffort ? 'unsupported' : p.effort === undefined ? 'provider-default' : source(risk, 'effort'),
        },
      ];
    }),
  );
}
export function normalizeExecutionAdapter(adapter, clientMode = null) {
  if (!adapter) return { adapter: undefined, clientMode: clientMode ?? undefined };
  const raw = String(adapter).trim();
  if (raw === 'codex-exec' || raw === 'codex-interactive') return { adapter: 'codex', clientMode: clientMode ?? raw };
  if (raw === 'antigravity-cli' || raw === 'antigravity-desktop')
    return { adapter: 'antigravity', clientMode: clientMode ?? raw };
  return { adapter: raw, clientMode: clientMode ?? undefined };
}
export function resolveExecutionOptions(raw = {}, { requireModel = true } = {}) {
  const normalized = normalizeExecutionAdapter(raw.adapter, raw.clientMode);
  const input = {
    ...raw,
    ...(normalized.adapter !== undefined ? { adapter: normalized.adapter } : {}),
    ...(normalized.clientMode !== undefined ? { clientMode: normalized.clientMode } : {}),
  };
  const options = { ...DEFAULTS, ...input };
  for (const [key, max] of [
    ['concurrency', 3],
    ['maxAgentCalls', 200],
    ['maxIterations', 10],
    ['maxMinutes', 240],
    ['timeoutMs', 3600000],
  ])
    if (!Number.isInteger(options[key]) || options[key] < 1 || options[key] > max)
      throw Error('Invalid execution budget: ' + key);
  if (!Number.isInteger(options.smokeCalls) || options.smokeCalls < 0 || options.smokeCalls > 50)
    throw Error('Invalid execution budget: smokeCalls');
  // --call-timeout-seconds: a fixed limit for every model call instead of sizing by call kind (call-timeout.mjs). Absent means sized.
  if (
    options.callTimeoutMs !== undefined &&
    options.callTimeoutMs !== null &&
    (!Number.isSafeInteger(options.callTimeoutMs) || options.callTimeoutMs < 1000 || options.callTimeoutMs > 3600000)
  )
    throw Error('Invalid execution budget: callTimeoutMs');
  if (typeof options.partialAudit !== 'boolean' || typeof options.requireScopeBudgetFit !== 'boolean')
    throw Error('Invalid execution options: partialAudit/requireScopeBudgetFit');
  if (!['tools', 'inline-small'].includes(options.reviewContext)) throw Error('Invalid review context policy');
  if (!['independent', 'combined-small', 'combined-inline'].includes(options.reviewStrategy))
    throw Error('Invalid review strategy');
  if (!['auto', 'proposal', 'native'].includes(options.repairStrategy)) throw Error('Invalid repair strategy');
  checkReviewer(options);
  checkSecondReviewer(options);
  checkVisualReviewer(options, requireModel);
  if (
    !SUPPORTED_RUNTIME_ADAPTERS.includes(options.adapter) ||
    typeof options.trustChecks !== 'boolean' ||
    typeof options.checksOnly !== 'boolean' ||
    typeof options.improveUX !== 'boolean' ||
    (options.maxTokens !== null && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1))
  )
    throw Error('Invalid execution options');
  const contract = evaluateAdapterContract({
    adapter: options.adapter,
    clientMode:
      options.clientMode ??
      (options.adapter === 'codex'
        ? 'codex-exec'
        : options.adapter === 'antigravity'
          ? 'antigravity-cli'
          : options.adapter),
  });
  const visualProfile = options.visualReviewAdapter ? visualReviewerOptions(options) : null;
  const visualContract = visualProfile
    ? evaluateAdapterContract({
        adapter: visualProfile.adapter,
        clientMode: visualProfile.clientMode ?? visualProfile.adapter,
      })
    : contract;
  if (!options.checksOnly) {
    if (options.improveUX && !visualContract.capabilities.visualInput.supported) {
      if (!visualProfile && options.adapter === 'antigravity')
        throw Error('Antigravity ACP does not support visual or UX review');
      if (!visualProfile && options.adapter === 'opencode')
        throw Error('OpenCode does not support visual or UX review');
      assertCapability(visualContract, 'visualInput');
    }
    if (options.maxTokens !== null && !contract.capabilities.usageAccounting.supported) {
      if (options.adapter === 'antigravity')
        throw Error('Antigravity ACP usage is unknown; --max-tokens is unavailable');
      if (options.adapter === 'opencode')
        throw Error('OpenCode reports no qualified token usage; --max-tokens is unavailable');
      assertCapability(contract, 'usageAccounting');
    }
    if (options.repairStrategy === 'native' && contract.capabilities.fileEditOrProposal.mode === 'edit-proposal-only') {
      if (options.adapter === 'api') throw Error('The API adapter requires proposal-based repair');
      if (options.adapter === 'antigravity') throw Error('Antigravity ACP supports read-only proposal repair only');
      if (options.adapter === 'opencode') throw Error('OpenCode supports read-only proposal repair only');
      assertCapability(contract, 'fileEditOrProposal', { purpose: 'native' });
    }
  }
  if (options.adapter === 'api') {
    if (options.repairStrategy === 'native') throw Error('The API adapter requires proposal-based repair');
    if (requireModel) options.apiEndpoint = apiEndpoint(options.apiEndpoint);
    options.repairStrategy = 'proposal';
    options.reviewStrategy = input.reviewStrategy ?? 'combined-inline';
    options.reviewContext = input.reviewContext ?? 'inline-small';
    const standard = options.models?.standard ?? {};
    const model = standard.model ?? process.env.CHALKO_API_MODEL;
    if (requireModel && !options.checksOnly && !model)
      throw Error('Select an API model with --model or CHALKO_API_MODEL');
    options.models = { ...options.models, standard: { ...standard, ...(model ? { model } : {}) } };
  }
  if (options.adapter === 'antigravity' && !options.checksOnly) {
    options.concurrency = input.concurrency ?? 1;
    if (options.concurrency !== 1) throw Error('Antigravity native concurrency is qualified only at 1');
    if (options.maxTokens !== null) throw Error('Antigravity ACP usage is unknown; --max-tokens is unavailable');
    if (input.maxBudgetUsd !== undefined && input.maxBudgetUsd !== null)
      throw Error('Antigravity ACP has no dollar-budget contract');
    options.maxBudgetUsd = null;
    if (options.improveUX && !options.visualReviewAdapter)
      throw Error('Antigravity ACP does not support visual or UX review');
    if (options.repairStrategy === 'native') throw Error('Antigravity ACP supports read-only proposal repair only');
    options.repairStrategy = 'proposal';
    if (input.reviewContext === undefined) options.reviewContext = 'inline-small';
    if (options.reviewContext !== 'inline-small') throw Error('Antigravity ACP requires bounded inline review context');
    if (input.reviewStrategy === undefined) options.reviewStrategy = 'combined-inline';
    const profiles = Object.values(options.models ?? {});
    if (profiles.some(profile => profile?.effort !== undefined))
      throw Error('Select an Antigravity native model ID including its thinking level; separate effort is unqualified');
    const model = value => ANTIGRAVITY_QUALIFIED_MODELS.includes(value);
    if (profiles.some(profile => profile?.model !== undefined && !model(profile.model)))
      throw Error('Antigravity model is not qualified; select ' + ANTIGRAVITY_QUALIFIED_MODELS.join(', '));
    if (requireModel && !options.checksOnly && !model(options.models?.standard?.model))
      throw Error('Select an explicit Antigravity native model ID with --model');
  }
  if (options.adapter === 'opencode') {
    if (options.maxTokens !== null)
      throw Error('OpenCode reports no qualified token usage; --max-tokens is unavailable');
    if (options.improveUX && !options.visualReviewAdapter) throw Error('OpenCode does not support visual or UX review');
    if (options.repairStrategy === 'native') throw Error('OpenCode supports read-only proposal repair only');
    if (options.repairStrategy === 'auto') options.repairStrategy = 'proposal';
    if (input.reviewContext === undefined) options.reviewContext = 'inline-small';
    if (options.reviewContext !== 'inline-small') throw Error('OpenCode requires bounded inline review context');
    if (input.reviewStrategy === undefined) options.reviewStrategy = 'combined-inline';
    const profiles = Object.values(options.models ?? {});
    if (profiles.some(profile => profile?.effort !== undefined))
      throw Error('OpenCode effort variants are not qualified; omit --effort');
    if (profiles.some(profile => profile?.model !== undefined && !validOpenCodeModel(profile.model)))
      throw Error(
        'OpenCode models must use a supported opencode/<built-in-model>. Supported IDs: ' + OPENCODE_MODEL_LIST,
      );
    const model = options.models?.standard?.model;
    if (requireModel && !options.checksOnly && !validOpenCodeModel(model))
      throw Error(
        'Select an explicit OpenCode model with --model opencode/<built-in-model>. Supported IDs: ' +
          OPENCODE_MODEL_LIST,
      );
  }
  return options;
}
