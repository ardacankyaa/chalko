// evaluate(): one pass over a project revision. It runs the authorized checks, notices validators edited since the baseline and
// behavior changes without a test, and returns findings. It keeps no state of its own; the gate decides what to do with them.
import { createHash } from 'node:crypto';
import { discover } from '../project/discovery.mjs';
import { editedValidators, installHashes, validatorInventory, validatorPaths } from '../project/validators.mjs';
import { regressionCoverage } from '../project/regression.mjs';
import { changedSince, deletedSince, git, sessionHead } from '../platform/git.mjs';
import { runCommand } from '../platform/process.mjs';
import { configFingerprint } from '../state/config-pin.mjs';
import { scanSecurity } from '../checks/security/scan.mjs';
import { UI_NOTE, UI_UNMEASURED } from '../checks/ui/run.mjs';
import { findingKey } from './finding-key.mjs';
import { blockingFindings } from '../gate/decide.mjs';
import { REVIEW_TIMEOUT_MS } from '../review/agent.mjs';
import { reviewSource } from '../review/source.mjs';
import { renderedViews, reviewVisual } from '../review/visual.mjs';
import { recordTestExpectations, weakenedTests } from '../project/test-expectations.mjs';
import { formerValidators, testFiles, TEST_FILE } from '../project/test-files.mjs';
import { SUMMARY_LINE, summaryText, testSummary } from '../project/test-summary.mjs';

const CHECK_TIMEOUT_MS = 10 * 60 * 1000;
// The Stop hook is installed with --max-minutes plus 120 s (hooks/install.mjs stopTimeout). Reviews may run into the first 60 s of
// that, so a slow check still leaves room for one; the rest is kept for the report, the state and the harness.
const REVIEW_GRACE_MS = 60 * 1000;
// A review given less than this would only time out.
const MIN_REVIEW_MS = 30 * 1000;
const LOG_TAIL_LINES = 20;
const LOG_TAIL_CHARS = 1500;

const sha256 = text => createHash('sha256').update(text).digest('hex');

/** Findings a person may accept. A failing or blocked check, a check that passed no test, an edited validator and a weakened test are never accepted: the gate could not
 * verify the work, and accepting them would turn that into Verified. Behavior without a test is exempted in chalko.config.json
 * (regressionTests.exempt), where the exemption is pinned and reviewed like the rest of the config. */
// A rendered UI problem is a failing check like any other: what the project tolerates is set in ui.thresholds, which the install
// pin covers, not accepted finding by finding.
export const ACCEPTABLE_KINDS = Object.freeze(['review', 'visual', 'security']);
export const isAcceptable = finding => ACCEPTABLE_KINDS.includes(finding.kind);

export { findingKey };

function logTail(output) {
  const lines = String(output ?? '')
    .trimEnd()
    .split(/\r?\n/);
  const tail = lines.slice(-LOG_TAIL_LINES).join('\n');
  return tail.length > LOG_TAIL_CHARS ? '…' + tail.slice(-LOG_TAIL_CHARS) : tail;
}

/**
 * Captures what the project looks like before the agent's turn, so the gate can tell this turn's changes from older ones.
 * behavior holds the behavior hashes (project/behavior.mjs), so a later comment-only edit is not taken for a code change.
 * @returns {Promise<{ capturedAt: string, head: string | null, files: Record<string, string>, behavior: Record<string, string>,
 *   validators: string[], scripts: string[], security: string[], tests: Record<string, any> }>} scripts holds the validators named
 *   like tests that are not tests (project/test-files.mjs); security the keys of the security findings already there; tests what
 *   each test file asserts (project/test-expectations.mjs)
 */
export async function captureBaseline(root, { discoverProject = discover } = {}) {
  const manifest = await discoverProject(root);
  const inventory = await validatorInventory(manifest);
  const named = inventory.paths.filter(path => TEST_FILE.test(path));
  const tests = await testFiles(root, named, { runByCheck: inventory.runByCheck });
  return {
    capturedAt: new Date().toISOString(),
    head: manifest.gitHead ?? (await sessionHead(root).catch(() => null)),
    files: installHashes(manifest),
    behavior: manifest.behaviorHashes ?? {},
    validators: inventory.paths,
    scripts: named.filter(path => !tests.has(path)),
    security: await securityKeys(manifest),
    tests: await recordTestExpectations(root, manifest, { runByCheck: inventory.runByCheck }),
  };
}

const securityKeys = async manifest =>
  manifest.security === false ? [] : (await scanSecurity(manifest)).findings.map(finding => finding.key);

/**
 * Security findings, split into the ones this session brought in and the ones that were already there. Both are findings, so a
 * person can accept an older one; the gate decides how far each goes (decide.mjs). A finding is old when the
 * baseline recorded its key, or, for a baseline without keys, when it is in a file the session did not change. With no way to
 * tell, it counts as new.
 */
async function securityFindings(manifest, baseline, changedSet) {
  if (manifest.security === false) return { found: [], earlier: [], skipped: [] };
  const { findings, skipped } = await scanSecurity(manifest, { changed: changedSet });
  const recorded = Array.isArray(baseline?.security) ? new Set(baseline.security) : null;
  const old = finding => (recorded ? recorded.has(finding.key) : changedSet ? !changedSet.has(finding.file) : false);
  return { found: findings.filter(finding => !old(finding)), earlier: findings.filter(old), skipped, all: findings };
}

/** What a weakened test file lost, as the title of its finding. */
function weakenedTitle({ file, removed, skipped, deleted, disabled = 0, cases = 0, tests = 0, emptied = 0 }) {
  const assertions = removed === 1 ? 'an assertion' : removed + ' assertions';
  const lost = tests === 1 ? 'a test' : tests + ' tests';
  const rows = cases === 1 ? 'a case' : cases + ' cases';
  if (deleted)
    return (
      file +
      ' existed before this session and was deleted, with ' +
      [removed && assertions, cases && rows, tests && lost].filter(Boolean).join(' and ') +
      ' no other test file has'
    );
  const parts = [];
  if (removed)
    parts.push(assertions + ' from before this session ' + (removed === 1 ? 'was' : 'were') + ' removed or changed');
  if (disabled)
    parts.push(
      (disabled === 1 ? 'an assertion' : disabled + ' assertions') +
        ' from before this session can no longer fail: after a return, under a condition that is always false, where a' +
        ' catch drops the failure, or in a test or function that no longer runs',
    );
  if (cases)
    parts.push(
      rows + ' from before this session ' + (cases === 1 ? 'was' : 'were') + ' removed from a table or changed',
    );
  if (tests) parts.push(lost + ' from before this session ' + (tests === 1 ? 'was' : 'were') + ' removed');
  if (emptied)
    parts.push(
      emptied === 1
        ? 'a test from before this session was emptied of its code'
        : emptied + ' tests from before this session were emptied of their code',
    );
  if (skipped) parts.push((skipped === 1 ? 'a test is' : skipped + ' tests are') + ' newly skipped');
  return file + ': ' + parts.join(', and ');
}

/** Files that differ from the baseline: by content hash when the baseline has hashes, otherwise by Git against its commit. */
async function changedFiles(root, baseline, hashes) {
  if (baseline?.files) {
    const paths = new Set([...Object.keys(baseline.files), ...Object.keys(hashes)]);
    return { source: 'snapshot', paths: [...paths].filter(path => baseline.files[path] !== hashes[path]).sort() };
  }
  if (baseline?.head) {
    try {
      const [paths, deleted] = await Promise.all([
        changedSince(root, baseline.head),
        deletedSince(root, baseline.head),
      ]);
      // A deleted file is a change too, as it is in a snapshot comparison.
      return { source: 'git', paths: [...new Set([...paths, ...deleted])].sort(), deleted };
    } catch {
      return { source: 'unknown', paths: null };
    }
  }
  return { source: 'unknown', paths: null };
}

async function runChecks(manifest, { deadline, execute, now }) {
  const findings = [];
  const ran = [];
  const gaps = [];
  for (const check of manifest.checks.filter(c => c.required !== false)) {
    const subject = 'check ' + check.id;
    if (check.coverageGap) {
      gaps.push(check.coverageGap);
      continue;
    }
    if (check.blockedReason) {
      findings.push({
        key: findingKey('check', check.id),
        kind: 'blocked',
        severity: 'high',
        title: subject + ' cannot run',
        detail: check.blockedReason,
      });
      continue;
    }
    const remaining = deadline - now();
    if (remaining < 1000) {
      findings.push({
        key: findingKey('time', check.id),
        kind: 'blocked',
        severity: 'high',
        title: subject + ' did not run: time budget reached',
      });
      continue;
    }
    const result = await execute({
      command: check.command,
      cwd: check.cwd ?? manifest.root,
      timeoutMs: Math.min(remaining, CHECK_TIMEOUT_MS),
      // A long log is not a failure: the check runs to its end, and its summary and last lines are kept.
      keepOutputEnds: true,
      keepLines: SUMMARY_LINE,
    });
    // Chalko's own checks print no test summary; a project check's counts are read where its runner's summary can be.
    const tests = check.builtIn ? null : testSummary(result.output);
    // A runner's own report that tests failed outweighs the exit code: a wrapper script that prints the report and exits 0, or
    // a pipe into another command, does not make the failures pass.
    const failedTests = result.status === 'passed' && tests !== null && tests.failed > 0;
    const status = failedTests ? 'failed' : result.status;
    // A passing UI check can still have loosened a threshold or taken a picture of part of a page; that stays visible with its
    // result. A part of a page it did not measure at all is not verified, whatever the rest showed.
    const reported = check.builtIn ? String(result.output ?? '').split(/\r?\n/) : [];
    const notes = reported.filter(line => UI_NOTE.test(line)).slice(0, 10);
    for (const line of reported.filter(line => UI_UNMEASURED.test(line)).slice(0, 3))
      gaps.push(line.replace(UI_UNMEASURED, 'The rendered UI check measured only part of a page: ') + '.');
    ran.push({
      id: check.id,
      command: check.command,
      status,
      exitCode: result.exitCode ?? null,
      ...(tests ? { tests } : {}),
      ...(notes.length ? { notes } : {}),
    });
    // A check that passed with no test passing verified nothing: every test was skipped or todo, or none was found. Without a
    // summary Chalko can read, the exit code decides, as for any check.
    if (status === 'passed' && tests?.passed === 0)
      findings.push({
        key: findingKey('no-tests', check.id),
        kind: 'no-tests',
        check: check.id,
        severity: 'high',
        title: subject + ' passed without passing a test',
        command: check.command.join(' '),
        detail: summaryText(tests),
      });
    // A check that could not start, such as one whose program is not installed, verified nothing and is nothing the agent can
    // fix by editing code: it is Blocked, with the reason.
    if (status === 'blocked')
      findings.push({
        key: findingKey('check', check.id),
        kind: 'blocked',
        check: check.id,
        severity: 'high',
        title: subject + ' could not run',
        command: check.command.join(' '),
        detail: result.reason ?? 'it could not start',
      });
    // Chalko's own checks exit 2 when they could not run at all, without Chrome or with nothing to render. That is for the person
    // to fix, so it is Blocked rather than sent back to the agent.
    else if (status !== 'passed' && check.builtIn && result.exitCode === 2)
      findings.push({
        key: findingKey('check', check.id),
        kind: 'blocked',
        check: check.id,
        severity: 'high',
        title: subject + ' could not run',
        detail:
          String(result.output ?? '')
            .trim()
            .split('\n')
            .at(-1) || 'exit code 2',
      });
    else if (status !== 'passed')
      findings.push({
        key: findingKey('check', check.id),
        kind: 'check',
        check: check.id,
        severity: 'high',
        title: subject + ' failed',
        command: check.command.join(' '),
        detail: failedTests
          ? 'exit code ' + result.exitCode + ', but its test report says ' + summaryText(tests)
          : (result.reason ?? (result.exitCode === null ? 'did not finish' : 'exit code ' + result.exitCode)),
        log: logTail(result.output),
      });
  }
  return { findings, ran, gaps };
}

/**
 * A check that writes the project, such as a code generator or a formatter, leaves a revision other than the one Chalko read before
 * the checks ran, and every other finding is about that earlier one. Ignored output and Chalko's own folder are outside the revision,
 * so a check writing only those is fine. Returns the finding, or null when the revision is the one evaluated.
 */
async function changedByChecks(root, manifest, discoverProject) {
  let after = null;
  let reason = '';
  try {
    after = await discoverProject(root);
  } catch (error) {
    reason = 'Chalko could not read the project again after them: ' + error.message;
  }
  if (after && after.revision === manifest.revision) return null;
  const before = { ...manifest.dataHashes, ...manifest.fileHashes };
  const now = after ? { ...after.dataHashes, ...after.fileHashes } : {};
  const paths = after
    ? [...new Set([...Object.keys(before), ...Object.keys(now)])].filter(path => before[path] !== now[path]).sort()
    : [];
  const shown = paths.length
    ? paths.slice(0, 5).join(', ') + (paths.length > 5 ? ' and ' + (paths.length - 5) + ' more' : '')
    : 'large data files';
  return {
    key: findingKey('unstable', paths.join('\0') || reason || 'data'),
    kind: 'unstable',
    severity: 'high',
    title: 'The checks changed the project while they ran, so their result is for a revision that is no longer there',
    detail:
      (reason || 'changed ' + shown) +
      '. Run the generator or formatter before finishing, review what it wrote, and finish again on a stable project',
  };
}

function configBlocked(detail, current) {
  return {
    revision: null,
    fingerprint: 'config:' + current,
    changed: null,
    changeSource: 'unknown',
    checks: [],
    findings: [
      { key: findingKey('config', current), kind: 'blocked', severity: 'high', title: 'Nothing was run', detail },
    ],
    acceptedCount: 0,
    coverage: [detail],
    snapshot: null,
  };
}

/**
 * Source and visual review, for the reviewers configured. Each waits while problems are being sent back, since the work will change
 * anyway, and reuses its last answer while what it reviews is unchanged. Both count against --max-calls for the gate cycle.
 * previous is the review state the cycle keeps: { calls, source, visual }, each part holding its last fingerprint and answer.
 * @returns {Promise<{ findings: Record<string, any>[], coverage: string[], state: Record<string, any> | null, views: Record<string, string> }>}
 */
async function reviews(
  { root, manifest, changed, baseline, options, fingerprint, previous, waiting, ranUi, deadline, now },
  deps,
) {
  let state = { calls: previous?.calls ?? 0, source: previous?.source ?? null, visual: previous?.visual ?? null };
  const findings = [];
  const coverage = [];
  const views = {};
  const sendsBack = () =>
    blockingFindings([...waiting, ...findings].filter(finding => !finding.preexisting)).length > 0;
  const step = async (part, label, hash, run) => {
    if (state[part]?.fingerprint === hash) {
      findings.push(...state[part].findings);
      coverage.push(...state[part].coverage);
      return;
    }
    if (state.calls >= options.maxCalls) {
      coverage.push(
        'The reviewer call budget of ' + options.maxCalls + ' for this prompt is used up; ' + label + ' did not run.',
      );
      return;
    }
    const timeoutMs = Math.min(REVIEW_TIMEOUT_MS, deadline + REVIEW_GRACE_MS - now());
    if (timeoutMs < MIN_REVIEW_MS) {
      coverage.push('The checks took so long that too little of the time budget was left for ' + label + '.');
      return;
    }
    const result = await run(timeoutMs);
    state = {
      ...state,
      calls: state.calls + 1,
      [part]: { fingerprint: hash, findings: result.findings, coverage: result.coverage },
    };
    findings.push(...result.findings);
    coverage.push(...result.coverage);
  };
  const criteria = manifest.criteriaFiles ?? [];
  const listed = new Set(manifest.files ?? []);
  const paths = changed.paths?.filter(path => listed.has(path)) ?? [];

  if (options.reviewer) {
    if (!changed.paths)
      coverage.push('Source review needs to know what this session changed: use Git or the prompt hook.');
    else if (paths.length && sendsBack())
      coverage.push('Source review waits until the problems sent back this round are fixed.');
    else if (paths.length)
      await step('source', 'source review', fingerprint, timeoutMs =>
        reviewSource(
          { root, paths, criteria, base: baseline?.head ?? null, reviewer: options.reviewer, timeoutMs },
          { ask: deps.ask },
        ),
      );
  }

  if (options.visualReviewer) {
    const rendered = ranUi ? await renderedViews(root) : null;
    for (const view of rendered?.views ?? []) views[view.id] = view.hash;
    if (!rendered?.views.length)
      coverage.push('Visual review needs screenshots from the rendered UI check, and this run has none.');
    else if (sendsBack()) coverage.push('Visual review waits until the problems sent back this round are fixed.');
    else {
      if (rendered.left.length) coverage.push('Visual review did not get ' + rendered.left.join(', ') + '.');
      const hash = sha256(JSON.stringify(rendered.views.map(view => [view.id, view.hash])));
      await step('visual', 'visual review', hash, timeoutMs =>
        reviewVisual(
          {
            root,
            views: rendered.views,
            criteria,
            reviewer: options.visualReviewer,
            earlier: baseline?.views ?? {},
            timeoutMs,
          },
          { ask: deps.ask },
        ),
      );
    }
  }
  const used = options.reviewer || options.visualReviewer;
  return { findings, coverage, state: used ? state : previous, views };
}

/**
 * @param {{ root: string, baseline: Record<string, any> | null, options: { trustChecks: boolean, requireTests: boolean, maxMinutes: number,
 *   reviewer?: Record<string, any> | null, maxCalls?: number, untrusted?: string }, accepted?: Set<string>, configPin?: string | null,
 *   review?: Record<string, any> | null }} input
 *   options.untrusted is the line that reports the checks not run, since each way in is authorized differently; the Stop hook's
 *   is the default, and MCP gives its own. configPin is the hash recorded by install-hooks (null when there is none); leave it out only when a person runs the command
 *   directly and the config on disk is what they mean to run. review is the review state the gate cycle keeps (the result's
 *   review): the calls made and the last answer.
 * @param {{ discoverProject?: Function, execute?: Function, ask?: Function, now?: () => number,
 *   git?: (cwd: string, args: string[]) => Promise<string> }} [deps] now is
 *   the clock the time budget is measured by; git runs the Git queries that read earlier versions of files
 */
export async function evaluate({ root, baseline, options, accepted = new Set(), configPin, review = null }, deps = {}) {
  const now = deps.now ?? Date.now;
  // One deadline for the whole pass: the checks share it, and each review gets what is left of it.
  const deadline = now() + options.maxMinutes * 60 * 1000;
  let current;
  try {
    current = await configFingerprint(root);
  } catch (error) {
    return configBlocked(error.message + '.', 'unreadable');
  }
  if (configPin === null)
    return configBlocked('Chalko has no install record for this project. Run chalko install-hooks.', current);
  if (configPin !== undefined && configPin !== current)
    return configBlocked(
      'chalko.config.json changed after it was pinned by chalko install-hooks or when chalko mcp started. Review the change, then run chalko install-hooks again or restart chalko mcp.',
      current,
    );
  const manifest = await (deps.discoverProject ?? discover)(root);
  const hashes = installHashes(manifest);
  const changed = await changedFiles(root, baseline, hashes);
  const changedSet = changed.paths ? new Set(changed.paths) : null;
  const findings = [];
  const coverage = [];
  if (baseline?.trimmed)
    coverage.push(
      'The snapshot of this project was too large to keep, so changes count from ' +
        (baseline.head
          ? 'the last commit: uncommitted work from before the prompt counts as this session’s.'
          : 'nothing.'),
    );

  const inventory = await validatorInventory(manifest);
  const snapshot = baseline?.files
    ? {
        files: baseline.files,
        behavior: baseline.behavior,
        validators: baseline.validators,
        tests: baseline.tests ?? null,
        dependencies: 1,
      }
    : null;
  // The inventory lists only files on disk, and Git lists a deleted file apart from the changed ones. A snapshot holds the
  // validators it saw, so it names a deleted one itself; with Git as the only record, the deleted validators are added here.
  const deletedValidators = validatorPaths(changed.deleted ?? [], manifest, [], inventory.checkTargets);
  const candidates = [...inventory.paths, ...deletedValidators, ...(snapshot?.validators ?? [])];
  // A check script named like a Node test, such as test-all.mjs, is a validator; one that holds tests is a test.
  const tests = await testFiles(root, candidates, { runByCheck: inventory.runByCheck });
  // Whether a test was a validator before matters only for one that changed: an unchanged file is no edited validator either way.
  // Reading every test's earlier version from Git would cost one Git process per test file on every stop. A snapshot that names
  // the check scripts answers for every test; one written without that list leaves Git to answer for the tests changed since it.
  // A test whose text is the same as then was a test then too, so it is no former validator.
  const runGit = deps.git ?? git;
  const scripts = snapshot && Array.isArray(baseline.scripts) ? baseline.scripts : null;
  const unchanged = path =>
    Object.hasOwn(snapshot.files, path) && Object.hasOwn(hashes, path) && snapshot.files[path] === hashes[path];
  const former = await formerValidators(
    root,
    [...tests].filter(path =>
      snapshot ? scripts || !unchanged(path) : changedSet?.has(path) || deletedValidators.includes(path),
    ),
    { snapshot: scripts, head: baseline?.head ?? null, runByCheck: inventory.runByCheck },
    runGit,
  );
  // The check scripts for the snapshot this cycle ends with, which the next cycle may start from: the files named like tests
  // that are no tests, and the tests that were check scripts before, which keep that role for the session. Without a list in
  // the snapshot, Git read only the changed tests, so whether an unchanged one was a check script at the commit is not known
  // here, and the snapshot leaves the list out for the next cycle to ask Git again.
  const endScripts =
    snapshot && !scripts
      ? undefined
      : inventory.paths.filter(path => TEST_FILE.test(path) && (!tests.has(path) || former.has(path)));
  for (const path of editedValidators(
    [...inventory.paths, ...deletedValidators],
    hashes,
    snapshot,
    changedSet && new Set([...changedSet, ...deletedValidators]),
    inventory.protectedInputs,
    path => tests.has(path) && !former.has(path),
  ))
    findings.push({
      key: findingKey('validator', path),
      kind: 'validator',
      severity: 'high',
      file: path,
      title:
        path +
        ' is a validator and ' +
        (Object.hasOwn(hashes, path) ? 'changed' : 'was deleted') +
        ' during this session',
    });
  const weakened = await weakenedTests(
    root,
    {
      baseline,
      hashes,
      changed: changed.paths,
      runByCheck: inventory.runByCheck,
      entries: inventory.entries,
    },
    runGit,
  );
  for (const item of weakened.weakened)
    findings.push({
      key: findingKey('test', item.file),
      kind: 'test',
      severity: 'high',
      file: item.file,
      title: weakenedTitle(item),
    });
  if (weakened.unread.length)
    coverage.push(
      'Chalko could not read the earlier version of ' +
        weakened.unread.slice(0, 3).join(', ') +
        (weakened.unread.length > 3 ? ', …' : '') +
        ', so it did not compare what those tests check.',
    );
  if (weakened.unlisted)
    coverage.push(
      'Chalko could not list the files changed or deleted since the session began, so it did not compare what the tests ' +
        'from before it check.',
    );
  else if (!changed.paths && !baseline?.trimmed)
    coverage.push(
      'Chalko had no Git commit and no prompt snapshot to compare with, so it did not look for edited validators or ' +
        'weakened tests.',
    );

  const security = await securityFindings(manifest, baseline, changedSet);
  findings.push(...security.found, ...security.earlier.map(finding => ({ ...finding, preexisting: true })));
  if (security.skipped.length)
    coverage.push(
      'The security check did not read ' +
        security.skipped.slice(0, 3).join(', ') +
        (security.skipped.length > 3 ? ', …' : '') +
        '.',
    );

  // Read before the checks run, like every other input, so the snapshot holds one revision.
  const testsRecord = await recordTestExpectations(root, manifest, { runByCheck: inventory.runByCheck });

  let checks = [];
  if (!manifest.checks.length) coverage.push('No project checks were found.');
  else if (!options.trustChecks)
    coverage.push(
      options.untrusted ?? 'Project checks were not run: install the hook with --trust-checks to authorize them.',
    );
  else {
    const result = await runChecks(manifest, { deadline, execute: deps.execute ?? runCommand, now });
    findings.push(...result.findings);
    coverage.push(...result.gaps);
    checks = result.ran;
    const moved = checks.length ? await changedByChecks(root, manifest, deps.discoverProject ?? discover) : null;
    if (moved) findings.push(moved);
  }

  if (options.requireTests) {
    const regression = await regressionCoverage(
      root,
      { base: baseline?.head ?? null, manifest, hashes, snapshot },
      runGit,
    );
    if (regression.status === 'unknown')
      coverage.push('The regression-test rule was not evaluated: ' + regression.reason + '.');
    if (regression.undecided?.length) {
      const named = paths => paths.slice(0, 3).join(', ') + (paths.length > 3 ? ', …' : '');
      const why = new Set((regression.uncompared ?? []).map(({ reason }) => reason));
      coverage.push(
        'Chalko could not tell whether the changes to ' +
          named((regression.uncompared ?? []).map(({ file }) => file)) +
          ' add a test for ' +
          named(regression.undecided) +
          ': ' +
          [
            ...(why.has('unread') ? ['the earlier version of a test file could not be read'] : []),
            ...(why.has('budget') ? ['comparing the test files took more than the matching budget'] : []),
          ].join(', and ') +
          '.',
      );
    }
    for (const path of regression.uncovered ?? [])
      findings.push({
        key: findingKey('regression', path),
        kind: 'regression',
        severity: 'medium',
        file: path,
        title: path + ' changed behavior without a new or updated test',
      });
    // A file whose test no required check runs needs the test selection changed, not another test. Where a required check's
    // selection cannot be read, one of them may run it after all: Chalko says it cannot tell, and why.
    const unread = regression.runs?.unknownTests ? (regression.runs.unread ?? []) : null;
    const some = (items, join) =>
      items.slice(0, 3).join(join) + (items.length > 3 ? ' and ' + (items.length - 3) + ' more' : '');
    for (const path of regression.notRun ?? [])
      findings.push({
        key: findingKey('regression', path),
        kind: 'regression',
        severity: 'medium',
        file: path,
        title:
          path +
          ' has a new or updated test, but ' +
          (unread ? 'Chalko could not tell whether a required check runs it' : 'no required check runs it'),
        detail:
          some(regression.notRunTests?.[path] ?? [], ', ') + (unread?.length ? ' (' + some(unread, '; ') + ')' : ''),
        run: unread ? 'unknown' : 'none',
      });
  }

  const fingerprint = sha256(JSON.stringify(Object.entries(hashes).sort()));
  const unaccepted = list => list.filter(finding => !(isAcceptable(finding) && accepted.has(finding.key)));
  const reviewed = await reviews(
    {
      root,
      manifest,
      changed,
      baseline,
      options,
      fingerprint,
      previous: review,
      waiting: unaccepted(findings),
      ranUi: checks.some(check => check.id === 'chalko:ui'),
      deadline,
      now,
    },
    deps,
  );
  findings.push(...reviewed.findings);
  coverage.push(...reviewed.coverage);

  const open = unaccepted(findings);
  return {
    revision: manifest.revision ?? null,
    fingerprint,
    review: reviewed.state,
    changed: changed.paths,
    changeSource: changed.source,
    checks,
    findings: open,
    acceptedCount: findings.length - open.length,
    coverage,
    snapshot: {
      head: manifest.gitHead ?? baseline?.head ?? null,
      files: hashes,
      behavior: manifest.behaviorHashes ?? {},
      validators: inventory.paths,
      ...(endScripts ? { scripts: endScripts } : {}),
      security: (security.all ?? []).map(finding => finding.key),
      tests: testsRecord,
      views: reviewed.views,
    },
  };
}
