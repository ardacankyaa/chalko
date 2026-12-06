const format = (value, locale) => (Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString(locale) : '—');

// Turns the evidence into display text once; the Overview summary and the Repository verification page both render it.
function summarize(data, { ui, locale, online, pending, connected }) {
  if (!data || pending) {
    const waiting = pending || online;
    return {
      kind: 'waiting',
      gate: waiting ? '' : ui(connected ? 'local.disconnected' : 'verification.notConnected'),
      tone: connected ? 'disconnected' : 'idle',
      detail: ui(waiting ? 'verification.connecting' : connected ? 'verification.offline' : 'verification.connect'),
      showSteps: false,
      showService: !waiting,
    };
  }
  const available = data.available === true;
  const gate = online ? (available ? data.gate.status : ui('verification.' + data.reason)) : ui('local.disconnected');
  const gateTones = { Verified: 'verified', 'Needs review': 'review', Blocked: 'blocked' };
  const summary = {
    kind: available ? 'evidence' : 'unavailable',
    available,
    gate: available && online ? ui('verification.' + gate) : gate,
    tone: !online
      ? 'disconnected'
      : available
        ? (gateTones[gate] ?? 'review')
        : data.reason === 'no_task'
          ? 'idle'
          : 'unavailable',
    showSteps: online && !available && data.reason === 'no_task',
    showService: !online,
  };
  const checked = new Date(data.checkedAt);
  summary.detail = !online
    ? ui('verification.offline')
    : available
      ? ui('verification.checked', {
          time: Number.isFinite(checked.getTime()) ? checked.toLocaleTimeString(locale) : '—',
        })
      : ui('verification.' + (data.reason === 'no_task' ? 'startHint' : 'errorHint'));
  if (!available) return summary;
  const required = data.checks.filter(c => c.required !== false),
    passed = required.filter(c => c.current && c.status === 'passed' && c.exitCode === 0).length;
  const usageIncomplete =
    !Number.isSafeInteger(data.usage.unknownCalls) ||
    data.usage.unknownCalls !== 0 ||
    !Number.isSafeInteger(data.usage.pendingCalls) ||
    data.usage.pendingCalls !== 0;
  const taskKey = 'verification.task.' + data.status,
    taskLabel = ui(taskKey);
  return {
    ...summary,
    scopes: format(data.reviewedScopes, locale) + ' / ' + format(data.totalScopes, locale),
    checks: format(passed, locale) + ' / ' + format(required.length, locale),
    resolved:
      format(data.metrics.verifiedResolvedFindings, locale) + ' / ' + format(data.metrics.recordedFindings, locale),
    tokens: usageIncomplete
      ? ui('verification.incompleteTokens', {
          tokens: format(data.usage.totalBudgetTokens, locale),
          calls: format(data.usage.unknownCalls, locale),
          pending: format(data.usage.pendingCalls, locale),
        })
      : format(data.usage.totalBudgetTokens, locale),
    state: ui('verification.state', {
      state: taskLabel === taskKey ? ui('verification.stateUnknown') : taskLabel,
      open: format(data.findings.open + data.findings.pending, locale),
      repairs: format(data.repairBatches, locale),
      calls: format(data.agentCalls, locale),
    }),
    reasons: data.gate.reasons,
  };
}

function renderSummary($, summary, connected) {
  const prefix = 'overview-verification';
  const gate = $(prefix + '-gate');
  gate.hidden = !summary.gate;
  $(prefix + '-link').hidden = !connected;
  gate.textContent = summary.gate;
  gate.className = 'status ' + summary.tone;
  $(prefix + '-detail').textContent = summary.detail;
  $(prefix + '-body').hidden = !summary.available;
  $(prefix + '-state').hidden = !summary.available;
  $('overview-next-steps').hidden = !summary.showSteps;
  $('overview-service-steps').hidden = !summary.showService;
  if (!summary.available) return;
  $(prefix + '-scopes').textContent = summary.scopes;
  $(prefix + '-checks').textContent = summary.checks;
  $(prefix + '-resolved').textContent = summary.resolved;
  $(prefix + '-tokens').textContent = summary.tokens;
  $(prefix + '-state').textContent = summary.state;
}

export function renderVerification(data, { ui, locale, online, pending, busy, connected }) {
  const $ = id => document.getElementById(id),
    section = $('verification-project');
  const summary = summarize(data, { ui, locale, online, pending, connected });
  renderSummary($, summary, connected);
  $('verification-service-steps').hidden = !summary.showService;
  const waiting = summary.kind === 'waiting';
  $('verification-wait').hidden = !waiting;
  $('verification-wait').textContent = waiting ? summary.detail : '';
  section.hidden = waiting;
  if (waiting) return;
  $('verification-body').hidden = !summary.available;
  $('verification-refresh').disabled = !online || busy;
  $('verification-refresh').textContent = ui(busy ? 'verification.refreshing' : 'verification.refresh');
  $('verification-gate').textContent = summary.gate;
  $('verification-gate').className = 'status ' + summary.tone;
  $('verification-detail').textContent = summary.detail;
  $('verification-next-steps').hidden = !summary.showSteps;
  if (!summary.available) return;
  $('verification-scopes').textContent = summary.scopes;
  $('verification-checks').textContent = summary.checks;
  $('verification-resolved').textContent = summary.resolved;
  $('verification-tokens').textContent = summary.tokens;
  $('verification-state').textContent = summary.state;
  const reasons = $('verification-reasons');
  reasons.replaceChildren();
  for (const reason of summary.reasons) {
    const li = document.createElement('li');
    li.textContent = reason;
    reasons.append(li);
  }
  $('verification-criteria').hidden = !summary.reasons.length;
}
