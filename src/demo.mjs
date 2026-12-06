// Deterministic fixtures, not a browser scanner or AI model.
import { t } from './i18n.mjs';
const descriptors = [
  { areaId: 'checkout', category: 'functionality', key: 'double-charge', severity: 'high' },
  { areaId: 'checkout', category: 'visual', key: 'mobile-overflow', severity: 'medium' },
  { areaId: 'profile', category: 'usability', key: 'empty-state', severity: 'low' },
];
export function localizedFinding(f, language = 'en') {
  if (!descriptors.some(d => d.key === f.key)) return f;
  const p = 'fault.' + f.key + '.';
  return {
    ...f,
    title: t(p + 'title', language),
    expected: t(p + 'expected', language),
    actual: t(p + 'actual', language),
    evidence: [t(p + 'evidence', language)],
    reproduction: t(p + 'steps', language).split('|'),
  };
}
const faults = descriptors.map(f => localizedFinding(f));
export function demoResult(state, job) {
  if (job.kind === 'scan')
    return {
      findings: faults.filter(
        f => f.areaId === job.areaId && f.category === job.category && !state.demo.fixed.includes(f.key),
      ),
    };
  if (job.kind === 'confirm') return { confirmed: true, reason: 'Verified against the predefined demo fixture.' };
  if (job.kind === 'repair') return { applied: true };
  if (job.kind === 'verify')
    return {
      passed: state.demo.fixed.includes(state.findings.find(f => f.id === job.findingId).key),
      evidence: ['DEMO · repaired fixture outcome'],
    };
  if (job.kind === 'reconcile')
    return { applied: state.demo.fixed.includes(state.findings.find(f => f.id === job.findingId).key) };
  throw Error('Unknown demonstration job');
}
