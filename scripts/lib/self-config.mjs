import { messages } from '../../src/i18n.mjs';

// Area ids stay stable so checkpoints keep their progress; routes, labels and paths follow the panel's page names.
const PAGES = [
  { id: 'overview', route: 'overview' },
  { id: 'coverage', route: 'coverage' },
  { id: 'findings', route: 'findings' },
  { id: 'memory', route: 'decisions' },
  { id: 'setup', route: 'setup' },
  { id: 'skills', route: 'skills' },
  { id: 'research', route: 'help' },
  { id: 'github', route: 'snapshots' },
  { id: 'verification', route: 'verification' },
];
const MEDIUM_RISK = new Set(['setup', 'snapshots', 'verification']);
const DEVICES = [
  ['en', 1440, 1100, 'desktop'],
  ['tr', 390, 844, 'mobile'],
];
const acceptance = [
  'Page and its heading render without browser errors.',
  'Visible inputs have accessible labels.',
  'Document fits the declared viewport.',
  'The local connection identifies the configured project.',
];
const area = ({ id, route }, [language, width, height, device], legacy) => ({
  id: id + '-' + device,
  label: (legacy ? id : route) + ' · ' + device + ' · ' + language,
  path: '/#' + (legacy ? id : route),
  language,
  role: 'Local developer',
  viewport: { width, height },
  state: 'Connected project baseline',
  risk: MEDIUM_RISK.has(route) ? 'medium' : 'low',
  acceptance,
});

export function selfReviewConfig(root, baseUrl, { allowRepair = false, legacy = false } = {}) {
  const pages = legacy ? PAGES.filter(page => page.id !== 'verification') : PAGES;
  return {
    mode: 'adapter',
    project: { root: root.replaceAll('\\', '/'), baseUrl },
    goal: messages.en[legacy ? 'local.legacySelfGoal' : 'local.selfGoal'],
    areas: DEVICES.flatMap(device => pages.map(page => area(page, device, legacy))),
    policy: { cleanPasses: 2, maxPasses: 4, maxCalls: 160, maxRepairAttempts: 2, autoRepair: allowRepair },
  };
}
