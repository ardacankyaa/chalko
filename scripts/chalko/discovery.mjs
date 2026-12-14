import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inspectRepository, deduplicateChecks } from './repository.mjs';
import { hash } from './evidence.mjs';
import { readProductJourneys, productJourneysDigest, journeyCaptureViews } from './product-journeys.mjs';
import { visualPolicy, isVisualShorthand, expandVisualShorthand } from './visual-phase.mjs';
import { uiuxApplyPolicy } from './visual-apply.mjs';
import {
  builtInUiCheck,
  discoverUiTarget,
  parseUiConfig,
  uiViewId,
  sectionViewId,
  UI_CAPTURE_PACKET,
  DEFAULT_VIEWPORTS,
} from './ui-check.mjs';
import { MAX_VISUAL_VIEWS } from './vision-input.mjs';
import { uiPlan } from './ui-routes.mjs';
import { reviewCriteriaFiles, visualReferenceFiles } from './context.mjs';
import { discoverContract } from './contract.mjs';
import { builtInSecurityCheck, parseSecurityScanConfig } from './security-scan.mjs';
import { parseObserveConfig } from './observe-rules.mjs';
import { parseDataQualityConfig } from './data-quality.mjs';
import { readPolicyFile } from './policy-file.mjs';

export { readPolicyFile, POLICY_FILES } from './policy-file.mjs';

export const MAX_ISOLATED_REGRESSIONS = 64;
export const REGRESSION_INVENTORY_CHECK = 'regression/inventory';
export const isolatedRegression = p => /^checks\/added\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,100}\.test\.mjs$/.test(p);
const CHECK_ID = /^[a-zA-Z0-9:_./-]{1,120}$/;

function validCheckId(id) {
  return (
    typeof id === 'string' &&
    CHECK_ID.test(id) &&
    !id.includes('..') &&
    !id.includes('//') &&
    !id.startsWith('/') &&
    !id.endsWith('/') &&
    !id.startsWith('.') &&
    id !== REGRESSION_INVENTORY_CHECK &&
    !id.startsWith('regression:')
  );
}

export function validateRelativeCheckCwd(cwd) {
  if (
    typeof cwd !== 'string' ||
    !cwd ||
    cwd.length > 240 ||
    /[\x00-\x1f\x7f]/.test(cwd) ||
    cwd.includes('\\') ||
    cwd.includes(':') ||
    cwd.startsWith('/') ||
    cwd.endsWith('/')
  ) {
    throw Error('Check working directory (cwd) must be a relative POSIX directory path inside the selected repository');
  }
  const segments = cwd.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || /[. ]$/.test(seg))) {
    throw Error('Check working directory (cwd) contains invalid path segments');
  }
  return cwd;
}

export async function resolveSafeCheckCwd(root, relCwd) {
  validateRelativeCheckCwd(relCwd);
  const realRoot = await realpath(resolve(root));
  let current = realRoot;
  for (const segment of relCwd.split('/')) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch {
      throw Error('Check working directory does not exist inside the selected repository: ' + relCwd);
    }
    if (info.isSymbolicLink())
      throw Error('Check working directory must not traverse a symbolic link or junction: ' + relCwd);
    if (!info.isDirectory()) throw Error('Check working directory must be a directory: ' + relCwd);
  }
  const target = join(realRoot, relCwd);
  const rel = relative(realRoot, target);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    throw Error('Check working directory escapes the selected repository: ' + relCwd);
  const realTarget = await realpath(target);
  const realRel = relative(realRoot, realTarget);
  if (!realRel || isAbsolute(realRel) || realRel === '..' || realRel.startsWith('..' + sep) || realTarget !== target) {
    throw Error('Check working directory resolves outside or differently from the selected repository path: ' + relCwd);
  }
  return target;
}

export async function readPolicy(root) {
  const loaded = await readPolicyFile(root);
  const config = loaded ? JSON.parse(loaded.text) : {};
  if (
    config.criteriaFiles !== undefined &&
    (!Array.isArray(config.criteriaFiles) ||
      config.criteriaFiles.length > 20 ||
      config.criteriaFiles.some(p => typeof p !== 'string'))
  )
    throw Error('Invalid configured criteria files');
  if (config.criteria !== undefined) {
    if (!Array.isArray(config.criteria) || config.criteria.length > 50) throw Error('Invalid configured criteria');
    const seen = new Set();
    for (const entry of config.criteria) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        Object.keys(entry).some(k => !['id', 'goal', 'criteriaPath', 'checkId', 'scenarioId'].includes(k))
      )
        throw Error('Invalid configured criteria');
      if (typeof entry.id !== 'string' || !/^[a-zA-Z0-9:_-]{1,80}$/.test(entry.id) || seen.has(entry.id))
        throw Error('Invalid configured criteria');
      seen.add(entry.id);
      if (
        typeof entry.goal !== 'string' ||
        !entry.goal.trim() ||
        entry.goal.length > 500 ||
        /[\x00-\x1f\x7f]/.test(entry.goal)
      )
        throw Error('Invalid configured criteria');
      if (
        entry.criteriaPath !== undefined &&
        (typeof entry.criteriaPath !== 'string' ||
          entry.criteriaPath.length > 240 ||
          entry.criteriaPath.includes('\\') ||
          /[\x00-\x1f\x7f]/.test(entry.criteriaPath) ||
          /^[a-z]:/i.test(entry.criteriaPath) ||
          entry.criteriaPath.split('/').some(s => !s || s === '.' || s === '..'))
      )
        throw Error('Invalid configured criteria');
      if (
        entry.checkId !== undefined &&
        (typeof entry.checkId !== 'string' ||
          !/^[a-zA-Z0-9:_./-]{1,120}$/.test(entry.checkId) ||
          entry.checkId.includes('..') ||
          entry.checkId.includes('//') ||
          entry.checkId.startsWith('/') ||
          entry.checkId.endsWith('/') ||
          entry.checkId.startsWith('.'))
      )
        throw Error('Invalid configured criteria');
      if (
        entry.scenarioId !== undefined &&
        (typeof entry.scenarioId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(entry.scenarioId))
      )
        throw Error('Invalid configured criteria');
    }
  }
  if (config.checks !== undefined && (!Array.isArray(config.checks) || config.checks.length > 30))
    throw Error('Invalid configured checks');
  const seenCheckIds = new Set();
  for (const c of config.checks || []) {
    if (
      !c ||
      typeof c !== 'object' ||
      Array.isArray(c) ||
      !validCheckId(c.id) ||
      seenCheckIds.has(c.id) ||
      !Array.isArray(c.command) ||
      !c.command.length ||
      !c.command.every(v => typeof v === 'string' && v.length < 4096 && !v.includes('\0'))
    )
      throw Error(
        'Checks need a unique id and argv; cwd must be a safe relative directory inside the selected repository',
      );
    seenCheckIds.add(c.id);
    if (c.cwd !== undefined) await resolveSafeCheckCwd(root, c.cwd);
  }
  for (const c of config.checks || [])
    if (c.journeys !== undefined && typeof c.journeys !== 'boolean')
      throw Error('Journey-consuming checks need an explicit boolean policy');
  if (config.visualReview !== undefined) {
    if (!isVisualShorthand(config.visualReview)) visualPolicy(config.visualReview);
    else {
      if (
        config.visualReview !== true &&
        config.visualReview.criteria !== undefined &&
        (typeof config.visualReview.criteria !== 'string' ||
          !config.visualReview.criteria.trim() ||
          config.visualReview.criteria.length > 8000)
      )
        throw Error('Invalid visual review policy');
      expandVisualShorthand(config.visualReview, { packet: '.chalko/captures/ui.json', views: ['__preview__'] });
    }
  }
  if (config.securityScan !== undefined) parseSecurityScanConfig(config.securityScan);
  if (config.observe !== undefined) parseObserveConfig(config.observe);
  if (config.dataQuality !== undefined) parseDataQualityConfig(config.dataQuality);
  if (config.verifyFindings !== undefined && typeof config.verifyFindings !== 'boolean')
    throw Error('Invalid verifyFindings policy');
  return config;
}
/** Resolve the same view IDs for preflight and review before the capture packet is bounded. */
export async function plannedVisualViews(manifest, target, ui, journeys, polish) {
  const routes = target.routes ?? ['/'];
  const viewports = ui?.viewports ?? DEFAULT_VIEWPORTS;
  const configured = routes.flatMap(r => viewports.map(v => uiViewId(r, v)));
  if (configured.length > MAX_VISUAL_VIEWS)
    throw Error(
      'visualReview reviews at most ' +
        MAX_VISUAL_VIEWS +
        ' views, but ui routes x viewports give ' +
        configured.length +
        '; narrow ui.routes or ui.viewports in chalko.config.json',
    );
  // The UI check prioritizes affected screens over the remaining configured routes.
  const plan =
    target.kind === 'static' || !target.routes
      ? { routes, visualViews: configured }
      : await uiPlan(manifest.root, { routes, viewports, manifest, maxViews: MAX_VISUAL_VIEWS, viewId: uiViewId });
  const ids = [...plan.visualViews, ...journeyCaptureViews(journeys)];
  for (const route of plan.routes)
    for (const [w, h] of viewports)
      for (const section of ui?.sections ?? []) {
        if (section.route && section.route !== route) continue;
        if (section.viewport && (section.viewport[0] !== w || section.viewport[1] !== h)) continue;
        ids.push(sectionViewId(route, [w, h], section.id));
      }
  if (polish) {
    // Capture filenames must also be distinct on case-insensitive filesystems.
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id.toLowerCase()))
        throw Error('Polish has a duplicate view ID: ' + id + '. Use unique capture IDs.');
      seen.add(id.toLowerCase());
    }
    if (ids.length > MAX_VISUAL_VIEWS || plan.routes.length * viewports.length > MAX_VISUAL_VIEWS)
      throw Error(
        'Polish supports at most ' + MAX_VISUAL_VIEWS + ' views. Reduce routes, viewports, captures or sections.',
      );
  }
  return [...new Set(ids)].slice(0, MAX_VISUAL_VIEWS);
}

/** `uiPending`: the pre-prompt baseline of a project whose page does not exist yet (a greenfield folder) records visualReview as pending
 * instead of failing, so the Stop gate, which discovers again once the agent has written the page, still reviews it. */
export async function discover(root, { uiPending = false } = {}) {
  const manifest = await inspectRepository(root, { deduplicate: false }),
    policy = await readPolicy(root);
  // Apply explicit IDs and criteria before any automatic deduplication.
  const expanded = [...manifest.checks];
  for (const c of policy.checks || []) {
    const resolvedCwd = c.cwd !== undefined ? await resolveSafeCheckCwd(manifest.root, c.cwd) : manifest.root;
    const packageDir = c.cwd ?? '';
    const check = {
      ...c,
      required: true,
      cwd: resolvedCwd,
      packageDir,
      scope: packageDir || '(root)',
      source: 'config',
    };
    const i = expanded.findIndex(x => x.id === c.id);
    if (i < 0) expanded.push(check);
    else expanded[i] = check;
  }
  const criterionChecks = new Set((policy.criteria ?? []).map(criterion => criterion.checkId));
  const deduped = deduplicateChecks(expanded, manifest.workspaces, criterionChecks, manifest.checks);
  manifest.checks = deduped.checks;
  manifest.deduplicatedChecks = deduped.deduplicatedChecks;
  // The portable task permits isolated added regressions without rewriting
  // original checks. Every such file strengthens the gate as a required check.
  // Built-in rendered UI check (scripts/chalko/ui-check.mjs): added only when no runtime-ui/chalko:ui check is configured and a UI target exists.
  // It plays added journeys, so it is decided before journey files are validated; it is still listed after the added regression checks.
  const builtInUi = await builtInUiCheck(manifest, policy),
    consumers = [...manifest.checks, ...(builtInUi ? [builtInUi] : [])].filter(c => c.journeys === true);
  const hasExplicitUi = manifest.checks.some(c => c.id === 'runtime-ui' || c.id === 'chalko:ui');
  if (policy.ui === false && !hasExplicitUi) manifest.uiDisabled = true;
  if (consumers.length || manifest.files.some(p => p.startsWith('checks/added/') && p.endsWith('.journey.json'))) {
    if (!consumers.length)
      throw Object.assign(Error('Added UI journeys require a configured consuming validation check'), {
        code: 'invalid_product_journey',
        path: 'checks/added',
      });
    const journeysHash = productJourneysDigest(await readProductJourneys(root));
    manifest.journeysHash = journeysHash;
    for (const c of consumers) c.journeysHash = journeysHash;
  }
  const addedTests = manifest.files.filter(isolatedRegression);
  if (addedTests.length > MAX_ISOLATED_REGRESSIONS) {
    // Keep an explicit required blocker so status and stop hooks can report overflow without grading a partial inventory.
    manifest.checks.unshift({
      id: REGRESSION_INVENTORY_CHECK,
      required: true,
      cwd: manifest.root,
      command: [],
      blockedReason:
        'Discovered ' +
        addedTests.length +
        ' isolated regression tests, above the limit of ' +
        MAX_ISOLATED_REGRESSIONS +
        '. Move larger suites out of checks/added/ and configure them as a required check.',
    });
  } else
    for (const path of addedTests) {
      const id = 'regression:' + hash(path).slice(0, 16);
      if (manifest.checks.some(c => c.id === id)) throw Error('Reserved added regression check ID');
      manifest.checks.push({
        id,
        required: true,
        cwd: manifest.root,
        command: [
          process.execPath,
          '--permission',
          '--frozen-intrinsics',
          '--no-warnings',
          '--allow-fs-read=' + manifest.root,
          path,
        ],
      });
    }
  if (builtInUi) manifest.checks.push(builtInUi);
  const builtInSecurity = builtInSecurityCheck(manifest, policy);
  if (builtInSecurity) manifest.checks.push(builtInSecurity);
  // visualReview: true (or only criteria) reviews the built-in check's screenshots, one view per route and viewport.
  let visual = policy.visualReview;
  if (visual !== undefined && isVisualShorthand(visual) && !builtInUi && uiPending && !hasExplicitUi) {
    manifest.visualReviewPending = 'no UI target yet';
    visual = undefined;
  }
  if (visual !== undefined && isVisualShorthand(visual)) {
    if (!builtInUi)
      throw Error(
        'visualReview without packet and views needs the built-in UI check (a UI target, and no runtime-ui check); with a runtime-ui check, declare its packet and views',
      );
    const ui = parseUiConfig(policy.ui);
    const target = await discoverUiTarget(manifest.root, ui);
    const views = await plannedVisualViews(
      manifest,
      target,
      ui,
      await readProductJourneys(manifest.root),
      visual.polish,
    );
    visual = expandVisualShorthand(visual, { packet: UI_CAPTURE_PACKET, views });
  }
  manifest.visualReview = visual === undefined ? null : visualPolicy(visual);
  if (manifest.visualReview?.contextFiles?.some(p => !manifest.files.includes(p)))
    throw Error('Configured visual context file must be an inventoried repository path');
  if (manifest.visualReview) {
    const refs = visualReferenceFiles(manifest, manifest.visualReview.contextFiles ?? []);
    manifest.visualContextFiles = refs;
    if (refs.length || manifest.visualReview.brief)
      manifest.visualContextHash = hash({
        brief: manifest.visualReview.brief ?? null,
        files: refs.map(p => [p, manifest.fileHashes[p]]),
      });
  }
  manifest.uiuxApply = uiuxApplyPolicy(visual?.applyOpportunities);
  if (
    manifest.visualReview &&
    !manifest.checks.some(c => (c.id === 'runtime-ui' || c.id === 'chalko:ui') && c.required !== false)
  )
    throw Error('Visual review requires a mandatory runtime-ui or chalko:ui capture check');
  const criteria = (policy.criteria ?? []).map(c => ({
    id: c.id,
    goal: c.goal.trim(),
    criteriaPath: c.criteriaPath ?? null,
    checkId: c.checkId ?? null,
    scenarioId: c.scenarioId ?? null,
  }));
  if (criteria.some(c => c.criteriaPath !== null && !manifest.files.includes(c.criteriaPath)))
    throw Error('Configured criterion path must be an inventoried repository path');
  manifest.criteria = criteria;
  manifest.criteriaFiles = reviewCriteriaFiles(manifest, policy.criteriaFiles ?? []);
  manifest.observeRules = parseObserveConfig(policy.observe);
  // Declared training or evaluation data: measured for first-round evidence and protected like a validator input.
  manifest.dataQuality = parseDataQualityConfig(policy.dataQuality);
  if (policy.verifyFindings === true) manifest.verifyFindings = true;
  manifest.policyHash = hash(policy);
  const contract = await discoverContract(manifest, policy.criteriaFiles ?? []);
  if (contract) manifest.contract = contract;
  // Review scope keys use the policy without visualReview/observe/verifyFindings, so editing them never re-reviews unrelated source scopes.
  manifest.reviewPolicyHash = hash({
    ...policy,
    visualReview: undefined,
    observe: undefined,
    verifyFindings: undefined,
  });
  const summaries = manifest.checks.slice(0, 20).map(c => {
    const argv = JSON.stringify(c.command);
    return (
      c.id +
      ' [' +
      (c.required !== false ? 'required' : 'optional') +
      ']: ' +
      argv.slice(0, 240) +
      (argv.length > 240 ? ' [argv summary truncated]' : '') +
      (c.blockedReason ? ' [requires review]' : '')
    );
  });
  const effective =
    'Validation checks: ' +
    (summaries.join('; ') || 'None discovered or configured; establish explicit quality criteria') +
    (manifest.checks.length > 20
      ? '; ' + (manifest.checks.length - 20) + ' additional checks retained in the full manifest'
      : '');
  manifest.digest = manifest.digest.replace(/^Validation checks:.*$/m, () => effective).slice(0, 20000);
  return manifest;
}
