import {
  createRun,
  nextJob,
  claimJob,
  applyResult,
  suspendForQuota,
  pauseRun,
  resumeRun,
  recoverRun,
  validateState,
} from './src/engine.mjs';
import { demoResult, localizedFinding } from './src/demo.mjs';
import { EXPORTS, exportSkill } from './src/exports.mjs';
import { rememberDecision, activeDecisions } from './src/memory.mjs';
import { messages, t, normalizeLanguage } from './src/i18n.mjs';
import { buildIntegration, buildSetupGuide, CHALKO_CLI } from './src/integration.mjs';
import { CAPABILITY_KEYS, integrationContractForHarness } from './src/adapter-contract.mjs';
import { createLocalConnection } from './local-connection.mjs';
import { renderVerification } from './verification-view.mjs';
import { migrateLegacyStorage } from './legacy-storage.mjs';
const $ = id => document.getElementById(id);
const esc = v =>
  String(v ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const pageIds = [
  'overview',
  'coverage',
  'findings',
  'decisions',
  'skills',
  'setup',
  'help',
  'snapshots',
  'verification',
];
// Earlier hashes keep working: they are replaced in place by the current route.
const routeAliases = { github: 'snapshots', memory: 'decisions', research: 'help' };
const aliasFor = route => (Object.hasOwn(routeAliases, route) ? routeAliases[route] : null);
// Preserve existing browser data when moving to the CHALKO namespace.
try {
  migrateLegacyStorage(localStorage);
} catch {}
try {
  migrateLegacyStorage(sessionStorage);
} catch {}
const readSaved = key => localStorage.getItem(key);
let language = 'en';
try {
  language = normalizeLanguage(new URLSearchParams(location.search).get('lang') || readSaved('chalko.language'));
} catch {}
const ui = (key, params) => t(key, language, params);
const reviewGoal = goal => {
  const key = ['local.selfGoal', 'local.legacySelfGoal'].find(key => messages.en[key] === goal);
  return key ? ui(key) : goal;
};
const label = key => (key ? (messages.en['label.' + key] ? ui('label.' + key) : String(key)) : '');
const locale = () => (language === 'tr' ? 'tr-TR' : 'en-GB');
let local = null,
  localInfo = null,
  localSelected = false,
  localOnline = false,
  localPending = false,
  localInitialized = false,
  localSending = false,
  verificationInfo = null,
  verificationBusy = false;
let state,
  auto = false,
  remote = false,
  snapshotSource = null,
  snapshotRetained = false,
  selectedFormat = 'standard',
  toastTimer,
  setupBundle = null,
  setupFile = 'review';
try {
  const raw = readSaved('chalko.state.v2');
  state = raw ? recoverRun(JSON.parse(raw)) : createRun();
  auto = readSaved('chalko.auto.v2') === 'true' && state.mode === 'demo';
} catch {
  state = createRun();
}
restoreSnapshot();
function save() {
  if (remote) return;
  try {
    localStorage.setItem('chalko.state.v2', JSON.stringify(state));
    localStorage.setItem('chalko.auto.v2', String(auto));
  } catch {
    toast(ui('toast.storage'));
  }
}
function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4500);
}
function badge(status) {
  const warning = [
    'uncertain',
    'needs_decision',
    'candidate',
    'waiting_limit',
    'partial',
    'awaiting_decision',
    'failed',
  ].includes(status);
  const complete = ['done', 'confirmed', 'resolved'].includes(status);
  const tone = status === 'blocked' ? 'blocked' : warning ? 'warning' : complete ? 'verified' : 'neutral';
  return '<span class="status ' + tone + '">' + esc(label(status)) + '</span>';
}
function download(name, value, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([value], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function showPage(route, { focus = false } = {}) {
  const alias = aliasFor(route);
  if (alias) route = alias;
  const page = pageIds.includes(route) ? route : 'overview';
  // Replace an old or unknown hash in place so the address always names a real page.
  if (alias || (route !== '' && page !== route)) history.replaceState(null, '', '#' + page);
  const section = $('page-' + page);
  document.querySelectorAll('.page').forEach(el => (el.hidden = el !== section));
  document.querySelectorAll('[data-page]').forEach(el => {
    const active = el.dataset.page === page;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  $('breadcrumb').textContent = ui('page.' + page);
  if (focus) {
    const heading = section.querySelector('h1');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}
function applyLanguage() {
  document.documentElement.lang = language;
  document.title = 'CHALKO — ' + (language === 'tr' ? 'Kontrol paneli' : 'Control panel');
  $('language').value = language;
  document.querySelectorAll('[data-i18n]').forEach(el => (el.textContent = ui(el.dataset.i18n)));
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => (el.placeholder = ui(el.dataset.i18nPlaceholder)));
  document.querySelectorAll('[data-i18n-group]').forEach(el => (el.label = ui(el.dataset.i18nGroup)));
  document.querySelectorAll('[data-i18n-label]').forEach(el => el.setAttribute('aria-label', ui(el.dataset.i18nLabel)));
  const source = $('decision-form').elements.source;
  if (['User decision', 'Kullanıcı kararı'].includes(source.value)) source.value = ui('decisions.sourceDefault');
  if (location.hash !== '#main') showPage(location.hash.slice(1));
  renderSkill();
  renderSetupFiles();
  renderSetupSupport();
  render();
}
$('language').addEventListener('change', e => {
  language = normalizeLanguage(e.target.value);
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) {
    url.searchParams.set('lang', language);
    history.replaceState(null, '', url);
  }
  try {
    localStorage.setItem('chalko.language', language);
  } catch {}
  applyLanguage();
});
const moreNav = $('more-nav');
moreNav.addEventListener('click', () =>
  moreNav.setAttribute('aria-expanded', String(moreNav.getAttribute('aria-expanded') === 'false')),
);
moreNav.closest('.sidebar').addEventListener('keydown', event => {
  if (event.key === 'Escape' && moreNav.getAttribute('aria-expanded') === 'true') {
    moreNav.setAttribute('aria-expanded', 'false');
    moreNav.focus();
  }
});
window.addEventListener('hashchange', () => {
  if (location.hash === '#main') return;
  showPage(location.hash.slice(1), { focus: true });
  moreNav.setAttribute('aria-expanded', 'false');
});
function demoText(value) {
  if (state.mode !== 'demo') return value;
  const key = Object.keys(messages.en).find(
    k =>
      (k.startsWith('area.') || (k.startsWith('fault.') && k.endsWith('.title')) || k === 'engine.reconcileLabel') &&
      (messages.en[k] === value || messages.tr[k] === value),
  );
  return key ? ui(key) : value;
}
function eventText(e) {
  if (!e.messageKey) return e.message;
  const params = { ...(e.params || {}) };
  for (const key of ['label', 'title']) if (params[key]) params[key] = demoText(params[key]);
  for (const key of ['kind', 'effort']) if (params[key]) params[key] = label(params[key]);
  return ui(e.messageKey, params);
}
function restoreSnapshot() {
  try {
    const raw = sessionStorage.getItem('chalko.snapshot.v1');
    if (!raw) return;
    if (raw.length > 5000000) throw Error('Oversized snapshot');
    const saved = JSON.parse(raw);
    if (
      saved.version !== 1 ||
      !['file', 'github'].includes(saved.source?.kind) ||
      typeof saved.source.label !== 'string' ||
      saved.source.label.length > 160
    )
      throw Error('Invalid snapshot source');
    const restored = validateState(saved.state);
    state = restored;
    auto = false;
    remote = true;
    snapshotSource = saved.source;
    snapshotRetained = true;
  } catch {
    try {
      sessionStorage.removeItem('chalko.snapshot.v1');
    } catch {}
  }
}
function displaySnapshot(imported, source) {
  const reviewed = validateState(imported);
  localSelected = false;
  state = reviewed;
  auto = false;
  remote = true;
  snapshotSource = { kind: source.kind, label: source.label.slice(0, 160) };
  snapshotRetained = false;
  try {
    const raw = JSON.stringify({ version: 1, state, source: snapshotSource });
    if (raw.length > 5000000) throw Error('Oversized snapshot');
    sessionStorage.setItem('chalko.snapshot.v1', raw);
    snapshotRetained = true;
  } catch {
    try {
      sessionStorage.removeItem('chalko.snapshot.v1');
    } catch {}
  }
  render();
}
function returnToDemo() {
  localSelected = false;
  try {
    sessionStorage.setItem('chalko.preferredView', 'demo');
  } catch {}
  try {
    sessionStorage.removeItem('chalko.snapshot.v1');
  } catch {}
  let restored;
  try {
    const raw = readSaved('chalko.state.v2');
    if (raw) {
      const saved = validateState(JSON.parse(raw));
      if (saved.mode === 'demo') restored = recoverRun(saved);
    }
  } catch {}
  state = restored || createRun();
  auto = false;
  remote = false;
  snapshotSource = null;
  snapshotRetained = false;
  save();
  render();
  toast(ui('snapshot.returned'));
}
function renderSource() {
  document.querySelector('.demo-badge').textContent = ui(
    localSelected ? (localOnline ? 'local.badge' : 'local.offlineBadge') : remote ? 'snapshot.badge' : 'demo.badge',
  );
  document.querySelector('[data-page="verification"]').hidden = !localInfo;
  $('connected-project').hidden = !localSelected;
  $('connected-project').textContent = localSelected ? (localInfo?.project.root ?? '') : '';
  $('overview-title').textContent = ui(localSelected ? 'local.queueTitle' : remote ? 'snapshot.title' : 'demo.title');
  $('overview-intro').textContent = ui(localSelected ? 'local.queueIntro' : remote ? 'snapshot.static' : 'demo.intro');
  $('review-context').hidden = !remote || localSelected;
  $('snapshot-retention').textContent = ui(snapshotRetained ? 'snapshot.kept' : 'snapshot.temporary');
  $('review-target').textContent = state.project?.root || ui('snapshot.unknown');
  $('review-goal').textContent = reviewGoal(state.goal) || ui('snapshot.unknown');
  $('review-source').textContent = snapshotSource
    ? ui(snapshotSource.kind === 'github' ? 'snapshot.github' : 'snapshot.file', { name: snapshotSource.label })
    : '';
  $('reset').textContent = ui(remote ? 'snapshot.return' : 'demo.reset');
  for (const input of $('decision-form').elements) input.disabled = remote;
  $('snapshot-decisions-note').hidden = !remote;
}
function renderLocalControls() {
  $('local-project').hidden = !localSelected;
  $('local-view').hidden = !localInfo || localSelected;
  $('local-view').disabled = !localOnline;
  if (!localInfo || !localSelected) return;
  $('local-goal').textContent = reviewGoal(localInfo.state.goal);
  const review = localInfo.state,
    worker = localInfo.worker;
  let status = worker.status === 'ready' && review.status !== 'active' ? review.status : worker.status;
  if (status === 'failed') status = 'failedState';
  $('local-status').textContent = ui(localOnline ? 'local.' + status : 'local.disconnected');
  $('local-status').className =
    'status ' +
    (!localOnline
      ? 'disconnected'
      : ({
          error: 'warning',
          partial: 'warning',
          needs_harness: 'warning',
          awaiting_decision: 'warning',
          failedState: 'warning',
          complete: 'verified',
          paused: 'paused',
          running: 'checking',
        }[status] ?? 'neutral'));
  const ended = ['complete', 'partial', 'awaiting_decision', 'failed'].includes(review.status);
  const owned = review.jobs.some(j => j.status === 'running') && !worker.active;
  const canResume = review.status === 'paused' || (review.status === 'waiting_limit' && !worker.armed);
  const canPause = !ended && !canResume && (worker.active || worker.armed || owned);
  const disabled = !localOnline || localSending;
  $('local-start').textContent = ui(ended ? 'local.new' : 'local.start');
  $('local-start').hidden = canResume || canPause;
  $('local-pause').hidden = !canPause;
  $('local-resume').hidden = !canResume;
  $('local-start').disabled = disabled || worker.active || worker.armed || owned;
  $('local-pause').disabled = disabled;
  $('local-resume').disabled = disabled || worker.active;
  $('local-detail').textContent = !localOnline
    ? ui('local.offline')
    : owned
      ? ui('local.owner')
      : worker.errorPath
        ? ui('local.archiveError', { path: worker.errorPath })
        : worker.error
          ? ui('local.error')
          : ui('local.progress', {
              done: review.jobs.filter(j => j.status === 'done').length,
              total: review.jobs.length,
              clean: review.cleanPasses,
            });
}
function viewLocal() {
  if (!localInfo || !localOnline) return;
  state = validateState(localInfo.state);
  localSelected = true;
  remote = true;
  auto = false;
  snapshotSource = { kind: 'local', label: 'Local controller' };
  try {
    sessionStorage.removeItem('chalko.snapshot.v1');
    sessionStorage.setItem('chalko.preferredView', 'live');
  } catch {}
  render();
}
function receiveLocal(info) {
  validateState(info.state);
  if (info.connected !== true || !info.worker || typeof info.project?.root !== 'string')
    throw Error('Invalid local connection state');
  const changed =
    !localInfo ||
    !localOnline ||
    localInfo.controllerId !== info.controllerId ||
    localInfo.revision !== info.revision ||
    JSON.stringify(localInfo.worker) !== JSON.stringify(info.worker);
  if (!localOnline || (localInfo && localInfo.controllerId !== info.controllerId)) verificationInfo = null;
  localInfo = info;
  localOnline = true;
  localPending = false;
  if (!localInitialized) {
    let preference;
    try {
      preference = sessionStorage.getItem('chalko.preferredView');
    } catch {}
    localInitialized = true;
    if (new URLSearchParams(location.search).get('mode') === 'live' || (!remote && preference !== 'demo'))
      localSelected = true;
  }
  if (localSelected) {
    state = info.state;
    remote = true;
    auto = false;
    snapshotSource = { kind: 'local', label: 'Local controller' };
  }
  if (changed) render();
}

function renderMetric(id, value, detail) {
  const small = document.createElement('small');
  small.textContent = detail;
  $(id).replaceChildren(String(Number(value)) + ' ', small);
}

function renderMetrics() {
  renderMetric('metric-jobs', state.jobs.filter(job => job.status === 'done').length, '/ ' + state.jobs.length);
  renderMetric(
    'metric-resolved',
    state.findings.filter(finding => finding.status === 'resolved').length,
    ui('run.findings'),
  );
  renderMetric('metric-clean', state.cleanPasses, '/ ' + state.policy.cleanPasses);
  renderMetric('metric-calls', state.calls, '/ ' + state.policy.maxCalls);
  $('nav-count').textContent = state.findings.length;
  $('nav-count').hidden = !state.findings.length;
}

function renderWorkflow() {
  const stateLabel = state.status === 'active' && auto ? 'running' : state.status;
  $('status').textContent = label(stateLabel);
  $('status').hidden = localSelected;
  $('status').className =
    'status ' +
    ({
      waiting_limit: 'warning',
      partial: 'warning',
      awaiting_decision: 'warning',
      failed: 'warning',
      complete: 'verified',
      paused: 'paused',
      running: 'checking',
    }[stateLabel] ?? 'neutral');
  const titles = { complete: 'run.complete', waiting_limit: 'run.waiting', paused: 'run.paused' };
  $('run-title').textContent = titles[state.status] ? ui(titles[state.status]) : ui('overview.progress');
  $('pipeline').innerHTML = ['scan', 'confirm', 'repair', 'verify']
    .map(kind => {
      const jobs = state.jobs.filter(job => job.kind === kind && job.pass === state.pass);
      const completed = jobs.filter(job => job.status === 'done').length;
      const active = state.phase === kind && completed !== jobs.length;
      const phaseClass = jobs.length && completed === jobs.length ? 'done' : active ? 'active' : '';
      const detail = jobs.length
        ? completed + '/' + jobs.length + ' ' + ui('run.jobs', { count: '' }).trim()
        : ui('run.later');
      return (
        '<li class="phase ' +
        phaseClass +
        '"' +
        (active ? ' aria-current="step"' : '') +
        '>' +
        esc(label(kind)) +
        '<p>' +
        esc(detail) +
        '</p></li>'
      );
    })
    .join('');
  const current = state.jobs.filter(job => job.kind === state.phase && job.pass === state.pass);
  const progress = current.length
    ? Math.round((current.filter(job => job.status === 'done').length / current.length) * 100)
    : 0;
  $('progress-label').textContent =
    ui('run.pass', { pass: state.pass }) +
    ' · ' +
    label(state.phase) +
    ' · ' +
    ui('run.jobs', { count: current.length });
  $('progress-value').textContent = progress + '%';
  $('progress-fill').style.transform = 'scaleX(' + progress / 100 + ')';
  let reason = state.reasonKey ? ui(state.reasonKey, state.reasonParams || {}) : state.reason || '';
  if (state.status === 'waiting_limit')
    reason = ui('run.retry', { seconds: Math.max(0, Math.ceil((Date.parse(state.retryAt) - Date.now()) / 1000)) });
  $('run-reason').textContent = reason;
  $('run-reason').hidden = !reason;

  const demo = state.mode === 'demo' && !remote,
    ended = ['complete', 'partial', 'awaiting_decision'].includes(state.status);
  $('run').hidden = !demo || ended;
  $('run').disabled = !demo || auto;
  $('run').textContent = ui(auto ? 'action.running' : 'action.run');
  document.querySelector('.run-toolbar').hidden = !demo || ended;
  $('step').disabled = !demo || auto || ['paused', 'waiting_limit'].includes(state.status);
  $('pause').textContent = ui(state.status === 'paused' ? 'action.resume' : 'action.pause');
  $('quota').disabled = !demo || ['paused', 'waiting_limit'].includes(state.status);
  $('activity').innerHTML = state.events
    .slice(-7)
    .reverse()
    .map(event => {
      const time = new Date(event.at).toLocaleTimeString(locale(), {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      return '<li>' + esc(eventText(event)) + '<time>' + esc(time) + '</time></li>';
    })
    .join('');
}

function renderCoverage() {
  const filter = $('job-filter').value;
  const jobs = state.jobs.filter(job => filter === 'all' || job.kind === filter);
  $('job-rows').innerHTML = jobs
    .map(job => {
      const task = esc([label(job.kind), label(job.category)].filter(Boolean).join(' · '));
      const run = esc(ui('run.pass', { pass: job.pass }));
      const model = esc([job.selection?.model, label(job.selection?.effort)].filter(Boolean).join(' · '));
      const reason = typeof job.reason === 'string' && job.reason.trim() ? esc(job.reason.trim()) : '';
      return (
        '<tr>' +
        '<th scope="row">' +
        esc(demoText(job.label)) +
        '<small>' +
        task +
        '</small>' +
        '<small class="queue-mobile-detail">' +
        run +
        (model ? ' · ' + model : '') +
        '</small></th>' +
        '<td>' +
        badge(job.status) +
        (reason ? '<small class="queue-reason">' + reason + '</small>' : '') +
        '</td>' +
        '<td class="queue-detail">' +
        run +
        '<small>' +
        model +
        '</small></td>' +
        '</tr>'
      );
    })
    .join('');
  if (!jobs.length) $('job-rows').innerHTML = '<tr><td colspan="3">' + esc(ui('coverage.empty')) + '</td></tr>';
}

function renderFindings() {
  $('findings-list').innerHTML = state.findings.length
    ? state.findings
        .map(original => {
          const finding = state.mode === 'demo' ? localizedFinding(original, language) : original;
          const severity = ui('finding.severity', { level: label(finding.severity) });
          return (
            '<article class="panel finding">' +
            '<div class="finding-heading"><div><h3>' +
            esc(finding.title) +
            '</h3><small class="severity">' +
            esc(severity) +
            '</small></div>' +
            badge(finding.status) +
            '</div>' +
            '<div class="finding-grid"><dl>' +
            '<dt>' +
            ui('finding.expected') +
            '</dt><dd>' +
            esc(finding.expected) +
            '</dd>' +
            '<dt>' +
            ui('finding.actual') +
            '</dt><dd>' +
            esc(finding.actual) +
            '</dd></dl><dl>' +
            '<dt>' +
            ui('finding.reproduce') +
            '</dt><dd><ol>' +
            finding.reproduction.map(step => '<li>' + esc(step) + '</li>').join('') +
            '</ol></dd>' +
            '<dt>' +
            ui('finding.evidence') +
            '</dt><dd class="mono">' +
            finding.evidence.map(esc).join('<br>') +
            '</dd></dl></div>' +
            '<p class="mono">' +
            esc(finding.areaId) +
            ' · ' +
            esc(label(finding.category)) +
            ' · ' +
            esc(finding.key) +
            '</p></article>'
          );
        })
        .join('')
    : '<div class="empty"><strong>' +
      esc(ui(localSelected ? 'local.noFindings' : remote ? 'snapshot.emptyTitle' : 'finding.emptyTitle')) +
      '</strong><p>' +
      esc(ui(localSelected ? 'local.noFindingsText' : remote ? 'snapshot.emptyText' : 'finding.emptyText')) +
      '</p></div>';
}

function renderDecisions() {
  const decisions = activeDecisions(state);
  $('decisions-list').innerHTML = decisions.length
    ? decisions
        .map(decision => {
          const dated = new Date(decision.recordedAt).toLocaleString(locale());
          return (
            '<article class="panel padded decision"><h3>' +
            esc(decision.topic) +
            '</h3><p>' +
            esc(decision.rule) +
            '</p><small>' +
            esc(decision.source) +
            ' · ' +
            esc(dated) +
            '</small></article>'
          );
        })
        .join('')
    : '<div class="empty"><strong>' +
      esc(ui('decisions.emptyTitle')) +
      '</strong><p>' +
      esc(ui('decisions.emptyText')) +
      '</p></div>';
}

function render() {
  renderSource();
  renderLocalControls();
  renderVerification(verificationInfo, {
    ui,
    locale: locale(),
    online: localOnline,
    pending: localPending,
    busy: verificationBusy,
    connected: Boolean(localInfo),
  });
  renderMetrics();
  renderWorkflow();
  renderCoverage();
  renderFindings();
  renderDecisions();
}

function step() {
  if (remote || state.mode !== 'demo') return;
  const job = nextJob(state);
  if (job) {
    claimJob(state, job.id);
    save();
    applyResult(state, job.id, demoResult(state, job));
  }
  nextJob(state);
  if (['complete', 'partial', 'awaiting_decision'].includes(state.status)) auto = false;
  save();
  render();
}
$('run').addEventListener('click', () => {
  if (state.status === 'paused') resumeRun(state);
  auto = true;
  save();
  step();
});
$('step').addEventListener('click', step);
$('pause').addEventListener('click', () => {
  if (state.status === 'paused') {
    resumeRun(state);
    auto = true;
  } else {
    pauseRun(state);
    auto = false;
  }
  save();
  render();
});
function resetDemo() {
  state = createRun();
  auto = false;
  save();
  render();
  toast(ui('toast.new'));
}
const resetDialog = $('reset-dialog');
$('reset').addEventListener('click', () => {
  if (remote) {
    returnToDemo();
    return;
  }
  if (!state.decisions?.length) {
    resetDemo();
    return;
  }
  resetDialog.returnValue = '';
  resetDialog.showModal();
});
resetDialog.addEventListener('close', () => {
  if (resetDialog.returnValue === 'reset') resetDemo();
});
$('quota').addEventListener('click', () => {
  const job = nextJob(state);
  if (!job) return;
  claimJob(state, job.id);
  suspendForQuota(state, job.id, { retryAt: new Date(Date.now() + 15000).toISOString() });
  auto = true;
  save();
  render();
  toast(ui('toast.quota'));
});
$('job-filter').addEventListener('change', render);
$('decision-form').addEventListener('submit', e => {
  e.preventDefault();
  if (remote) {
    toast(ui('toast.localFirst'));
    return;
  }
  const data = new FormData(e.currentTarget);
  try {
    rememberDecision(state, { topic: data.get('topic'), rule: data.get('rule'), source: data.get('source') });
    save();
    render();
    e.currentTarget.reset();
    e.currentTarget.elements.source.value = ui('decisions.sourceDefault');
    toast(ui('toast.decision'));
  } catch (error) {
    toast(error.code ? ui('error.' + error.code) : error.message);
  }
});
function supportLabel(evidence) {
  return ui(
    'support.badge.' +
      (evidence === 'native-verified'
        ? 'native_verified'
        : evidence === 'protocol-synthetic'
          ? 'protocol_synthetic'
          : 'unsupported_or_unknown'),
  );
}
function renderSkill() {
  const f = exportSkill(selectedFormat, language);
  for (const button of $('export-options').children) {
    button.textContent = exportSkill(button.dataset.format, language).label;
    button.setAttribute('aria-pressed', String(button.dataset.format === selectedFormat));
  }
  $('export-name').textContent = f.path.split('/').at(-1);
  $('export-path').textContent = f.path;
  $('export-note').textContent = f.note + ' ' + f.status;
  $('skill-code').textContent = f.content;
}
for (const { id } of EXPORTS) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button export-option';
  button.dataset.format = id;
  button.addEventListener('click', () => {
    selectedFormat = id;
    renderSkill();
  });
  $('export-options').append(button);
}
$('copy-skill').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(exportSkill(selectedFormat, language).content);
    toast(ui('toast.copied'));
  } catch {
    toast(ui('toast.clipboard'));
  }
});
$('download-skill').addEventListener('click', () => {
  const f = exportSkill(selectedFormat, language);
  download(f.path.split('/').at(-1), f.content);
});
function renderSetupSupport() {
  const harness = $('setup-harness')?.value || 'claude';
  const contract = integrationContractForHarness(harness);
  $('setup-support-badges').innerHTML = contract.statusBadges
    .map(
      key =>
        '<span class="support-badge support-badge-' + esc(key) + '">' + esc(ui('support.badge.' + key)) + '</span>',
    )
    .join('');
  const cliMode =
    contract.adapter === 'codex' ? ' --agent codex --client-mode ' + contract.clientMode : ' --agent ' + harness;
  $('setup-cli-hint').textContent = CHALKO_CLI + ' preflight <project>' + cliMode;
  $('setup-support-list').innerHTML = CAPABILITY_KEYS.map(key => {
    const c = contract.capabilities[key];
    const cls =
      c.evidence === 'native-verified'
        ? 'native_verified'
        : c.evidence === 'protocol-synthetic'
          ? 'protocol_synthetic'
          : 'unsupported_or_unknown';
    return (
      '<div class="support-cap"><dt>' +
      esc(ui('capability.' + key)) +
      ' <span class="support-badge support-badge-' +
      cls +
      '">' +
      esc(supportLabel(c.evidence)) +
      '</span></dt><dd><span class="mono">' +
      esc(c.mode) +
      '</span> · ' +
      esc(c.note) +
      '</dd></div>'
    );
  }).join('');
}
function renderSetupFiles() {
  const files = setupBundle?.files || [],
    file = files.find(f => f.id === setupFile) || files[0];
  for (const button of $('setup-file-tabs').children)
    button.setAttribute('aria-pressed', String(button.dataset.setupFile === file?.id));
  $('setup-output').hidden = !file;
  $('setup-path').textContent = file?.path || '';
  $('setup-code').textContent = file?.content || '';
  $('setup-status').textContent = setupBundle ? ui('setup.ready', { count: files.length }) : ui('setup.empty');
  $('copy-setup').disabled = !file;
  $('download-setup').disabled = !file;
  $('download-setup-guide').disabled = !setupBundle;
}
$('setup-harness').addEventListener('change', renderSetupSupport);
$('setup-form').addEventListener('submit', event => {
  event.preventDefault();
  const errorText = $('setup-error');
  try {
    setupBundle = buildIntegration(Object.fromEntries(new FormData(event.currentTarget)));
    setupFile = 'review';
    const buttons = setupBundle.files.map(file => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button small';
      button.dataset.setupFile = file.id;
      button.textContent = file.path;
      button.addEventListener('click', () => {
        setupFile = file.id;
        renderSetupFiles();
      });
      return button;
    });
    $('setup-file-tabs').replaceChildren(...buttons);
    errorText.hidden = true;
    renderSetupFiles();
  } catch (error) {
    errorText.textContent = error.code ? ui('error.' + error.code) : error.message;
    errorText.hidden = false;
  }
});
$('setup-form').addEventListener('input', () => {
  setupBundle = null;
  $('setup-file-tabs').replaceChildren();
  $('setup-error').hidden = true;
  renderSetupFiles();
});
$('copy-setup').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(setupBundle.files.find(f => f.id === setupFile).content);
    toast(ui('toast.copied'));
  } catch {
    toast(ui('toast.clipboard'));
  }
});
$('download-setup').addEventListener('click', () => {
  const file = setupBundle.files.find(f => f.id === setupFile);
  download(file.path.split('/').at(-1), file.content);
});
$('download-setup-guide').addEventListener('click', () => {
  if (setupBundle) download('chalko-setup.md', buildSetupGuide(setupBundle), 'text/markdown');
});
try {
  $('repo').value = readSaved('chalko.repo') || '';
} catch {}
function validRepo() {
  const repo = $('repo').value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo)) throw Error(ui('error.repo'));
  return repo;
}
function repoValue() {
  const repo = validRepo();
  try {
    localStorage.setItem('chalko.repo', repo);
  } catch {}
  return repo;
}
const controlLink = $('github-control');
const controlUrl = repo => 'https://github.com/' + repo + '/actions/workflows/control.yml';
function syncControlLink() {
  try {
    controlLink.href = controlUrl(validRepo());
    controlLink.setAttribute('aria-disabled', 'false');
    controlLink.setAttribute('role', 'link');
  } catch {
    controlLink.removeAttribute('href');
    controlLink.setAttribute('aria-disabled', 'true');
  }
}
controlLink.addEventListener('click', event => {
  try {
    controlLink.href = controlUrl(repoValue());
  } catch (error) {
    event.preventDefault();
    toast(error.message);
  }
});
controlLink.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !controlLink.hasAttribute('href')) controlLink.click();
});
$('repo').addEventListener('input', syncControlLink);
// A valid repository is remembered when the field is left, so opening the link in a new tab also keeps it.
$('repo').addEventListener('change', () => {
  try {
    repoValue();
  } catch {}
});
syncControlLink();
$('fetch-github').addEventListener('click', async () => {
  try {
    const repo = repoValue();
    $('github-status').textContent = ui('github.fetching');
    const response = await fetch(
      'https://raw.githubusercontent.com/' + repo + '/harness-state/state.json?ts=' + Date.now(),
      { credentials: 'omit', cache: 'no-store' },
    );
    if (!response.ok) throw Error(ui('error.fetch'));
    const raw = await response.text();
    if (raw.length > 5000000) throw Error(ui('error.large'));
    displaySnapshot(JSON.parse(raw), { kind: 'github', label: repo });
    $('github-status').textContent = ui('github.loaded', { status: label(state.status) });
    toast(ui('toast.remote'));
  } catch (e) {
    $('github-status').textContent = e.message;
  }
});
$('export-state').addEventListener('click', () =>
  download('chalko-state.json', JSON.stringify(state, null, 2), 'application/json'),
);
$('import-state').addEventListener('change', async e => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    if (file.size > 5000000) throw Error(ui('error.large'));
    displaySnapshot(JSON.parse(await file.text()), { kind: 'file', label: file.name.slice(0, 160) });
    toast(ui('toast.imported'));
  } catch (error) {
    toast(ui('error.import', { message: error.message }));
  }
  e.target.value = '';
});
setInterval(() => {
  if (auto && !remote && state.mode === 'demo' && state.status !== 'paused') {
    if (state.status === 'waiting_limit' && Date.now() < Date.parse(state.retryAt)) {
      render();
      return;
    }
    step();
  }
}, 650);
local = createLocalConnection({
  onData: receiveLocal,
  onOffline: () => {
    localOnline = false;
    localPending = false;
    render();
  },
  onVerification: data => {
    verificationInfo = data;
    render();
  },
});
localPending = local.start();
applyLanguage();
save();
$('verification-refresh').addEventListener('click', async () => {
  if (verificationBusy || !localOnline) return;
  verificationBusy = true;
  render();
  try {
    await local.verification();
  } catch {
    /* The connection publishes only the current request failure; stale errors cannot replace fresh evidence. */
  } finally {
    verificationBusy = false;
    render();
  }
});
$('local-view').addEventListener('click', () => {
  viewLocal();
  location.hash = 'overview';
});
for (const command of ['start', 'pause', 'resume'])
  $('local-' + command).addEventListener('click', async () => {
    localSending = true;
    renderLocalControls();
    try {
      await local.action(command);
      viewLocal();
    } catch {
      toast(ui('local.failed'));
    } finally {
      localSending = false;
      renderLocalControls();
    }
  });
window.addEventListener('pagehide', () => local.stop());
window.addEventListener('pageshow', event => {
  if (event.persisted && local.start()) {
    localOnline = false;
    localPending = true;
    render();
  }
});
