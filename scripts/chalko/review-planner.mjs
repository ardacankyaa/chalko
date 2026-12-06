import { hash, coversReviewJob } from './evidence.mjs';
import { reviewCriteriaFiles } from './context.mjs';
import { assignContract } from './contract.mjs';
import { reviewPromptHashes, securityPromptHashes, authPromptHashes, promptVariantKey } from './review-context.mjs';
import {
  PROMPT_VERSION,
  backendCandidateFiles,
  backendPrefixMayHaveChanged,
  reviewsBackend,
  reviewsAgentSurface,
  reviewsFrontendSecurity,
  reviewsAuth,
} from './prompts.mjs';
import { bindReviewSupport } from './scope-recheck.mjs';
import { MAX_VISUAL_INPUTS } from './vision-input.mjs';
import { DEFAULTS } from './execution-options.mjs';

// The combined-small threshold: one comprehensive source/architecture/security job (buildReviewJobs) and the supporting context a
// tool-less repair proposal receives (requestRepair). Deliberately different from INLINE_SMALL_MAX_FILES/BYTES (12 files/8 KiB,
// review-context.mjs), which decides whether a review gets its source inline with file tools disabled: that transport switch stays
// tighter, so under combined-small a 13-24 file repository is reviewed as one combined job but still with file tools
// (combined-inline instead inlines any comprehensive job whose snapshot fits INLINE_BUDGET).
export const SMALL_REPO_MAX_FILES = 24,
  SMALL_REPO_MAX_BYTES = 16384;
export const sameScope = (key, job) => key === job.scopeHash || !!job.legacyScopeHashes?.includes(key);

export const INLINE_BUDGET = Object.freeze({ files: 60, bytes: 65536, contextBytes: 80000, criteriaBytes: 24000 });
export function inlineFits(manifest, criteriaFiles = reviewCriteriaFiles(manifest)) {
  const files = manifest.files ?? [],
    size = f => manifest.fileContextBytes?.[f],
    sum = list => list.reduce((n, f) => n + (Number.isSafeInteger(size(f)) && size(f) > 0 ? size(f) : Infinity), 2);
  return (
    files.length > 0 &&
    files.length <= INLINE_BUDGET.files &&
    files.every(f => Number.isSafeInteger(manifest.fileSizes?.[f]) && manifest.fileSizes[f] >= 0) &&
    files.reduce((n, f) => n + manifest.fileSizes[f], 0) <= INLINE_BUDGET.bytes &&
    sum(files.filter(f => !criteriaFiles.includes(f))) <= INLINE_BUDGET.contextBytes &&
    sum(criteriaFiles) <= INLINE_BUDGET.criteriaBytes
  );
}
const SCOPE_FILES = 12,
  SCOPE_BYTES = 80000,
  MIN_GROUP = 3;
/** Source scopes grouped by directory (two levels, small groups folded into their top directory, then one shared group), each
 * chunked by the 12-file/80 KB bound, with ids named after the group. Grouping before chunking means a file addition or size change
 * shifts boundaries only inside the edited directory's group, preserving review evidence for unrelated groups. */
export function sourceBatches(files, contextBytes = {}) {
  // An inventory that fits one scope stays one job: grouping it would only add provider calls.
  const sizes = files.map(f => contextBytes?.[f]),
    fits =
      files.length <= SCOPE_FILES &&
      sizes.every(s => Number.isSafeInteger(s) && s > 0) &&
      sizes.reduce((n, s) => n + s, 2) <= SCOPE_BYTES;
  if (fits) return files.length ? [{ id: 'source-0', files }] : [];
  const dirs = f => f.split('/').slice(0, -1);
  const tally = keyOf => {
    const m = new Map();
    for (const f of files) {
      const k = keyOf(f);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const two = f => dirs(f).slice(0, 2).join('/'),
    one = f => dirs(f).slice(0, 1).join('/');
  const twos = tally(two),
    ones = tally(one);
  // null is the shared group of files whose directories hold fewer than three files; a real folder may be named "(other)".
  const key = f =>
    two(f) && twos.get(two(f)) >= MIN_GROUP ? two(f) : one(f) && ones.get(one(f)) >= MIN_GROUP ? one(f) : null;
  const groups = new Map();
  for (const f of files) {
    const k = key(f);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  // Ids stay readable (source-src-domain, chunks source-src-domain-2). A group whose name another group also gives (src/a-b and
  // src/a/b, a folder named other) or that reads as another group's chunk (src/foo-2 beside src/foo) gets a hash of its directory
  // instead, decided from the whole set of groups so input order cannot move an id. Before this, src/foo-2 shared its id with the
  // second chunk of src/foo, and two scopes with one id share their review records.
  const slugOf = k => (k === null ? 'other' : k.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'root'),
    slugs = new Map();
  for (const k of groups.keys()) slugs.set(slugOf(k), [...(slugs.get(slugOf(k)) ?? []), k]);
  const clashes = k => {
    const s = slugOf(k),
      chunk = /^(.+)-\d+$/.exec(s);
    return k !== null && (slugs.get(s).length > 1 || (!!chunk && slugs.has(chunk[1])));
  };
  const out = [],
    used = new Set();
  for (const [k, members] of groups) {
    const base = 'source-' + slugOf(k) + (clashes(k) ? '-h' + hash(k).slice(0, 12) : '');
    let batch = [],
      bytes = 2,
      part = 1;
    const flush = () => {
      const id = part === 1 ? base : base + '-' + part;
      if (used.has(id)) throw Error('Duplicate source review scope identity: ' + id);
      used.add(id);
      out.push({ id, files: batch });
      part++;
      batch = [];
      bytes = 2;
    };
    for (const file of members) {
      const size = contextBytes?.[file],
        known = Number.isSafeInteger(size) && size > 0;
      if (batch.length && (batch.length >= SCOPE_FILES || bytes > SCOPE_BYTES || (known && bytes + size > SCOPE_BYTES)))
        flush();
      batch.push(file);
      if (known) bytes += size;
    }
    if (batch.length) flush();
  }
  return out;
}
/** The architecture pass's 12 files: package.json and the source files most of the project imports, then server and app entry
 * points. Alphabetical selection of the first 12 matching paths can let build scripts crowd app and server entry points out of the
 * scope. Without an import graph the old path rule applies. */
export function architectureFiles(manifest) {
  const legacy = manifest.files.filter(f => /^(?:src\/|scripts\/|app\/|web\/)|package.json$/.test(f)).slice(0, 12),
    imports = manifest.fileImports;
  if (!imports || !Object.keys(imports).length) return legacy;
  const importers = new Map();
  for (const deps of Object.values(imports)) for (const d of deps) importers.set(d, (importers.get(d) ?? 0) + 1);
  const code = manifest.files.filter(
    f =>
      /\.(?:[cm]?[jt]sx?|vue|svelte)$/.test(f) &&
      !/(?:^|\/)(?:tests?|__tests__|spec|scripts|docs)\/|\.(?:test|spec)\./.test(f),
  );
  const entry = f =>
    /(?:^|\/)(?:server|api)\//.test(f)
      ? 2
      : /(?:^|\/)(?:_layout|layout|index|main|app|page)\.[cm]?[jt]sx?$/.test(f)
        ? 1
        : 0;
  const ranked = code
    .map(f => [f, (importers.get(f) ?? 0) * 4 + entry(f)])
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en'))
    .map(([f]) => f);
  // The pass also covers security: up to three server or API files are always in it, even when little imports them.
  const server = ranked.filter(f => entry(f) === 2).slice(0, 3),
    pkg = manifest.files.includes('package.json') ? ['package.json'] : [];
  return ranked.length ? [...new Set([...pkg, ...server, ...ranked])].slice(0, 12) : legacy;
}
const CONFIG_FILE =
  /(?:package(?:-lock)?\.json|tsconfig.*\.json|.*config\.[cm]?[jt]s|AGENTS\.md|chalko\.config\.json)$/;
/** Reviewer prompt hashes (reviewPromptHashes) of the wording that PROMPT_VERSION 11 keys were recorded under, as of 9a12c74. While
 * the current wording still hashes to these, a review recorded under the PROMPT_VERSION 11 key formula is adopted (adoptLegacyKeys);
 * once the wording changes the old reviews are not current, which is the correct invalidation. */
const LEGACY_PROMPT_HASHES = Object.freeze({
  source: '8a51700076dcab2f426ac58dec80569a7e007746d47b1b7e1650c77f9152fc83',
  architecture: 'f31f457c65bbca19beb6a8b4f741806e914d7c9892f57e87610892e88d0ca6ab',
  comprehensive: '7775bc57dc60acf9fc4b4505ecb33e13361903390c94b6c1604871b9e406136e',
});
const DEPENDENCY_LOCK =
  /(?:^|\/)(?:npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.lock|Gemfile\.lock|Pipfile\.lock|poetry\.lock|uv\.lock|composer\.lock|go\.sum)$/i;
export function supportingImports(files, imports) {
  const assigned = new Set(files),
    seen = new Set(files),
    pending = [...files];
  while (pending.length)
    for (const path of imports[pending.pop()] ?? []) {
      if (!seen.has(path)) {
        seen.add(path);
        pending.push(path);
      }
    }
  return [...seen].filter(path => !assigned.has(path)).sort();
}
function mayImportComputed(assigned, dependencies, computedFiles) {
  return computedFiles.size > 0 && [...assigned, ...dependencies].some(path => computedFiles.has(path));
}
/** The keys the two earlier formulas give for the same inputs: PROMPT_VERSION 11 with line-ending-normalized hashes (3fecb32 to
 * 9a12c74) and with raw hashes (before 3fecb32). Both read only content hashes, criteria, configuration, the whole policy, stack,
 * transport and skill, so an equal legacy key means the inputs the review saw are unchanged. Live, 3fecb32 changed every scope
 * key of a CRLF worktree without a source change and the next stop re-reviewed all 21 source scopes (cycle d3b1be19). */
function legacyKeys(manifest, { criteriaFiles, config, strategy, reviewContext, skillHash, promptHashes }) {
  const variants = [manifest.fileReviewHashes, manifest.fileHashes].filter((h, i, a) => h && a.indexOf(h) === i);
  const context = h =>
    hash({
      reviewContext,
      criteria: criteriaFiles.map(p => [p, h[p]]),
      reviewStrategy: strategy,
      promptVersion: PROMPT_VERSION,
      stack: manifest.stack,
      policy: manifest.policyHash,
      config: config.map(f => [f, h[f]]),
      skillHash,
    });
  const when = (kind, make) =>
    promptHashes[kind] === LEGACY_PROMPT_HASHES[kind] ? [...new Set(variants.map(make))] : [];
  return {
    source: (files, deps) =>
      when('source', h =>
        hash({
          context: context(h),
          files: files.map(f => [f, h[f]]),
          ...(deps.length ? { imports: deps.map(f => [f, h[f]]) } : {}),
        }),
      ),
    architecture: () =>
      when('architecture', () => hash({ revision: manifest.revision, skillHash, promptVersion: PROMPT_VERSION })),
    comprehensive: () =>
      when('comprehensive', h => hash({ context: context(h), revision: manifest.revision, skillHash })),
    deltaContexts: () => when('comprehensive', h => context(h)),
  };
}
/** A review scope key holds only what can change the review: the reviewer's wording for the job kind (reviewPromptHashes), the
 * skill, criteria and configuration files, the review policy (chalko.config.json without visualReview, which only the visual job
 * reads), the stack and transport the prompt names, and the scope's own sources. CHALKO code, its checkout path, the project folder
 * and line endings are not part of it. legacyScopeHashes lists the earlier formulas' keys for the same inputs. */
export function buildReviewJobs(
  manifest,
  skillHash = '',
  {
    strategy = 'independent',
    reviewContext = 'tools',
    reviewSupport = {},
    reviewIdentity,
    promptHashes = reviewPromptHashes(),
  } = {},
) {
  if (!manifest.files.length) return [];
  const criteriaFiles = reviewCriteriaFiles(manifest);
  // chalko.config.json reaches the key through the review policy (without visualReview), not through its bytes; the scope that
  // holds the file still re-reviews it when it changes.
  const reviewHashes = manifest.fileReviewHashes ?? manifest.fileHashes,
    config = manifest.files.filter(f => CONFIG_FILE.test(f)),
    projectConfig = config.filter(f => !/(?:^|\/)chalko\.config\.json$/.test(f));
  const dependencyInputs = manifest.files
    .filter(file => DEPENDENCY_LOCK.test(file))
    .map(file => [file, manifest.fileHashes[file]]);
  const omittedInputs =
    manifest.excludedDataRevision ?? (manifest.excludedDataFileCount ? manifest.revision : undefined);
  const promptHashFor = (kind, backend, agent, frontend, auth) => {
    const key = promptVariantKey(kind, { backend, agent, frontend, auth });
    if (auth) return promptHashes[key] ?? authPromptHashes()[key];
    if (agent || frontend) return promptHashes[key] ?? securityPromptHashes()[key];
    return backend
      ? (promptHashes[kind + '+backend'] ?? reviewPromptHashes()[kind + '+backend'])
      : (promptHashes[kind] ?? null);
  };
  const keyContext = (kind, backend, prefixChanged = false, agent = false, frontend = false, auth = false) =>
    hash({
      reviewContext,
      ...(prefixChanged ? { backendPrefixPolicy: 1 } : {}),
      reviewIdentity,
      ...(dependencyInputs.length ? { dependencyInputs } : {}),
      omittedInputs,
      criteria: criteriaFiles.map(p => [p, reviewHashes[p]]),
      ...(kind === 'comprehensive' ? { reviewStrategy: strategy } : {}),
      prompt: promptHashFor(kind, backend, agent, frontend, auth),
      stack: manifest.stack,
      policy: manifest.reviewPolicyHash ?? manifest.policyHash,
      config: projectConfig.map(f => [f, reviewHashes[f]]),
      skillHash,
    });
  const sourceContexts = [keyContext('source', false), keyContext('source', true), keyContext('source', false, true)];
  const backendFor = (kind, files) => reviewsBackend({ root: manifest.root, manifest }, { kind, files });
  const agentFor = (kind, files) => reviewsAgentSurface({ root: manifest.root, manifest }, { kind, files });
  const frontendFor = (kind, files) => reviewsFrontendSecurity({ root: manifest.root, manifest }, { kind, files });
  const authFor = (kind, files) => reviewsAuth({ root: manifest.root, manifest }, { kind, files });
  const legacyCompatible = !dependencyInputs.length && !omittedInputs && !reviewIdentity,
    legacy = legacyKeys(manifest, { criteriaFiles, config, strategy, reviewContext, skillHash, promptHashes });
  const withLegacy = (job, keys) => {
    const old = keys.filter(k => k !== job.scopeHash);
    return old.length ? { ...job, legacyScopeHashes: old } : job;
  };
  const jobs = [],
    supported = job => bindReviewSupport(job, manifest, reviewSupport[job.id] ?? []);
  const rank = f =>
    /^(?:src|app|pages|server|scripts|web)\//.test(f)
      ? 0
      : /^(?:test|tests|qa)\//.test(f)
        ? 1
        : f.startsWith('.agents/')
          ? 4
          : f.endsWith('.md')
            ? 3
            : 2;
  const ordered = [...manifest.files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en'));
  const sized = ordered.every(f => Number.isSafeInteger(manifest.fileSizes?.[f]) && manifest.fileSizes[f] >= 0),
    rawBytes = sized ? ordered.reduce((n, f) => n + manifest.fileSizes[f], 0) : Infinity;
  const inline =
    strategy === 'combined-inline' && reviewContext === 'inline-small' && inlineFits(manifest, criteriaFiles);
  if (
    ['combined-small', 'combined-inline'].includes(strategy) &&
    ordered.length > 0 &&
    sized &&
    ((ordered.length <= SMALL_REPO_MAX_FILES && rawBytes <= SMALL_REPO_MAX_BYTES) || inline)
  ) {
    const backendReview = backendFor('comprehensive', ordered),
      agentSecurityReview = agentFor('comprehensive', ordered),
      frontendSecurityReview = frontendFor('comprehensive', ordered),
      authReview = authFor('comprehensive', ordered);
    const prefixChanged = !backendReview && backendPrefixMayHaveChanged(ordered, manifest),
      combined = keyContext(
        'comprehensive',
        backendReview,
        prefixChanged,
        agentSecurityReview,
        frontendSecurityReview,
        authReview,
      ),
      deltas =
        strategy === 'combined-inline' &&
        legacyCompatible &&
        !backendReview &&
        !agentSecurityReview &&
        !frontendSecurityReview &&
        !authReview &&
        !prefixChanged
          ? legacy.deltaContexts().filter(c => c !== combined)
          : [];
    return assignContract(
      [
        withLegacy(
          {
            criteriaFiles,
            backendReview,
            ...(authReview ? { authReview } : {}),
            ...(agentSecurityReview ? { agentSecurityReview } : {}),
            ...(frontendSecurityReview ? { frontendSecurityReview } : {}),
            id: 'source-architecture',
            kind: 'comprehensive',
            reviewObjectives: ['source', 'architecture', 'security'],
            files: ordered,
            scopeHash: hash({ context: combined, revision: manifest.revision, skillHash }),
            ...(strategy === 'combined-inline' ? { deltaContext: combined } : {}),
            ...(deltas.length ? { legacyDeltaContexts: deltas } : {}),
          },
          reviewIdentity ||
            backendReview ||
            agentSecurityReview ||
            frontendSecurityReview ||
            authReview ||
            prefixChanged
            ? []
            : legacy.comprehensive(),
        ),
      ].map(supported),
      manifest,
    );
  }
  // Text criteria already require explicit inspection in every worker. Do not
  // launch another worker solely to reread them; executable criteria stay in
  // source assignments, and a criteria-only repository still gets source jobs.
  const sharedTextCriteria = new Set(criteriaFiles.filter(f => /\.(?:md|markdown|txt|rst|adoc)$/i.test(f)));
  const sourceFiles = ordered.filter(f => !sharedTextCriteria.has(f));
  const batches = sourceBatches(sourceFiles.length ? sourceFiles : ordered, manifest.fileContextBytes);
  // A source scope stays current while its own files, their reachable imports and the shared context (criteria,
  // config, policy) are unchanged. An edited helper re-reviews its callers' scopes; unrelated scopes keep their review.
  // Dependency locks and omitted input digests are shared across review keys.
  // Before this, any code edit re-reviewed every scope: a 16-scope project paid a full review on each gate round.
  const imports = manifest.fileImports ?? {},
    computedFiles = new Set(manifest.computedImportFiles ?? []);
  const computedInputs = computedFiles.size ? hash(reviewHashes) : null;
  for (const { id, files } of batches) {
    const own = new Set(files),
      deps = supportingImports(files, imports).filter(f => Object.hasOwn(reviewHashes, f));
    const computed = mayImportComputed(files, deps, computedFiles);
    const direct = new Set(
      files.flatMap(f => imports[f] ?? []).filter(f => !own.has(f) && Object.hasOwn(reviewHashes, f)),
    );
    const backendReview = backendFor('source', files),
      agentSecurityReview = agentFor('source', files),
      frontendSecurityReview = frontendFor('source', files),
      authReview = authFor('source', files);
    const prefixChanged = !backendReview && backendPrefixMayHaveChanged(files, manifest);
    const context =
      agentSecurityReview || frontendSecurityReview || authReview
        ? keyContext('source', backendReview, prefixChanged, agentSecurityReview, frontendSecurityReview, authReview)
        : sourceContexts[prefixChanged ? 2 : Number(backendReview)];
    jobs.push(
      withLegacy(
        {
          criteriaFiles,
          backendReview,
          ...(authReview ? { authReview } : {}),
          ...(agentSecurityReview ? { agentSecurityReview } : {}),
          ...(frontendSecurityReview ? { frontendSecurityReview } : {}),
          id,
          kind: 'source',
          contextBytes: 80000,
          files,
          scopeHash: hash({
            context,
            files: files.map(f => [f, reviewHashes[f]]),
            ...(deps.length ? { imports: deps.map(f => [f, reviewHashes[f]]) } : {}),
            ...(computed ? { computedInputs } : {}),
          }),
        },
        legacyCompatible &&
          !computed &&
          !backendReview &&
          !agentSecurityReview &&
          !frontendSecurityReview &&
          !authReview &&
          !prefixChanged &&
          deps.length === direct.size
          ? legacy.source(files, deps)
          : [],
      ),
    );
  }
  // The architecture pass sees its core files, the modules they import and the repository map. With an import graph it re-runs
  // when one of those files changes, an import edge changes or a file is added or removed; a content edit elsewhere (for example
  // a screen's layout) leaves it current. Without a graph (other languages) it re-runs on every revision as before.
  const arch = architectureFiles(manifest),
    graph = Object.entries(imports)
      .filter(([, d]) => d?.length)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const archDeps = supportingImports(arch, imports).filter(f => Object.hasOwn(reviewHashes, f)),
    backendReview = backendFor('architecture', arch),
    agentSecurityReview = agentFor('architecture', arch),
    frontendSecurityReview = frontendFor('architecture', arch),
    authReview = authFor('architecture', arch),
    candidates = backendCandidateFiles(manifest.files);
  const prefixChanged = !backendReview && backendPrefixMayHaveChanged([...arch, ...candidates], manifest),
    archContext = keyContext(
      'architecture',
      backendReview,
      prefixChanged,
      agentSecurityReview,
      frontendSecurityReview,
      authReview,
    );
  // An old graph-based key omitted the prompt variant and could classify from a route outside its core.
  // Bump only these frontend architecture keys when past wording cannot be inferred from keyed inputs.
  const keyedArchFiles = new Set([...arch, ...archDeps]);
  const unboundLegacyVariant = !backendReview && graph.length > 0 && candidates.some(file => !keyedArchFiles.has(file));
  const computedArch = mayImportComputed(arch, archDeps, computedFiles);
  const archKey = graph.length
    ? hash({
        context: archContext,
        ...(unboundLegacyVariant ? { backendReview: false } : {}),
        files: arch.map(f => [f, reviewHashes[f]]),
        imports: archDeps.map(f => [f, reviewHashes[f]]),
        inventory: manifest.files,
        graph,
        ...(computedArch ? { computedInputs } : {}),
      })
    : hash({ context: archContext, revision: manifest.revision });
  // A project of standalone pages (a game, deck or sales report in one HTML file) gives the architecture pass no files. The pass then
  // explored the whole folder (about 245,000 tokens) and a later delta review, with nothing assigned, never completed, so the gate
  // could not verify (native A/B 2026-12-05). Assigning the page instead read it twice (about 440,000 more tokens). Source scopes
  // already cover every such file with the frontend security checklist, so no architecture pass is planned there.
  const pageProject = !arch.length && manifest.files.some(f => /\.html?$/i.test(f));
  if (!pageProject)
    jobs.push(
      withLegacy(
        {
          criteriaFiles,
          backendReview,
          ...(authReview ? { authReview } : {}),
          ...(agentSecurityReview ? { agentSecurityReview } : {}),
          ...(frontendSecurityReview ? { frontendSecurityReview } : {}),
          id: 'architecture-security',
          kind: 'architecture',
          contextBytes: 80000,
          files: arch,
          scopeHash: archKey,
        },
        reviewIdentity ||
          computedArch ||
          backendReview ||
          agentSecurityReview ||
          frontendSecurityReview ||
          authReview ||
          prefixChanged ||
          unboundLegacyVariant
          ? []
          : legacy.architecture(),
      ),
    );
  return assignContract(jobs.map(supported), manifest);
}
/** One independent review per scope can miss a real security gap that only a reviewer from another provider
 * finds. A high-risk scope is a review job with a security-focused prompt (auth, backend, agent surface, frontend security) or the
 * architecture-security pass; with the opt-in second review each gets a twin (withSecondOpinions). */
export const SECOND_OPINION_SUFFIX = '~second';
export const isHighRiskReviewJob = job =>
  !!job &&
  job.secondOpinion !== true &&
  (job.authReview === true ||
    job.backendReview === true ||
    job.agentSecurityReview === true ||
    job.frontendSecurityReview === true ||
    job.kind === 'architecture');
/** The plan with a second-opinion twin right after each high-risk job: same kind, files and review flags, id `<id>~second`,
 * secondOpinion:true and its own scope key, bound to the primary key and the second reviewer's adapter and model profile. A cached
 * primary review can never satisfy a twin, and another second reviewer re-reviews. Twins carry no legacy or delta reuse keys and no
 * contract items (contract verdicts stay with the primary), so a twin is always a full review. second: secondReviewProfile(options),
 * or null when the second review is off (the plan is then returned unchanged). Stop-gate and hook plans never get twins. */
export function withSecondOpinions(jobs, second) {
  if (!second?.adapter) return jobs;
  const identity = hash({ secondOpinion: 1, adapter: second.adapter, models: second.models ?? {} });
  return jobs.flatMap(job => {
    if (!isHighRiskReviewJob(job)) return [job];
    const { legacyScopeHashes, deltaContext, legacyDeltaContexts, contractItems, contractHash, ...rest } = job;
    return [
      job,
      {
        ...rest,
        id: job.id + SECOND_OPINION_SUFFIX,
        secondOpinion: true,
        scopeHash: hash({ secondOpinion: identity, primary: job.scopeHash }),
      },
    ];
  });
}
export function targetedRepairJobs(manifest, jobs, batch, { native = false } = {}) {
  if (!Array.isArray(jobs) || !jobs.length || !Array.isArray(batch) || !batch.length || native) return jobs ?? [];
  const imports = manifest?.fileImports ?? {},
    hasGraph = Object.values(imports).some(d => Array.isArray(d) && d.length > 0),
    computedFiles = new Set(manifest?.computedImportFiles ?? []);
  if (!hasGraph) return jobs;
  const knownFiles = new Set(manifest?.files ?? []),
    criteriaSet = new Set(manifest?.criteriaFiles ?? []);
  if (
    batch.some(
      f =>
        f?.id?.startsWith('check:') ||
        f?.id?.startsWith('contract:') ||
        ['visual', 'uiux', 'uiux-journey'].includes(f?.origin) ||
        !f?.path ||
        !knownFiles.has(f.path) ||
        CONFIG_FILE.test(f.path) ||
        DEPENDENCY_LOCK.test(f.path) ||
        criteriaSet.has(f.path) ||
        f?.jobId === 'architecture-security' ||
        f?.jobId === 'architecture-security' + SECOND_OPINION_SUFFIX,
    )
  )
    return jobs;
  const batchPaths = new Set(batch.map(f => f.path));
  const batchJobIds = new Set(batch.flatMap(f => [f.jobId, f.sourceTransition?.jobId]).filter(Boolean));
  const matches = new Set();
  for (const job of jobs) {
    const files = job.files ?? [],
      dependencies = supportingImports(files, imports);
    if (
      (job.contractItems?.length ?? 0) > 0 ||
      batchJobIds.has(job.id) ||
      files.some(f => batchPaths.has(f)) ||
      dependencies.some(f => batchPaths.has(f)) ||
      mayImportComputed(files, dependencies, computedFiles)
    )
      matches.add(job.id);
  }
  const paired = new Set(matches);
  for (const id of matches) {
    if (id.endsWith(SECOND_OPINION_SUFFIX)) paired.add(id.slice(0, -SECOND_OPINION_SUFFIX.length));
    else paired.add(id + SECOND_OPINION_SUFFIX);
  }
  const selected = jobs.filter(j => paired.has(j.id));
  return selected.length && selected.length < jobs.length ? selected : jobs;
}
export function visualCallCountForPolicy(visualReview, { mode = 'audit', improveUX = false } = {}) {
  if (!visualReview) return 0;
  const reviewers = mode === 'fix' && improveUX === true ? 3 : 1;
  return Math.max(1, Math.ceil((visualReview.views?.length ?? 1) / MAX_VISUAL_INPUTS)) * reviewers;
}
/** The calls that must remain before a repair is dispatched: the repair itself (plus a read-only visual diagnosis first when the
 * repair starts from visual findings), then one final review pass over every declared scope and every visual review call, since a
 * repair can invalidate all of them. The planner (reviewBudgetPlan) and the dispatch gates (repairReviewReserve, visual diagnosis)
 * both use this, so a plan that fits never meets a stricter repair gate on the same budget. */
export function repairCallReserve({ scopes, visualCalls = 0, diagnosis = false }) {
  return (diagnosis ? 2 : 1) + scopes + visualCalls;
}
const repairReserveFormula = ({ scopes, visualCalls = 0, diagnosis = false }) =>
  '1 repair' +
  (diagnosis ? ' + 1 visual diagnosis' : '') +
  ' + ' +
  scopes +
  ' final review scope(s)' +
  (visualCalls ? ' + ' + visualCalls + ' final visual review call(s)' : '');
/** Distinguish strict minimum mandatory calls for clean full completion from estimated calls when repairs/re-verification occur.
 * Qualification/smoke calls, review calls, repair reserve and final visual verification reserve are accounted separately.
 * minimumRepairReserve is the exact repair gate reserve (repairCallReserve) when a fix-mode repair is already pending;
 * repairRoundReserve/minimumRepairRoundCalls/fitsRepairRound report what one repair round needs in fix mode even before any finding,
 * so a clean-audit fit is not mistaken for room to repair. */
export function reviewBudgetPlan(
  manifest,
  {
    mode = 'audit',
    reviewStrategy = DEFAULTS.reviewStrategy,
    reviewContext = DEFAULTS.reviewContext,
    maxAgentCalls = null,
    callsSpent = 0,
    improveUX = false,
    smokeCalls = 0,
    deductSmokeFromMax = false,
    maxRounds = DEFAULTS.maxIterations,
    jobs = null,
    existingReviews = [],
    visualReviewed = false,
    hasOpenFindings = false,
    hasPendingRepair = hasOpenFindings,
    visualRepairPending = false,
    visualDiagnosis = visualRepairPending,
    repairDispatchable = true,
    repairScopes = null,
    secondReview = null,
  } = {},
) {
  // Second-opinion twins are review calls like any other: given jobs already hold them; a plan built here adds them for secondReview.
  const plannedJobs =
    jobs ??
    withSecondOpinions(buildReviewJobs(manifest, '', { strategy: reviewStrategy, reviewContext }), secondReview);
  const secondOpinionScopes = plannedJobs.filter(j => j.secondOpinion === true).length;
  const sourceScopes = plannedJobs.filter(j => j.kind !== 'architecture').length;
  const architectureScopes = plannedJobs.filter(j => j.kind === 'architecture').length;
  const pendingScopes = plannedJobs.filter(
    j =>
      !existingReviews.some(
        r =>
          (r.status === undefined || r.status === 'completed') &&
          r.jobId === j.id &&
          sameScope(r.scopeHash, j) &&
          coversReviewJob(j, r),
      ),
  ).length;
  const visualCalls = visualCallCountForPolicy(manifest.visualReview, { mode, improveUX });
  const pendingVisualCalls = visualReviewed ? 0 : visualCalls;
  const qualificationReserve = Number.isSafeInteger(smokeCalls) && smokeCalls > 0 ? smokeCalls : 0;
  // A visual finding is repaired only after a read-only diagnosis maps it to source. Whether that diagnosis comes first is the loop's
  // own condition (visualDiagnosisFirst), which taskBudgetPlan evaluates; without it any pending visual repair counts the diagnosis.
  const repairPending = mode === 'fix' && (hasPendingRepair || visualRepairPending),
    repairDiagnosis = repairPending && visualRepairPending && visualDiagnosis === true;
  const targetedReserve =
    repairPending &&
    !repairDiagnosis &&
    Number.isSafeInteger(repairScopes) &&
    repairScopes > 0 &&
    repairScopes < plannedJobs.length;
  const effectiveRepairScopes = targetedReserve ? repairScopes : plannedJobs.length;
  const repairRoundReserve =
    mode === 'fix' ? repairCallReserve({ scopes: plannedJobs.length, visualCalls, diagnosis: repairDiagnosis }) : 0;
  const minimumRepairReserve = repairPending
    ? repairCallReserve({ scopes: effectiveRepairScopes, visualCalls, diagnosis: repairDiagnosis })
    : 0;
  const minimumMandatoryCalls = pendingScopes + pendingVisualCalls + minimumRepairReserve;
  const minimumRepairRoundCalls = mode === 'fix' ? pendingScopes + pendingVisualCalls + repairRoundReserve : null;
  const finalVerificationReserve = visualCalls;
  // In fix mode the estimate never falls below the reserve the repair gate demands before the first repair.
  const repairReserve =
    mode === 'fix' || hasOpenFindings
      ? Math.max(
          mode === 'fix' ? repairRoundReserve - finalVerificationReserve : 0,
          Math.max(2, Math.ceil(plannedJobs.length / 4)) * Math.max(1, maxRounds ?? DEFAULTS.maxIterations),
        )
      : Math.max(2, Math.ceil(plannedJobs.length / 4));
  const estimatedFullCompletionCalls =
    qualificationReserve + pendingScopes + pendingVisualCalls + repairReserve + finalVerificationReserve;
  const availableWorkflowCalls = Number.isSafeInteger(maxAgentCalls)
    ? Math.max(0, maxAgentCalls - callsSpent - (deductSmokeFromMax ? qualificationReserve : 0))
    : null;
  const repairReserveFormulaText =
    mode === 'fix'
      ? targetedReserve
        ? '1 repair + ' +
          effectiveRepairScopes +
          ' targeted review scope(s) (of ' +
          plannedJobs.length +
          ')' +
          (visualCalls ? ' + ' + visualCalls + ' final visual review call(s)' : '')
        : repairReserveFormula({ scopes: plannedJobs.length, visualCalls, diagnosis: repairDiagnosis })
      : null;
  return {
    totalScopes: plannedJobs.length,
    sourceScopes,
    architectureScopes,
    secondOpinionScopes,
    pendingScopes,
    visualCalls,
    pendingVisualCalls,
    qualificationReserve,
    minimumRepairReserve,
    repairRoundReserve,
    repairReserveFormula: repairReserveFormulaText,
    repairDiagnosis,
    repairDispatchable: repairPending ? repairDispatchable !== false : null,
    minimumRepairRoundCalls,
    repairReserve,
    finalVerificationReserve,
    minimumMandatoryCalls,
    estimatedFullCompletionCalls,
    maxAgentCalls,
    callsSpent,
    availableWorkflowCalls,
    fitsMinimumMandatory: availableWorkflowCalls === null ? null : availableWorkflowCalls >= minimumMandatoryCalls,
    fitsRepairRound:
      availableWorkflowCalls === null || minimumRepairRoundCalls === null
        ? null
        : availableWorkflowCalls >= minimumRepairRoundCalls,
    fitsEstimatedFull:
      availableWorkflowCalls === null
        ? null
        : availableWorkflowCalls >= estimatedFullCompletionCalls - qualificationReserve,
  };
}

const scopePriority = job => {
  const files = job.files ?? [];
  if (files.some(f => /^(?:server|api)\//.test(f)) && job.kind !== 'architecture') return 0;
  if (job.kind === 'architecture' || job.kind === 'comprehensive') return 1;
  if (
    files.some(
      f => /^(?:src|app|web|pages)\//.test(f) && !/(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\./.test(f),
    )
  )
    return 2;
  if (files.some(f => /^(?:scripts\/|package\.json|chalko\.config\.json)/.test(f))) return 3;
  if (files.some(f => /^(?:tests?|qa)\/|\.(?:test|spec)\./.test(f))) return 4;
  return 5;
};
/** On multi-scope repositories (>3 scopes), prioritize a core server/runtime scope and architecture/security ahead of remaining source/test/script/docs/catch-all batches without altering job ids or scope hashes. When no server/api batch exists, place architecture-security right after the first core batch so early critical integration & visual inspection run within the first 2-3 calls. */
export function prioritizePendingScopes(pending) {
  const ranked = [...pending]
    .map((job, index) => ({ job, index, rank: scopePriority(job) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  // An architecture second-opinion twin stays right behind its primary: the first core batch moves ahead of both.
  const core = ranked[0]?.job.kind === 'architecture' ? ranked.findIndex(x => x.job.kind !== 'architecture') : -1;
  if (core > 0 && ranked[core].rank <= 2) ranked.unshift(...ranked.splice(core, 1));
  return ranked.map(x => x.job);
}
export function reviewIdentity(options) {
  if (options.adapter === 'api')
    return hash({ adapter: options.adapter, endpoint: options.apiEndpoint, models: options.models });
  if (['opencode', 'antigravity'].includes(options.adapter))
    return hash({
      adapter: options.adapter,
      models: options.models,
      ...(options.adapter === 'antigravity' ? { policy: 'private-acp-inline-v2' } : {}),
    });
  return undefined;
}
