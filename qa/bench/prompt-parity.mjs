import { createHash } from 'node:crypto';
const sha = value => createHash('sha256').update(value).digest('hex');
function taskBytes(task) {
  if (typeof task !== 'string' || !task.trim() || !task.isWellFormed() || Buffer.byteLength(task) > 120000)
    throw Error('Invalid shared user task');
  return Buffer.from(task, 'utf8');
}
export function bindUserTask(task, internal) {
  taskBytes(task);
  if (internal !== undefined && typeof internal !== 'string') throw Error('Invalid harness-internal prompt');
  return internal ? task + '\n\n' + internal : task;
}
/** Local adapter-boundary evidence, not proof of a remote backend's reading. */
export function inspectTaskPrompts(task, prompts) {
  const bytes = taskBytes(task),
    userTaskHash = sha(bytes),
    evidence = {
      schema: 1,
      verified: false,
      userTaskHash,
      userTaskBytes: bytes.length,
      submissions: [],
      reason: null,
      scope:
        'Exact UTF-8 user task at the adapter-input boundary. Complete system/role/tool inputs differ by harness; every submitted byte is still accounted for.',
    };
  if (
    !Array.isArray(prompts) ||
    !prompts.length ||
    prompts.length > 200 ||
    prompts.some(p => typeof p !== 'string' || !p.isWellFormed() || Buffer.byteLength(p) > 1024 * 1024) ||
    prompts.reduce((n, p) => n + Buffer.byteLength(p), 0) > 24 * 1024 * 1024
  ) {
    evidence.reason = 'Missing, malformed or oversized submitted prompt transcript';
    return { evidence, capture: null };
  }
  evidence.submissions = prompts.map((p, index) => {
    const input = Buffer.from(p, 'utf8'),
      prefix = input.subarray(0, bytes.length),
      taskPrefixHash = sha(prefix),
      taskPrefixMatches = prefix.equals(bytes) && (p === task || p.startsWith(task + '\n\n'));
    return {
      index,
      adapterInputHash: sha(input),
      adapterInputBytes: input.length,
      taskPrefixHash,
      taskPrefixMatches,
      internalPromptBytes: taskPrefixMatches ? input.length - bytes.length : null,
    };
  });
  evidence.verified = evidence.submissions.every(s => s.taskPrefixMatches);
  if (!evidence.verified) evidence.reason = 'At least one submitted call does not retain the exact shared task';
  return { evidence, capture: [...prompts] };
}
