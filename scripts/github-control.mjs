// Only the trusted demo is enabled by this reference GitHub workflow.
import { readFile, appendFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRun, pauseRun, resumeRun, recoverRun } from '../src/engine.mjs';
import { runSteps, resolveConfigPath } from './runner.mjs';
import { isDirectModule } from './lib/cli-entry.mjs';
const git = (args, input) =>
  execFileSync('git', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }).trim();
// Branch name kept as is: existing repositories already hold their saved run state on it.
const branch = 'harness-state';
/**
 * Checkpoint commits are attributed to the person who dispatched the workflow, through their private
 * GitHub noreply address. A fixed address such as name@users.noreply.github.com would credit whichever
 * GitHub account owns that name. Outside Actions the configured Git identity is used.
 */
export function checkpointIdentity(env) {
  const actor = env.GITHUB_ACTOR,
    id = env.GITHUB_ACTOR_ID;
  if (!actor || !/^[A-Za-z0-9-]{1,39}$/.test(actor) || !/^\d{1,20}$/.test(id ?? '')) return {};
  const email = id + '+' + actor + '@users.noreply.github.com';
  return { GIT_AUTHOR_NAME: actor, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: actor, GIT_COMMITTER_EMAIL: email };
}
async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const command = event.inputs?.command || 'tick';
  if (!['start', 'pause', 'resume', 'tick'].includes(command)) throw Error('Unsupported control command');
  const config = JSON.parse(await readFile(await resolveConfigPath(), 'utf8'));
  if (config.mode !== 'demo')
    throw Error('Reference Actions controller supports demo mode only. Configure a trusted real runner separately.');
  let parent = null,
    state = null,
    last = '';
  try {
    const exists = git(['ls-remote', '--heads', 'origin', 'refs/heads/' + branch]);
    if (exists) {
      git(['fetch', 'origin', branch]);
      parent = git(['rev-parse', 'FETCH_HEAD']);
      last = git(['show', parent + ':state.json']);
      state = recoverRun(JSON.parse(last));
    }
  } catch {
    throw Error('Cannot read remote checkpoint; refusing to overwrite uncertain state.');
  }
  if (command === 'start') {
    if (state && !['complete', 'partial', 'failed'].includes(state.status))
      throw Error('An existing run is unfinished. Resume or finish it before starting another.');
    state = createRun(config);
  }
  if (!state) {
    console.log('No active run. Start one from the panel.');
    return;
  }
  if (command === 'pause') pauseRun(state);
  if (command === 'resume') resumeRun(state);
  const save = async s => {
    const serialized = JSON.stringify(s, null, 2) + '\n';
    if (serialized.trim() === last.trim()) return;
    const blob = git(['hash-object', '-w', '--stdin'], serialized);
    const tree = git(['mktree'], '100644 blob ' + blob + '\tstate.json\n');
    const args = ['commit-tree', tree];
    if (parent) args.push('-p', parent);
    const env = { ...process.env, ...checkpointIdentity(process.env) };
    const commit = execFileSync('git', args, {
      env,
      input: 'Checkpoint CHALKO demo\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    git(['push', 'origin', commit + ':refs/heads/' + branch]);
    parent = commit;
    last = serialized;
  };
  if (command === 'pause') await save(state);
  else await runSteps({ state, config, save, maxSteps: 80 });
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      '## CHALKO demo\n\nStatus: ' +
        state.status +
        '\n\nCalls: ' +
        state.calls +
        '\n\nCheckpoint branch: ' +
        branch +
        '\n',
    );
  console.log('CHALKO:', state.status, 'calls:', state.calls);
}
if (isDirectModule(import.meta.url))
  main().catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
