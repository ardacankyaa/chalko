import { buildReviewPrompt } from './prompts.mjs';
import { contractPrompt, contractFacts, CONTRACT_PROMPT_BYTES } from './contract.mjs';
import { readScopeContext, formatScopeContext } from './context.mjs';
import { reviewResolutionContext } from './review-resolution.mjs';
import { prepareDelta } from './review-delta.mjs';
import { scopeSupportingContext } from './scope-recheck.mjs';
import { instruction } from './agents.mjs';
import { hash } from './evidence.mjs';
export const INLINE_ADAPTERS = Object.freeze(['claude', 'codex', 'opencode', 'antigravity']);
/** Ordinary inline-small eligibility: a review gets the whole repository inline, with file tools disabled, only up to 12 files and
 * 8 KiB of raw content. Deliberately tighter than SMALL_REPO_MAX_FILES/BYTES in review-planner.mjs (24 files/16 KiB), which only decides
 * whether source and architecture reviews are combined into one job and how much supporting context a repair proposal gets. */
export const INLINE_SMALL_MAX_FILES = 12,
  INLINE_SMALL_MAX_BYTES = 8192;
export const INLINE_REVIEW_NOTE =
  '\nInline review: every file and required criterion assigned to this review is supplied above. File tools are disabled. If relevant supporting evidence is missing, return only {"needsContext":true,"reason":"concrete missing evidence"}; do not guess coverage. Runtime and external dependencies are not independently verified by these snapshots.\n';
/** The instruction text a reviewer of one job kind receives, rendered from fixed placeholders: the adapter's reviewer preamble
 * (tools and inline variants), the review prompt with check registration, criteria and prior-finding framing, the snapshot
 * framing and the inline note. Repository data, paths, hashes and the skill (hashed separately) are placeholders, so only a
 * change to the wording changes it. Not covered: the delta prompt (it runs only after a revision change already changed the
 * comprehensive key) and explicit scope-recheck support text (a recheck re-reviews its scope anyway). */
export function promptVariantKey(kind, { backend = false, agent = false, frontend = false, auth = false } = {}) {
  return (
    kind + (backend ? '+backend' : '') + (agent ? '+agent' : '') + (frontend ? '+frontend' : '') + (auth ? '+auth' : '')
  );
}
export function reviewPromptTemplate(
  kind,
  backendReview = false,
  { agentSecurityReview = false, frontendSecurityReview = false, authReview = false } = {},
) {
  const state = {
    root: '<root>',
    revision: '<revision>',
    manifest: {
      digest: '<digest>',
      stack: ['<stack>'],
      checks: [{ id: '<check>', required: true, command: ['<command>'] }],
    },
  };
  const criteria = { files: [{ path: '<criterion>', hash: '<hash>', content: '<content>' }], omitted: [] },
    job = {
      kind,
      backendReview,
      authReview,
      agentSecurityReview,
      frontendSecurityReview,
      files: ['<path>'],
      criteriaFiles: ['<criterion>'],
    };
  const body =
    buildReviewPrompt(state, job, '', criteria, { body: '[]' }) +
    formatScopeContext({ files: [{ path: '<path>', hash: '<hash>', content: '<content>' }], omitted: [] }) +
    INLINE_REVIEW_NOTE;
  return instruction(body, true, undefined) + '\n\0\n' + instruction(body, true, 'inline-review');
}
let promptHashes, securityHashes;
/** SHA-256 of reviewPromptTemplate per base and backend job kind. Preserves exact 6-key compatibility. */
export function reviewPromptHashes() {
  return (promptHashes ??= Object.freeze(
    Object.fromEntries(
      ['source', 'architecture', 'comprehensive'].flatMap(kind => [
        [kind, hash(reviewPromptTemplate(kind))],
        [kind + '+backend', hash(reviewPromptTemplate(kind, true))],
      ]),
    ),
  ));
}
/** SHA-256 of reviewPromptTemplate across all checklist combinations (backend x agent x frontend). */
export function securityPromptHashes() {
  if (securityHashes) return securityHashes;
  const out = {};
  for (const kind of ['source', 'architecture', 'comprehensive']) {
    for (const backend of [false, true]) {
      for (const agent of [false, true]) {
        for (const frontend of [false, true]) {
          out[promptVariantKey(kind, { backend, agent, frontend })] = hash(
            reviewPromptTemplate(kind, backend, { agentSecurityReview: agent, frontendSecurityReview: frontend }),
          );
        }
      }
    }
  }
  return (securityHashes = Object.freeze(out));
}
let authHashes;
/** SHA-256 of the auth-checklist variants ('+auth' keys) across the same 24 combinations; kept apart so the existing tables stay as they were. */
export function authPromptHashes() {
  if (authHashes) return authHashes;
  const out = {};
  for (const kind of ['source', 'architecture', 'comprehensive'])
    for (const backend of [false, true])
      for (const agent of [false, true])
        for (const frontend of [false, true])
          out[promptVariantKey(kind, { backend, agent, frontend, auth: true })] = hash(
            reviewPromptTemplate(kind, backend, {
              agentSecurityReview: agent,
              frontendSecurityReview: frontend,
              authReview: true,
            }),
          );
  return (authHashes = Object.freeze(out));
}
export async function prepareReview(
  state,
  job,
  instructions,
  criteriaContext,
  { isValidLog = async () => false } = {},
) {
  const resolution = reviewResolutionContext(state, job);
  const requested = state.options.reviewContext ?? 'tools',
    files = state.manifest.files;
  // combined-inline builds a comprehensive job only when the whole inventory fits INLINE_BUDGET (review-planner.mjs).
  const small =
    (files.length > 0 &&
      files.length <= INLINE_SMALL_MAX_FILES &&
      files.every(p => Number.isSafeInteger(state.manifest.fileSizes?.[p]) && state.manifest.fileSizes[p] >= 0) &&
      files.reduce((n, p) => n + state.manifest.fileSizes[p], 0) <= INLINE_SMALL_MAX_BYTES) ||
    (state.options.reviewStrategy === 'combined-inline' && job.kind === 'comprehensive');
  let reason =
    job.recheckId || job.supportFiles?.length
      ? 'explicit-scope-recheck'
      : requested !== 'inline-small'
        ? 'native-default'
        : !INLINE_ADAPTERS.includes(state.options.adapter)
          ? 'adapter-not-implemented'
          : job.nativeReviewRequired
            ? 'supporting-context-requested'
            : !small
              ? 'repository-size-or-metadata'
              : criteriaContext.omitted.length
                ? 'required-criteria-omitted'
                : null;
  const contract = contractPrompt(job),
    facts = contract ? contractFacts(state) : '';
  const head =
    buildReviewPrompt(state, job, instructions, criteriaContext, resolution) +
    (await scopeSupportingContext(state, job)) +
    contract +
    facts;
  const contractOverflow = () => {
    const limit =
      'Contract context exceeds the review byte bound; ' +
      job.contractItems.length +
      ' item(s) in ' +
      job.id +
      ' remain unverified';
    return { transport: { ...resolution.transport, contractCoverageLimit: limit }, blockedReason: limit };
  };
  if (contract && (Buffer.byteLength(contract) > CONTRACT_PROMPT_BYTES || Buffer.byteLength(head) >= 120000))
    return contractOverflow();
  if (['api', 'opencode', 'antigravity'].includes(state.options.adapter)) {
    const context = await readScopeContext(
      state,
      { files: job.files.filter(p => !criteriaContext.files.some(f => f.path === p)) },
      { maxBytes: 80000 },
    );
    const prompt = head + formatScopeContext(context) + INLINE_REVIEW_NOTE;
    const providedBodyBytes = Buffer.byteLength(prompt),
      providedInlineBytes = Buffer.byteLength(formatScopeContext(context));
    const reason = state.options.adapter + '-assigned-scope';
    const transport = {
      ...resolution.transport,
      mode: 'inline',
      reason,
      nativeFallback: false,
      suppliedFiles: context.files.length,
      providedBodyBytes,
      providedInlineBytes,
    };
    if (contract && providedBodyBytes > 120000) return contractOverflow();
    if (criteriaContext.omitted.length || context.omitted.length || providedBodyBytes > 120000)
      return {
        transport,
        blockedReason:
          { api: 'API', opencode: 'OpenCode', antigravity: 'Antigravity' }[state.options.adapter] +
          ' review needs a complete bounded source and criteria snapshot',
      };
    return { prompt, purpose: 'inline-review', transport };
  }
  let delta;
  if (reason === null) {
    let deltaFallback;
    if (job.deltaContext) {
      delta = await prepareDelta(state, job, instructions, criteriaContext, { isValidLog });
      deltaFallback = delta.reason;
    }
    const context = await readScopeContext(
      state,
      { files: files.filter(p => !criteriaContext.files.some(f => f.path === p)) },
      { maxBytes: 80000 },
    );
    if (!context.omitted.length) {
      const inlineBody = formatScopeContext(context),
        prompt = head + inlineBody + INLINE_REVIEW_NOTE;
      const fullBodyBytes = Buffer.byteLength(prompt),
        deltaBodyBytes = delta?.prompt ? Buffer.byteLength(delta.prompt) : null,
        providedInlineBytes = Buffer.byteLength(inlineBody);
      if (deltaBodyBytes !== null && deltaBodyBytes < fullBodyBytes)
        return {
          ...delta,
          transport: {
            ...delta.transport,
            selectionReason: 'smaller-serialized-delta-body',
            fullBodyBytes,
            deltaBodyBytes,
          },
        };
      if (fullBodyBytes <= 120000)
        return {
          prompt,
          purpose: 'inline-review',
          transport: {
            ...resolution.transport,
            mode: 'inline',
            reason: 'complete-small-inventory',
            nativeFallback: false,
            suppliedFiles: files.length,
            providedBodyBytes: fullBodyBytes,
            providedInlineBytes,
            ...(deltaFallback ? { deltaFallback } : {}),
            ...(deltaBodyBytes !== null
              ? { selectionReason: 'smaller-or-equal-full-inline-body', fullBodyBytes, deltaBodyBytes }
              : {}),
          },
        };
      reason = 'serialized-body-bound';
    } else reason = 'incomplete-inline-snapshots';
  }
  if (delta?.prompt) return delta;
  const maxBytes = Math.max(1, Math.min(job.contextBytes ?? 24000, 120000 - Buffer.byteLength(head)));
  const context = await readScopeContext(
      state,
      { ...job, files: job.files.filter(p => !criteriaContext.files.some(f => f.path === p)) },
      { maxBytes },
    ),
    inlineBody = formatScopeContext(context),
    prompt = head + inlineBody;
  if (contract && Buffer.byteLength(prompt) > 120000) return contractOverflow();
  return {
    prompt,
    purpose: undefined,
    transport: {
      ...resolution.transport,
      mode: 'tools',
      reason,
      nativeFallback: job.nativeReviewRequired === true,
      suppliedFiles: context.files.length,
      providedBodyBytes: Buffer.byteLength(prompt),
      providedInlineBytes: Buffer.byteLength(inlineBody),
    },
  };
}
