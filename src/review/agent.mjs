// Runs the reviewer: the person's own Claude Code or Codex CLI, installed and signed in. Chalko never installs, logs in or changes
// either one. The reviewer gets no tools: what it may read is in the prompt, so it cannot read secrets, run commands or edit files,
// and what it reviewed is exactly what was sent.
import { readFile } from 'node:fs/promises';
import { GATE_MARKER } from '../gate/protocol.mjs';
import { runCommand } from '../platform/process.mjs';

export const REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_PROMPT_BYTES = 1024 * 1024;
// A Claude image message carries the screenshots as base64.
const MAX_IMAGE_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

// Defense in depth: no tool is enabled, and these stay denied should a future CLI enable one by default.
const PRIVATE = [
  '.env*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  'id_*',
  '.aws/**',
  '.ssh/**',
  '.git/**',
  '.chalko/**',
  '.claude/**',
  '.codex/**',
];
const CLAUDE_SETTINGS = JSON.stringify({
  permissions: { deny: PRIVATE.flatMap(pattern => ['Read(' + pattern + ')', 'Edit(' + pattern + ')']) },
});
// Plugins, apps, hooks and web search off: the review is the model reading the prompt, nothing else.
const CODEX_SCOPE = [
  '--disable',
  'plugins',
  '--disable',
  'apps',
  '--disable',
  'hooks',
  '--disable',
  'shell_tool',
  '--config',
  'web_search="disabled"',
];

/**
 * The reviewer's command line. The prompt goes over standard input, so nothing from the project is parsed as an argument.
 * @param {{ agent: 'claude' | 'codex', model?: string, effort?: string }} reviewer
 * @param {{ schema?: Record<string, any>, images?: string[] }} [request] images are absolute paths of PNG files (Codex reads them itself)
 */
export function reviewCommand({ agent, model, effort }, { schema, images = [] } = {}) {
  if (agent === 'claude') {
    const command = [
      'claude',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--tools',
      '',
      '--disallowedTools',
      'mcp__*',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--permission-mode',
      'dontAsk',
      '--settings',
      CLAUDE_SETTINGS,
      '--max-turns',
      '3',
    ];
    if (schema) command.push('--json-schema', JSON.stringify(schema));
    // Images go in a stream-json user message (claudeImageInput), as Claude Code takes no image files on the command line.
    if (images.length) command.push('--input-format', 'stream-json');
    if (model) command.push('--model', model);
    if (effort) command.push('--effort', effort);
    return command;
  }
  if (agent === 'codex') {
    const command = [
      'codex',
      ...CODEX_SCOPE,
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--config',
      'sandbox_mode="read-only"',
    ];
    if (model) command.push('--model', model);
    if (effort) command.push('--config', 'model_reasoning_effort="' + effort + '"');
    for (const image of images) command.push('--image', image);
    command.push(...(images.length ? ['--'] : []), '-');
    return command;
  }
  throw Error('Unknown reviewer ' + agent);
}

/** The stream-json user message that gives Claude Code the prompt and the images. */
export async function claudeImageInput(prompt, images) {
  /** @type {Record<string, any>[]} */
  const content = [{ type: 'text', text: prompt }];
  for (const image of images)
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: (await readFile(image)).toString('base64') },
    });
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}

/** The one JSON object in a model's text answer, with or without a Markdown fence around it. */
export function jsonObject(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text
    .trim()
    .replace(/^`{3}(?:json)?\s*/i, '')
    .replace(/\s*`{3}$/, '');
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Why an answer is not in the shape its schema asks for, or null. An answer is used only whole: a findings field that is not a list
 * would otherwise read as no findings, and a review that found nothing.
 * @param {Record<string, any>} answer
 * @param {string} seenKey the list of what the reviewer says it looked at: reviewedFiles or reviewedViews
 */
export function answerProblem(answer, seenKey) {
  if (!Array.isArray(answer.findings)) return 'findings is not a list';
  if (answer.findings.some(item => !item || typeof item !== 'object' || Array.isArray(item)))
    return 'a finding is not an object';
  if (!Array.isArray(answer[seenKey]) || answer[seenKey].some(name => typeof name !== 'string'))
    return seenKey + ' is not a list of names';
  return null;
}

/** The answer in a reviewer's JSON event stream: { answer } when it finished with one, else { reason }. */
export function readAnswer(agent, output) {
  let answer = null;
  let finished = false;
  let failure = null;
  for (const line of output.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    if (agent === 'claude' && event.type === 'result') {
      finished = event.subtype === 'success' && event.is_error !== true;
      if (!finished) failure = 'Claude Code ended with ' + String(event.subtype ?? 'an error');
      // The structured output is the schema-checked answer; the text result is the fallback of an older CLI.
      answer =
        event.structured_output && typeof event.structured_output === 'object'
          ? event.structured_output
          : jsonObject(event.result);
    }
    if (agent === 'codex') {
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = jsonObject(event.item.text);
      if (event.type === 'turn.completed') finished = true;
      if (event.type === 'turn.failed' || event.type === 'error')
        failure = 'Codex reported ' + String(event.error?.message ?? event.message ?? 'an error').slice(0, 200);
    }
  }
  if (failure) return { reason: failure };
  if (!finished) return { reason: 'the reviewer stopped before it finished' };
  if (!answer) return { reason: 'the reviewer answered without the JSON object it was asked for' };
  return { answer };
}

/**
 * Asks the reviewer once. Never rejects.
 * @returns {Promise<{ answer?: Record<string, any>, reason?: string }>}
 */
export async function askReviewer(
  reviewer,
  { root, prompt, schema, images = [], timeoutMs = REVIEW_TIMEOUT_MS, run = runCommand },
) {
  const command = reviewCommand(reviewer, { schema, images });
  const input = reviewer.agent === 'claude' && images.length ? await claudeImageInput(prompt, images) : prompt;
  // The reviewer is the person's own signed-in CLI, so it gets their environment. It is marked as inside the gate whoever calls it,
  // so the reviewer's own Stop hook, if Chalko is installed for it, does not start a nested gate.
  const result = await run({
    command,
    cwd: root,
    input,
    maxInputBytes: images.length ? MAX_IMAGE_INPUT_BYTES : MAX_PROMPT_BYTES,
    separateErrors: true,
    maxOutputBytes: MAX_ANSWER_BYTES,
    timeoutMs,
    env: { ...process.env, [GATE_MARKER]: '1' },
  });
  if (result.status === 'blocked')
    return { reason: 'the ' + reviewer.agent + ' CLI could not start: ' + result.reason };
  const read = readAnswer(reviewer.agent, result.output);
  if (read.answer) return read;
  const said = String(result.errors ?? '')
    .trim()
    .split('\n')
    .at(-1)
    ?.slice(0, 200);
  return { reason: (result.reason ?? read.reason) + (said ? ' (' + said + ')' : '') };
}
