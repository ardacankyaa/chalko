import { chalkoCommand, quoteHintArg } from './command-hint.mjs';
import { MAX_FACTOR, MAX_CALL_TIMEOUT_MS, SIZED_ADAPTERS } from './call-timeout.mjs';
import { sanitizeReportText } from './scan-sanitize.mjs';
import { acceptable } from './accept.mjs';
import { failedCheckSummary } from './check-output.mjs';
import { assertTaskPolicy } from './harness-policy.mjs';
import { resolveExecutionOptions } from './execution-options.mjs';

// What a stopped task leaves to its user: what is verified, what is still open (each with path:line) and the exact command to run
// next. A run that stops on a timed-out repair-plan call with a real contract defect open must say more than
// "timeout". statusReport adds this as `handoff`; the CLI prints it. The text is short on purpose: findings keep their full records.

const MAX_OPEN = 20;
const seconds = ms => Math.ceil(ms / 1000);
/** The saved policy as CLI flags, for a fresh task that must run with the same agent, profile, strategies and budgets. The token cap
 * is left to the user (a placeholder): it is per task, and the stopped task's spend is stated beside the command. */
export function savedFlags(state) {
  const o = state.options ?? {},
    flags = [];
  if (o.adapter) flags.push('--agent', o.adapter);
  if (o.clientMode && o.clientMode !== o.adapter) flags.push('--client-mode', o.clientMode);
  for (const [tier, prefix] of [
    ['standard', '--'],
    ['deep', '--deep-'],
    ['fast', '--fast-'],
  ]) {
    const p = o.models?.[tier] ?? {};
    if (p.model) flags.push(prefix + 'model', quoteHintArg(p.model));
    if (p.effort) flags.push(prefix + 'effort', p.effort);
  }
  if (o.reviewAdapter) flags.push('--review-agent', o.reviewAdapter);
  if (o.reviewModels?.standard?.model) flags.push('--review-model', quoteHintArg(o.reviewModels.standard.model));
  if (o.reviewModels?.standard?.effort) flags.push('--review-effort', o.reviewModels.standard.effort);
  if (o.secondReviewAdapter) flags.push('--second-review-agent', o.secondReviewAdapter);
  if (o.secondReviewModels?.standard?.model)
    flags.push('--second-review-model', quoteHintArg(o.secondReviewModels.standard.model));
  if (o.secondReviewModels?.standard?.effort)
    flags.push('--second-review-effort', o.secondReviewModels.standard.effort);
  if (o.trustChecks) flags.push('--trust-checks');
  if (o.checksOnly) flags.push('--checks-only');
  if (o.improveUX) flags.push('--improve-ux');
  if (o.partialAudit) flags.push('--partial-audit');
  for (const [key, flag] of [
    ['repairStrategy', '--repair-strategy'],
    ['reviewStrategy', '--review-strategy'],
    ['reviewContext', '--review-context'],
  ])
    if (typeof o[key] === 'string') flags.push(flag, o[key]);
  for (const [key, flag] of [
    ['maxAgentCalls', '--max-calls'],
    ['maxMinutes', '--max-minutes'],
    ['maxIterations', '--max-iterations'],
    ['concurrency', '--workers'],
    ['smokeCalls', '--smoke-calls'],
  ])
    if (Number.isSafeInteger(o[key])) flags.push(flag, String(o[key]));
  if (Number.isSafeInteger(o.timeoutMs)) flags.push('--timeout-seconds', String(seconds(o.timeoutMs)));
  if (Number.isSafeInteger(o.callTimeoutMs)) flags.push('--call-timeout-seconds', String(seconds(o.callTimeoutMs)));
  if (o.maxTokens) flags.push('--max-tokens', '<tokens>');
  return flags;
}
/** Sized limits stop growing at this multiple of the base (call-timeout.mjs MAX_FACTOR) and at one hour. */
const sizedCeiling = baseMs => Math.min(MAX_FACTOR * baseMs, MAX_CALL_TIMEOUT_MS);
/** The largest --max-minutes a task accepts (execution-options.mjs). */
const MAX_MINUTES = 240;
/** Flags and reason text for a resume after a timeout. A plain resume keeps sizing, which gives the timed-out job at least twice the
 * expired limit, and keeps the in-run retry; a fixed --call-timeout-seconds would apply to every later call and disable that retry. */
function timeoutResume(state, stop) {
  const o = state.options,
    base = o.timeoutMs,
    expired = stop.timeoutMs ?? base,
    adapter = stop.adapter ?? o.adapter,
    sized = SIZED_ADAPTERS.includes(adapter) && stop.timeoutBasis !== 'base';
  let flags = '',
    reason,
    nextMs;
  if (Number.isSafeInteger(o.callTimeoutMs)) {
    if (expired >= MAX_CALL_TIMEOUT_MS) {
      nextMs = MAX_CALL_TIMEOUT_MS;
      reason = '. Your --call-timeout-seconds is already at the maximum 3600 s limit';
    } else {
      const larger = Math.min(3600, seconds(2 * expired));
      flags += ' --call-timeout-seconds ' + larger;
      nextMs = larger * 1000;
      reason = '. Your --call-timeout-seconds fixes the limit of every call; resume with a larger one';
    }
  } else if (!sized) {
    if (base >= MAX_CALL_TIMEOUT_MS) {
      nextMs = MAX_CALL_TIMEOUT_MS;
      reason =
        '. ' +
        adapter +
        ' already ran at the maximum 3600 s flat limit (--timeout-seconds); plain resume keeps the same limit';
    } else {
      const larger = Math.min(3600, Math.max(seconds(2 * expired), seconds(base) + 1));
      flags += ' --timeout-seconds ' + larger;
      nextMs = larger * 1000;
      reason =
        '. ' +
        adapter +
        ' keeps the flat --timeout-seconds limit (no automatic sizing); resume with a larger --timeout-seconds (' +
        larger +
        ' s, max 3600 s)';
    }
  } else if (expired >= sizedCeiling(base)) {
    if (base >= MAX_CALL_TIMEOUT_MS) {
      nextMs = MAX_CALL_TIMEOUT_MS;
      reason =
        '. It already had the maximum 3600 s call limit (--timeout-seconds); plain resume keeps the same ceiling';
    } else {
      const larger = Math.min(3600, seconds(2 * base));
      flags += ' --timeout-seconds ' + larger;
      nextMs = Math.min(2 * expired, sizedCeiling(larger * 1000));
      reason =
        '. It already had the largest sized limit (' +
        seconds(sizedCeiling(base)) +
        ' s); resume with a larger base --timeout-seconds (sized calls and checks scale from it, up to 3600 s)';
    }
  } else {
    nextMs = Math.min(2 * expired, sizedCeiling(base));
    reason =
      '. Resume: that call runs again with at least twice that limit up to the ' +
      seconds(sizedCeiling(base)) +
      ' s ceiling (' +
      seconds(nextMs) +
      ' s)';
  }
  // At the 240-minute maximum the budget cannot grow: with less time left than the next limit a resume would stop on wall time.
  const left = MAX_MINUTES * 60000 - (state.activeMs ?? 0);
  if (left < nextMs) return { spent: true, leftMs: Math.max(0, left), nextMs };
  // The resumed call and a final review need room in the active-minute budget. Only a flag that increases it is suggested.
  const needed = Math.ceil(((state.activeMs ?? 0) + 2 * nextMs) / 60000);
  if (needed > o.maxMinutes && o.maxMinutes < MAX_MINUTES) {
    const m = Math.min(MAX_MINUTES, needed);
    flags += ' --max-minutes ' + m;
    reason += '; this raises your active-time budget from ' + o.maxMinutes + ' to ' + m + ' minutes';
  }
  return { flags, reason };
}
const trust = state => (state.options?.trustChecks ? ' --trust-checks' : '');

/** The next step for a task that is not Verified: {reason, command, text}. text is the line the CLI prints after "Next: ". */
export function nextStep(state, report) {
  if (report.gate?.status === 'Verified') return null;
  const q = quoteHintArg(state.root),
    cmd = chalkoCommand(),
    step = (reason, command, tail = '') => ({ reason, command, text: reason + ': ' + command + tail });
  if (state.pendingMutation)
    return step('Inspect interrupted changes in the working tree, then run', cmd + ' resume ' + q + ' --reconcile');
  if (state.status === 'paused')
    return step(
      'Task is paused. Continue with',
      cmd + ' resume ' + q + (state.options.checksOnly ? ' --checks-only' : '') + trust(state),
    );
  if (state.status === 'waiting_limit') {
    const role = report.stop?.role ?? state.waitingQuotaRole ?? report.quotaRecovery?.role ?? null;
    const adapter =
      report.stop?.adapter ??
      state.waitingQuotaAdapter ??
      report.quotaRecovery?.adapter ??
      state.options?.adapter ??
      null;
    const who =
      role && adapter
        ? sanitizeReportText(role + ' (' + adapter + ')')
        : adapter || role
          ? sanitizeReportText(adapter || role)
          : null;
    const label = who ? 'Quota wait active for ' + who : 'Quota wait active';
    return {
      ...step(
        label + ' (retryAt: ' + (state.retryAt ?? 'recheck') + '). Resume after reset with',
        cmd + ' resume ' + q + ' --watch',
        ' (or ' + cmd + ' supervisor start ' + q + ')',
      ),
      alternative: {
        label: 'Or let the detached supervisor resume after the reset',
        command: cmd + ' supervisor start ' + q,
      },
    };
  }
  const stop = report.stop,
    maxTokens = state.options.maxTokens;
  const unknownCalls = (state.usage?.unknownCalls ?? 0) + (state.usage?.unboundedRecoveredCalls ?? 0),
    unknownUnderCap = !!maxTokens && unknownCalls > 0;
  // Unknown usage under a cap: no resume of this task can dispatch more calls. The cap is per task, so a fresh task starts from zero;
  // the spend so far is stated and the new cap is the user's choice.
  // The spend that counts against the cap includes the in-flight charge for recovered calls (harness usedTokens).
  const reported = state.usage?.totalBudgetTokens ?? 0,
    charged = state.usage?.recoveredAllowanceTokens ?? 0;
  const spend =
    reported +
    charged +
    ' tokens counted against the cap (' +
    reported +
    ' provider-reported' +
    (charged ? ' plus ' + charged + ' charged for unlogged in-flight requests' : '') +
    ')';
  const freshCommand =
    cmd + ' ' + (state.mode === 'audit' ? 'audit' : 'fix') + ' ' + q + ' --new ' + savedFlags(state).join(' ');
  const fresh = what =>
    step(
      what +
        '. This task cannot dispatch more calls under its --max-tokens ' +
        maxTokens +
        ' cap (the cap is per task). Spent so far: ' +
        spend +
        ' and ' +
        unknownCalls +
        ' call(s) with unknown usage. Check that usage with the provider, then start a fresh task with a cap you choose',
      freshCommand,
    );
  if (stop?.kind === 'timeout' && state.origin !== 'gate') {
    const what =
      'A ' +
      (stop.stage ?? 'provider') +
      ' call (' +
      (stop.jobs ?? []).join(', ') +
      ') did not finish within its ' +
      seconds(stop.timeoutMs ?? 0) +
      ' s limit';
    if (unknownUnderCap) return fresh(what + ' and its usage is unknown');
    const resume = timeoutResume(state, stop);
    if (resume.spent)
      return step(
        what +
          '. The active-time budget of this task is spent: ' +
          Math.floor(resume.leftMs / 60000) +
          ' of its maximum ' +
          MAX_MINUTES +
          " minutes remain, less than that call's next " +
          seconds(resume.nextMs) +
          ' s limit, so a resume would stop on wall time. Start a fresh task',
        freshCommand,
      );
    return step(what + resume.reason, cmd + ' resume ' + q + resume.flags + trust(state));
  }
  if (stop?.kind === 'usage_unknown_under_cap' && state.origin !== 'gate' && unknownUnderCap)
    return fresh('Provider usage of ' + unknownCalls + ' call(s) is unknown');
  if (!state.options.trustChecks && report.checks?.length)
    return step(
      'Checks were not authorized. Inspect commands with preflight, then run',
      cmd + ' resume ' + q + ' --trust-checks' + (state.options.checksOnly ? ' --checks-only' : ''),
    );
  if (state.options.checksOnly)
    return step(
      'Checks-only mode leaves source unreviewed. Add model review with',
      cmd + ' resume ' + q + ' --with-review --agent <claude|codex|antigravity|api|opencode> --trust-checks',
    );
  const contractScope = report.contract?.open.find(i => i.status === 'unverified' && i.jobId)?.jobId;
  if (contractScope)
    return step(
      'Resolve the missing contract evidence and recheck the scope',
      cmd + ' resume ' + q + ' --recheck-scope ' + quoteHintArg(contractScope) + trust(state),
    );
  return step('Inspect reported findings/reasons, then run', cmd + ' resume ' + q + trust(state));
}

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
/** "2 high, 1 medium" for the given findings; a missing or other severity counts as unknown. */
function severityCounts(findings) {
  const counts = new Map();
  for (const f of findings) {
    const s = SEVERITIES.includes(f.severity) ? f.severity : 'unknown';
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  return [...SEVERITIES, 'unknown']
    .filter(s => counts.has(s))
    .map(s => counts.get(s) + ' ' + s)
    .join(', ');
}
/** The same pure policy check `resume --mode fix` runs (chalko.mjs), on the saved options and manifest. The CLI checks a freshly
 * discovered manifest, so a configuration changed since the last run can still refuse. Any error (invalid saved options) means not offered. */
function fixPolicyAllowed(state) {
  try {
    assertTaskPolicy('fix', resolveExecutionOptions(state.options), state.manifest);
    return true;
  } catch {
    return false;
  }
}

/** The person's options at this stop, each with an exact command; the first is the next step. Plan 5.5: before, `chalko status` named one
 * command, and the other choices (promote an audit to fix, accept findings, inspect the evidence) were scattered or missing. */
function decisionOptions(state, report, next) {
  const q = quoteHintArg(state.root),
    cmd = chalkoCommand(),
    o = state.options ?? {},
    options = [];
  if (next) options.push({ label: next.reason, command: next.command });
  if (next?.alternative) options.push(next.alternative);
  if (!state.pendingMutation) {
    // Only after the plain resume (a paused audit's too) is a fix promotion offered: other next steps (trust, checks-only, quota, timeout,
    // contract) come first, and resume refuses --mode fix with --checks-only or --partial-audit.
    if (
      state.mode === 'audit' &&
      state.origin !== 'gate' &&
      !o.partialAudit &&
      state.auditScope !== 'partial' &&
      next?.command === cmd + ' resume ' + q + trust(state) &&
      fixPolicyAllowed(state)
    )
      options.push({
        label: "Let CHALKO repair the findings in bounded rounds, keeping this audit's evidence",
        command: cmd + ' resume ' + q + ' --mode fix' + trust(state),
      });
    // Accepted ids are the report's: for a gate task the acceptance pinned at the session's first stop, for a CLI task the record read at
    // the last run, so an acceptance written since then is still counted here until the next run.
    const accepted = new Set(report.accepted ?? []),
      acceptableOpen = (report.findings ?? []).filter(f => acceptable(f) && !accepted.has(f.id));
    // Only --list: `accept --all` would also record current visual findings and every severity, which is not a default to offer.
    if (acceptableOpen.length)
      options.push({
        label:
          'Review the ' +
          acceptableOpen.length +
          ' open source finding(s) you may accept (' +
          severityCounts(acceptableOpen) +
          '), then accept individual ones with --id ID from an interactive terminal (they stay listed and stop blocking Verified from the next run)',
        command: cmd + ' accept ' + q + ' --list',
      });
  }
  options.push({ label: 'Inspect the full evidence', command: cmd + ' status ' + q + ' --json' });
  return { options };
}

/** {verified, open, openCount, next, decision} for a task that is not Verified; null once Verified. verifiedFindingIds: the resolved findings
 * verified on the current revision; any other resolved finding is open as pending_verification. */
export function stopHandoff(state, report, { verifiedFindingIds = [] } = {}) {
  if (report.gate?.status === 'Verified') return null;
  const verified = [],
    required = (report.checks ?? []).filter(c => c.required);
  const passed = required.filter(c => c.current && c.evidence?.status === 'passed' && c.evidence.exitCode === 0).length;
  if (required.length)
    verified.push(passed + '/' + required.length + ' required check(s) passed on the current revision');
  verified.push(
    (report.reviewedScopes ?? 0) +
      '/' +
      (report.totalScopes ?? 0) +
      ' review scope(s) reviewed on the current revision',
  );
  const resolved = report.metrics?.verifiedResolvedFindings ?? 0;
  if (resolved) verified.push(resolved + ' finding(s) verified resolved');
  const accepted = new Set(report.accepted ?? []),
    verifiedIds = new Set(verifiedFindingIds),
    open = [];
  const flakyIds = new Set(required.filter(c => c.current && c.evidence?.status === 'flaky').map(c => 'check:' + c.id));
  for (const i of report.contract?.open ?? [])
    open.push({
      kind: 'contract',
      id: i.id,
      severity: null,
      title: i.text,
      location: i.path + ':' + i.line,
      status: i.status,
    });
  for (const f of report.findings ?? []) {
    if (accepted.has(f.id) || (f.status === 'resolved' && verifiedIds.has(f.id)) || flakyIds.has(f.id)) continue;
    const isCheck = String(f.id).startsWith('check:');
    const summary = isCheck
      ? (f.summary ?? (f.detail ? failedCheckSummary(String(f.id).slice(6), f.detail) : null))
      : null;
    open.push({
      kind: isCheck ? 'check' : 'finding',
      id: f.id,
      severity: f.severity ?? null,
      title: f.title ?? '',
      location: f.location ?? (f.path ?? '?') + ':' + (f.line ?? '?'),
      ...(summary ? { summary } : {}),
      status: f.status === 'resolved' ? 'pending_verification' : f.status,
    });
  }
  for (const c of required)
    if (
      !(c.current && c.evidence?.status === 'passed' && c.evidence.exitCode === 0) &&
      !open.some(o => o.id === 'check:' + c.id)
    ) {
      const flaky = c.current && c.evidence?.status === 'flaky';
      open.push({
        kind: 'check',
        id: 'check:' + c.id,
        severity: null,
        title: flaky
          ? 'Required check ' + c.id + ' was flaky (failed then passed on rerun; requires a stable pass)'
          : 'Required check ' + c.id + (c.current ? ' failed' : ' has no result for the current revision'),
        location: 'check ' + c.id,
        status: flaky ? 'flaky' : (c.evidence?.status ?? 'missing'),
      });
    }
  for (const s of report.scopeCoverage?.unreviewedScopes ?? [])
    open.push({
      kind: 'scope',
      id: s.id,
      severity: null,
      title: 'Review scope not reviewed (' + s.fileCount + ' file(s))',
      location: 'scope ' + s.id,
      status: 'unreviewed',
    });
  const next = nextStep(state, report);
  const OPEN_JSON_FIELDS = {
    finding: 'findings',
    check: 'checks',
    contract: 'contract.open',
    scope: 'scopeCoverage.unreviewedScopes',
  };
  const overflow = open.slice(MAX_OPEN);
  const openOverflowFields = [...new Set(overflow.map(o => OPEN_JSON_FIELDS[o.kind]).filter(Boolean))];
  return {
    verified,
    open: open.slice(0, MAX_OPEN),
    openCount: open.length,
    ...(openOverflowFields.length ? { openOverflowFields } : {}),
    next,
    decision: decisionOptions(state, report, next),
  };
}

/** CLI lines for the handoff, ending with one Decision block (the CLI prints a separate Next line only for a handoff without one). */
export function handoffLines(handoff) {
  if (!handoff) return [];
  const lines = ['Verified so far: ' + handoff.verified.join('; ')];
  if (handoff.openCount) {
    const overflowFields = handoff.openOverflowFields?.length
      ? handoff.openOverflowFields
      : ['findings', 'checks', 'contract.open', 'scopeCoverage.unreviewedScopes'];
    lines.push(
      'Open (' + handoff.openCount + '):',
      ...handoff.open.map(
        o =>
          '  ' +
          (o.severity ? '[' + o.severity + '] ' : '') +
          (o.kind === 'contract'
            ? sanitizeReportText(o.location + ' ' + o.title)
            : sanitizeReportText(o.location + ' ' + o.title + (o.summary ? ' — ' + o.summary : ''))),
      ),
      ...(handoff.openCount > handoff.open.length
        ? ['  ... ' + (handoff.openCount - handoff.open.length) + ' more in --json (' + overflowFields.join(', ') + ')']
        : []),
    );
  }
  if (handoff.decision?.options?.length)
    lines.push(
      'Decision (not Verified; choose one):',
      ...handoff.decision.options.map((o, i) => '  ' + (i + 1) + '. ' + o.label + ': ' + o.command),
    );
  return lines;
}
