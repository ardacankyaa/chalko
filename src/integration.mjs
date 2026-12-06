import { exportSkill } from './exports.mjs';
import { activeDecisions } from './memory.mjs';
import { integrationContractForHarness, CAPABILITY_KEYS } from './adapter-contract.mjs';
import { resolveRunMode } from './engine.mjs';
function absolute(value, name) {
  if (typeof value !== 'string' || /[\x00-\x1f]/.test(value)) throw Error(name + ' must be an absolute path.');
  const path = value.trim().replaceAll('\\', '/');
  if (!/^(?:[A-Za-z]:\/|\/)/.test(path) || path.split('/').some(p => p === '..' || p === '.'))
    throw Error(name + ' must be an absolute path without dot segments.');
  const normalized = path.replace(/\/+$/, '');
  return /^[A-Za-z]:$/.test(normalized) ? normalized + '/' : normalized || '/';
}
const at = (root, path) => root.replace(/\/+$/, '') + '/' + path;
export function buildIntegration({
  harness = 'codex',
  hubRoot,
  projectRoot,
  reviewUrl = 'http://localhost:3000',
  route = '/',
  goal = 'Review this application without modifying source files.',
}) {
  if (
    ![
      'codex',
      'codex-exec',
      'claude',
      'antigravity',
      'antigravity-desktop',
      'cursor',
      'deepseek',
      'opencode',
      'opencode-v2',
      'omp',
      'generic',
    ].includes(harness)
  )
    throw Error('Unknown harness.');
  const hub = absolute(hubRoot, 'CHALKO folder'),
    project = absolute(projectRoot, 'Project folder');
  let url;
  try {
    url = new URL(reviewUrl);
  } catch {
    throw Error('Enter a valid HTTP or HTTPS app URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('App URL must use HTTP or HTTPS.');
  if (url.username || url.password) throw Error('Do not include credentials in the app URL.');
  if (
    typeof route !== 'string' ||
    !route.startsWith('/') ||
    route.startsWith('//') ||
    route.includes('\\') ||
    /[\x00-\x1f]/.test(route) ||
    new URL(route, url).origin !== url.origin
  )
    throw Error('The route must stay on the app origin, start with a single / and contain no backslashes.');
  if (typeof goal !== 'string' || !goal.trim() || goal.length > 3000) throw Error('A review goal is required.');
  const configPath = at(project, '.chalko/review.config.json'),
    statePath = at(project, '.chalko/review.state.json');
  const args = [at(hub, 'scripts/mcp-server.mjs'), '--config', configPath, '--state', statePath];
  const server = { command: 'node', args };
  const baseHarness = harness === 'codex-exec' ? 'codex' : harness === 'antigravity-desktop' ? 'antigravity' : harness;
  let mcp, mcpPath;
  switch (baseHarness) {
    case 'codex':
      mcp = '[mcp_servers.chalko]\ncommand = "node"\nargs = ' + JSON.stringify(args) + '\n';
      mcpPath = '.codex/config.toml';
      break;
    case 'deepseek':
      mcp =
        JSON.stringify(
          [
            {
              insert: [
                {
                  id: 'mcp-chalko',
                  name: '@deepseek-ai/dsh-mcp-client',
                  config: { serverName: 'chalko', transport: 'stdio', ...server },
                },
              ],
            },
          ],
          null,
          2,
        ) + '\n';
      mcpPath = 'chalko.cordis.yml';
      break;
    case 'opencode':
    case 'opencode-v2': {
      const entry = { type: 'local', command: ['node', ...args] };
      mcp =
        JSON.stringify(
          {
            mcp:
              baseHarness === 'opencode-v2'
                ? { servers: { chalko: { ...entry, codemode: false } } }
                : { chalko: { ...entry, enabled: true } },
          },
          null,
          2,
        ) + '\n';
      mcpPath = baseHarness === 'opencode-v2' ? 'opencode.jsonc' : 'opencode.json';
      break;
    }
    default:
      mcp =
        JSON.stringify(
          {
            mcpServers: {
              chalko: { ...(['claude', 'omp'].includes(baseHarness) ? { type: 'stdio' } : {}), ...server },
            },
          },
          null,
          2,
        ) + '\n';
      mcpPath = {
        claude: '.mcp.json',
        antigravity: '.agents/mcp_config.json',
        cursor: '.cursor/mcp.json',
        omp: '.omp/mcp.json',
        generic: 'mcp-example.json',
      }[baseHarness];
  }
  const config = {
    mode: 'adapter',
    project: { root: project, baseUrl: url.href },
    goal: goal.trim(),
    areas: [
      {
        id: 'primary-flow',
        label: 'Primary flow · mobile · baseline',
        path: route,
        role: 'configured test user',
        viewport: { width: 390, height: 844 },
        state: 'baseline',
        risk: 'medium',
        acceptance: ['Replace this example with an observable acceptance criterion before starting.'],
      },
    ],
    policy: { cleanPasses: 2, maxPasses: 6, maxCalls: 80, maxRepairAttempts: 2, autoRepair: false },
  };
  const skill = exportSkill(
    ['codex', 'claude', 'antigravity', 'cursor'].includes(baseHarness) ? baseHarness : 'standard',
    'en',
    { hubRoot: hub, projectRoot: project },
  );
  const prompt =
    'Use the harness-review skill to review this existing project.\n\nProject root: ' +
    project +
    '\nApp: ' +
    url.href +
    '\nGoal: ' +
    goal.trim() +
    '\n\n1. Read the project instructions and the .chalko/review.config.json acceptance criteria. Do not modify source files during this review.\n2. Call CHALKO get_review_state and verify the target root, goal and coverage. Stop if they do not match.\n3. Call claim_review_job. Use your available browser, file and test tools to inspect that work unit. MCP itself does not browse or test the app.\n4. Report evidence using report_review_result with the exact job ID. For discovery use findings:[] when no issue was observed.\n5. Continue claiming work until there is no eligible job. Finish all accessible discovery before repairs. Report blocked coverage explicitly.\n6. Repair is disabled. Present confirmed findings for a separate user decision. Respect the host permissions, budgets and user pause.\n7. If a provider quota blocks execution, checkpoint it with report_review_quota if possible. Automatic wake-up requires a separately configured external runner; do not claim that this skill or MCP server can wake a stopped host.\n';
  const contract = integrationContractForHarness(harness);
  return {
    harness,
    projectRoot: project,
    hubRoot: hub,
    contract,
    files: [
      {
        id: 'review',
        path: '.chalko/review.config.json',
        content: JSON.stringify(config, null, 2) + '\n',
        merge: false,
      },
      { id: 'skill', path: skill.path, content: skill.content, merge: false },
      { id: 'mcp', path: mcpPath, content: mcp, merge: baseHarness !== 'deepseek' },
      {
        id: 'ignore',
        path: '.gitignore',
        content: '# Local review checkpoints, paths and evidence\n.chalko/\n',
        merge: true,
      },
      { id: 'prompt', path: 'first-review-prompt.txt', content: prompt, merge: false },
    ],
  };
}
/** Primary command form in exported setup text: the package `chalko` bin. The static panel cannot know the install mode, so the guide
 * also gives the source-checkout form by absolute path, which works from the project folder. */
export const CHALKO_CLI = 'chalko';
export function buildSetupGuide({
  harness,
  projectRoot,
  hubRoot,
  files,
  contract = integrationContractForHarness(harness),
}) {
  const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(projectRoot);
  const quote = value =>
    windows
      ? "'" + value.replace(/['\u2018-\u201b]/g, mark => mark + mark) + "'"
      : "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const quoted = quote(projectRoot),
    shell = windows ? 'powershell' : 'sh';
  const checkout = hubRoot
    ? 'node ' + quote(at(hubRoot, 'scripts/chalko.mjs'))
    : 'node <CHALKO folder>/scripts/chalko.mjs';
  const baseHarness = harness === 'codex-exec' ? 'codex' : harness === 'antigravity-desktop' ? 'antigravity' : harness;
  const sections = [
    '# CHALKO setup for ' + harness,
    'Preview the project with Node.js 22 or newer. The preview reads the project and lists planned checks without running them.',
    markdownBlock(CHALKO_CLI + ' preflight ' + quoted, shell),
    'Without the `' +
      CHALKO_CLI +
      '` command on your PATH (a source checkout that is not linked), run `npm ci` once in the CHALKO folder, then use its script by absolute path in place of `' +
      CHALKO_CLI +
      '` in every command of this guide:',
    markdownBlock(checkout + ' preflight ' + quoted, shell),
    '## Capability & support contract (' + contract.displayName + ')',
    'Badges: ' +
      contract.statusBadges.join(', ') +
      ' | Passive hooks: ' +
      (contract.passiveHooksSupported ? 'supported' : 'unsupported') +
      ' | External supervisor wrapper: ' +
      (contract.requiresSupervisorWrapper ? 'required for unattended recovery' : 'optional for interactive sessions'),
    CAPABILITY_KEYS.map(key => {
      const c = contract.capabilities[key];
      return (
        '- ' +
        key +
        ': ' +
        (c.supported ? 'supported' : 'unsupported') +
        ' [' +
        c.evidence +
        ' / ' +
        c.mode +
        '] — ' +
        c.note
      );
    }).join('\n'),
    'Apply the files below relative to the project folder. Create any missing parent directories. Keep a separate review config and checkpoint for each project.',
  ];
  for (const file of files) {
    const instruction =
      file.id === 'prompt'
        ? 'Paste into your coding agent after verifying the connection.'
        : file.id === 'review'
          ? 'Save the project config and replace the example acceptance criterion with an observable requirement before starting.'
          : file.merge
            ? 'Merge this entry into the existing file, or create the file if it does not exist. Preserve other entries.'
            : 'Save this file after reviewing it. If it already exists, reconcile the changes before saving.';
    const language =
      file.id === 'skill'
        ? 'markdown'
        : file.path.endsWith('.toml')
          ? 'toml'
          : /\.(?:jsonc?|yml)$/.test(file.path)
            ? 'json'
            : 'text';
    sections.push('## ' + file.path, instruction, markdownBlock(file.content, language));
  }
  if (baseHarness === 'deepseek')
    sections.push('## Load the DeepSeek patch', markdownBlock('dsh --profile tui --patch ./chalko.cordis.yml', 'sh'));
  if (baseHarness === 'generic')
    sections.push('Add the example MCP entry using the configuration format and location supported by your host.');
  if (baseHarness === 'antigravity')
    sections.push(
      '## Antigravity CLI and desktop completion gate',
      'The Antigravity CLI, App and IDE document the same workspace MCP, skill and hook locations. Merge only the project files above; no global settings or credentials need changing. Reload MCP servers and confirm the intended workspace in Customizations before starting. Desktop hook execution on your installed version remains unverified until observed.',
      'The MCP queue status is separate from the repository Verified gate. This bridge cannot wake a stopped host, change its model or automatically resume a desktop conversation after quota. The first-review prompt keeps repairs disabled.',
      'For the same agent to receive check failures before finishing, preview the project completion hook:',
      markdownBlock(CHALKO_CLI + ' install-hooks ' + quoted + ' --harness antigravity --trust-checks --dry-run', shell),
      'Review the exact checks and merged .agents/hooks.json, then remove --dry-run to install. Trust the workspace and inspect the loaded hooks in /hooks (CLI), Settings > Customizations > Hooks (App), or the agent panel Customizations > Hooks (IDE). The hook can return a bounded continuation to the same running conversation. A closed host still needs a supported supervisor or an explicit resume.',
      'With no --agent selection this hook runs checks only. Native Antigravity CLI source review is qualified only for explicit --agent antigravity --model gemini-3.8-flash-low on Windows x64 with the default installed Google CLI 1.5.3. It uses inline source context and returns read-only proposals for the host to apply; native requests run serially. Usage and provider-internal calls are unknown, so no token or cost cap, account-principal binding or automatic quota recovery is claimed. A tools: [] setting does not guarantee that all tools are absent: intrinsic send_message may remain, and any observed tool attempt disqualifies native qualification. App continuation is deferred and unverified. Gemini API and Vertex use separate credentials and are not native fallbacks; no G1, product-quality, human-wait or token-efficiency benefit is established.',
      'References: [Antigravity hooks](https://antigravity.google/docs/hooks), [MCP](https://antigravity.google/docs/mcp), and [workspace discovery](https://antigravity.google/docs/customization-discovery). Run `chalko doctor --agent antigravity` to see whether this installation matches the qualified profile and why not.',
    );
  sections.push(
    '## Verify the connection',
    'Start the app, then restart or reload your harness. Check that the CHALKO tools are available and that get_review_state reports the intended project and goal. Use the first-review prompt once those match. The generated policy keeps automatic repair disabled.',
  );
  return sections.join('\n\n') + '\n';
}
function markdownBlock(content, language) {
  const fence = '`'.repeat(Math.max(3, ...(content.match(/`+/g) ?? []).map(run => run.length + 1)));
  return fence + language + '\n' + content.replace(/\n$/, '') + '\n' + fence;
}
export function reviewContext(state, job) {
  return {
    goal: state.goal,
    project: state.project || null,
    area: state.areas.find(a => a.id === job?.areaId) || null,
    areas: state.areas,
    policy: state.policy,
    decisions: activeDecisions(state),
    finding: state.findings.find(f => f.id === job?.findingId) || null,
  };
}
export function assertReviewScope(state, config) {
  if (config?.mode !== undefined) {
    const requestedMode = resolveRunMode(config.mode);
    if (state.mode !== requestedMode)
      throw Error(
        'Review mode differs from this checkpoint (' +
          state.mode +
          ' vs ' +
          requestedMode +
          '). Use a separate state file or --fresh.',
      );
  }
  const actual = { project: state.project || null, areas: state.areas, goal: state.goal };
  const requested = {
    project: config.project || null,
    areas: config.areas || state.areas,
    goal: config.goal || state.goal,
  };
  if (JSON.stringify(actual) !== JSON.stringify(requested))
    throw Error(
      'Review scope differs from this checkpoint. Use a separate state file for the changed target or restore the original config.',
    );
}
