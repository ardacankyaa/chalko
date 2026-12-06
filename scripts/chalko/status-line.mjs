// One line for a terminal status bar (`chalko status --statusline`, e.g. Claude Code's `statusLine` command).
// It formats the same report `chalko status` computes (statusReport): the current gate verdict, not a saved or optimistic one.
// Usage that is unknown is named as unknown, never folded into the token count.

const MAX_LENGTH = 200;
// C0/C1 controls (escape sequences, bell), bidirectional marks, embeddings, overrides and isolates: report text must not drive the
// user's terminal. Compared by code point so this source holds no such characters itself (chalko scan VYR-AGT-001).
const unsafe = cp =>
  cp <= 0x1f ||
  (cp >= 0x7f && cp <= 0x9f) ||
  cp === 0x200e ||
  cp === 0x200f ||
  (cp >= 0x202a && cp <= 0x202e) ||
  (cp >= 0x2066 && cp <= 0x2069);
const clean = value =>
  Array.from(String(value ?? ''))
    .filter(ch => !unsafe(ch.codePointAt(0)))
    .join('');
const count = n => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
const known = n => Number.isSafeInteger(n) && n >= 0;
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
// Task states that are not a gate verdict and that `chalko status` reports as a stop; the bar names them too.
const NAMED_STATES = new Set(['paused', 'blocked', 'waiting_limit', 'pending']);

/** Tokens as people read them on a bar: 900, 1.2k, 3.4M. */
export function compactTokens(n) {
  n = count(n);
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1000).toFixed(1) + 'k';
  return (n / 1e6).toFixed(1) + 'M';
}

/** Spend as the budget counts it (provider-reported plus recovered allowances) and the calls whose usage is not known. */
function usageText(report) {
  const usage = report?.usage ?? {};
  const unknown = count(usage.unknownCalls) + count(usage.unboundedRecoveredCalls) + count(report?.pendingUsageCalls);
  const total = known(usage.totalBudgetTokens)
    ? usage.totalBudgetTokens
    : known(usage.inputTokens) || known(usage.outputTokens)
      ? count(usage.inputTokens) + count(usage.outputTokens)
      : null;
  const tokens =
    total === null ? 'tokens unknown' : compactTokens(total + count(usage.recoveredAllowanceTokens)) + ' tokens';
  return tokens + (unknown ? ' + ' + plural(unknown, 'call') + ' unknown' : '');
}

/** The status-bar line for a statusReport() result. */
export function formatStatusLine(report) {
  const gate = clean(report?.gate?.status) || 'unknown';
  const head = report?.status === 'running' ? 'running (gate ' + gate + ')' : gate;
  const required = (report?.checks ?? []).filter(c => c?.required !== false);
  const passed = required.filter(c => c.current && c.evidence?.status === 'passed' && c.evidence.exitCode === 0).length;
  const parts = ['CHALKO ' + head + (report?.partialAudit ? ' [PARTIAL AUDIT]' : '')];
  if (NAMED_STATES.has(report?.status)) {
    if (report.status === 'waiting_limit') {
      const role = clean(report?.stop?.role ?? report?.quotaRecovery?.role).trim();
      const adapter = clean(report?.stop?.adapter ?? report?.quotaRecovery?.adapter).trim();
      const who = [role, adapter].filter(Boolean).join(' ');
      parts.push(who ? 'quota wait (' + who + ')' : 'quota wait');
    } else parts.push(report.status);
  }
  parts.push(
    'checks ' + passed + '/' + required.length,
    'reviews ' + count(report?.reviewedScopes) + '/' + count(report?.totalScopes),
    count(report?.handoff?.openCount ?? report?.handoff?.open?.length) + ' open',
  );
  if (report?.mode === 'fix' && report.loop)
    parts.push('fix round ' + count(report.loop.iterations) + '/' + count(report.loop.maxIterations));
  parts.push(count(report?.agentCalls) + '/' + count(report?.budgetPlan?.maxAgentCalls) + ' calls', usageText(report));
  if (report?.routing?.reviewer?.separate) parts.push('reviewer ' + clean(report.routing.reviewer.adapter));
  const until = Date.parse(report?.retryAt);
  if (report?.status === 'waiting_limit' && Number.isFinite(until))
    parts.push('until ' + new Date(until).toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
  const line = parts.join(' | ');
  return line.length > MAX_LENGTH ? line.slice(0, MAX_LENGTH - 1) + '…' : line;
}

/** The line when no report can be made. Only a missing state folder or checkpoint means "no task"; any other error (a source file
 * removed while the report was built, an unreadable checkpoint) is "unavailable", so a live task is never hidden. */
export function unavailableStatusLine(error) {
  const path = String(error?.path ?? '').replaceAll('\\', '/');
  if (
    error?.code === 'ENOENT' &&
    (/\/\.chalko$/.test(path) || /\/\.chalko\/task\.json$/.test(path) || error.syscall === 'realpath')
  )
    return 'CHALKO no task here';
  const reason = clean(error?.message).trim() || 'unknown error';
  return 'CHALKO status unavailable: ' + (reason.length > 80 ? reason.slice(0, 79) + '…' : reason);
}
