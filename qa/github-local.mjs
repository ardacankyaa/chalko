// End-to-end Git checkpoint test against a temporary LOCAL bare repository.
import { mkdtemp, writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const project = process.cwd();
const root = await mkdtemp(join(tmpdir(), 'chalko-git-'));
const remote = join(root, 'remote.git'),
  work = join(root, 'work'),
  eventPath = join(root, 'event.json');
function git(args, cwd = work) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}
async function invoke(event) {
  await writeFile(eventPath, JSON.stringify(event));
  return execFileSync(process.execPath, [join(project, 'scripts/github-control.mjs')], {
    cwd: work,
    env: {
      ...process.env,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REPOSITORY: 'local-owner/chalko-test',
      GITHUB_STEP_SUMMARY: '',
    },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
try {
  await mkdir(work);
  git(['init', '--bare', remote], root);
  git(['init', '-b', 'main']);
  git(['remote', 'add', 'origin', remote]);
  await writeFile(join(work, 'demo.config.json'), await readFile(join(project, 'demo.config.json')));
  await invoke({ inputs: { command: 'start' } });
  const before = git(['--git-dir', remote, 'rev-parse', 'harness-state'], root);
  const state = JSON.parse(git(['--git-dir', remote, 'show', 'harness-state:state.json'], root));
  assert.equal(state.status, 'complete');
  assert.equal(state.findings.length, 3);
  assert.ok(state.findings.every(f => f.status === 'resolved'));
  await invoke({ inputs: { command: 'tick' } });
  assert.equal(git(['--git-dir', remote, 'rev-parse', 'harness-state'], root), before);
  console.log('Local Git controller passed: checkpoint, reload and no-op tick. No GitHub network calls.');
} finally {
  const verified = resolve(root),
    prefix = resolve(tmpdir()) + sep;
  if (!verified.startsWith(prefix) || !verified.split(sep).at(-1).startsWith('chalko-git-'))
    throw Error('Unsafe cleanup target');
  await rm(verified, { recursive: true, force: true });
}
