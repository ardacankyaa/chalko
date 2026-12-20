// Source review: the files this session changed, read by the reviewer against the project's criteria files. A finding counts only
// when it quotes a line of the file it names, so the reviewer cannot point at code it was not given, and the quoted line keys it
// across rounds.
import { shown } from '../checks/security/rules.mjs';
import { findingKey } from '../evaluate/finding-key.mjs';
import { blobAt, git } from '../platform/git.mjs';
import { answerProblem, askReviewer } from './agent.mjs';
import { readProjectFile } from '../platform/files.mjs';
import { block, dataNotice, newTag, omittedCriteria, readCriteria } from './project-text.mjs';

const MAX_FILE_CHARS = 40000;
const MAX_FILES_CHARS = 200000;
const MAX_CRITERIA_CHARS = 30000;
const MAX_FINDINGS = 30;
const MIN_ANCHOR = 8;
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const text = max => ({ type: 'string', minLength: 1, maxLength: max });

export const SOURCE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['findings', 'reviewedFiles', 'summary'],
  properties: {
    findings: {
      type: 'array',
      maxItems: MAX_FINDINGS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'anchor', 'severity', 'title', 'expected', 'actual'],
        properties: {
          path: text(400),
          anchor: text(400),
          severity: { type: 'string', enum: SEVERITIES },
          title: text(200),
          expected: text(1000),
          actual: text(1000),
        },
      },
    },
    reviewedFiles: { type: 'array', items: text(400) },
    summary: { type: 'string', maxLength: 2000 },
  },
});

const squash = line => line.replace(/\s+/g, ' ').trim();
// A model may copy the line number prefix of the prompt along with the line.
const unnumbered = anchor => anchor.replace(/^\s*\d+\s*\|\s?/, '');

/** The first line of lines that contains the anchor, counted from 1, or 0. */
export function anchorLine(lines, anchor) {
  const wanted = squash(unnumbered(anchor));
  if (wanted.replace(/\s/g, '').length < MIN_ANCHOR) return 0;
  return lines.findIndex(line => squash(line).includes(wanted)) + 1;
}

/** The files to send, within the size limits, and the ones left out. */
async function readChanged(root, paths) {
  const sent = [];
  const left = [];
  let total = 0;
  for (const path of paths) {
    // A character takes at most four bytes in UTF-8, so a file over this cannot fit and is not read.
    const { bytes, skip } = await readProjectFile(root, path, { maxBytes: MAX_FILE_CHARS * 4 });
    if (!bytes) {
      if (skip) left.push(path);
      continue;
    }
    const content = bytes.toString('utf8');
    if (content.length > MAX_FILE_CHARS || total + content.length > MAX_FILES_CHARS) {
      left.push(path);
      continue;
    }
    total += content.length;
    sent.push({ path, lines: content.split(/\r?\n/) });
  }
  return { sent, left };
}

/** The review prompt, with the project's files and criteria in tagged blocks. */
export function sourcePrompt({ sent, criteria, tag = newTag() }) {
  return [
    'You review a code change for defects before the coding agent that made it finishes. ' + dataNotice(tag),
    'Report only defects you can show in the files below: wrong behavior, a broken contract or project criterion, a security or data-loss problem. Leave out style, naming and optional improvements. Do not invent requirements the criteria do not state.',
    'For each finding, copy into anchor one line of the file exactly as it appears, without its line number: the line where the defect is, at least ' +
      MIN_ANCHOR +
      ' characters long.',
    'Answer with one JSON object: {"findings":[{"path":"file path as given","anchor":"exact line","severity":"low|medium|high|critical","title":"short statement of the defect","expected":"what the code should do","actual":"what it does"}],"reviewedFiles":["every file you read in full"],"summary":"one paragraph"}. An empty findings list is a valid answer.',
    '',
    ...criteria.map(file => block(tag, 'criteria ' + file.path, file.content)),
    ...sent.map(file =>
      block(
        tag,
        'file ' + file.path,
        file.lines.map((line, index) => String(index + 1).padStart(5) + '| ' + line).join('\n'),
      ),
    ),
  ].join('\n');
}

/** Lines of the file at the base commit, or null when there is none. */
async function baseLines(root, base, path, run) {
  if (!base) return null;
  try {
    return (await run(root, ['cat-file', 'blob', blobAt(base, path)])).split(/\r?\n/);
  } catch {
    return null;
  }
}

/**
 * Reviews the changed files once.
 * @param {{ root: string, paths: string[], criteria: string[], base: string | null, reviewer: Record<string, any>, timeoutMs?: number }}
 *   request paths are the changed project files; base is the commit the session started from, to tell an older defect from a new
 *   one; timeoutMs how long the reviewer may take
 * @returns {Promise<{ findings: Record<string, any>[], coverage: string[] }>}
 */
export async function reviewSource(
  { root, paths, criteria, base, reviewer, timeoutMs },
  { ask = askReviewer, run = git } = {},
) {
  const coverage = [];
  const { sent, left } = await readChanged(root, paths);
  if (left.length)
    coverage.push(
      'Source review did not read ' +
        left
          .slice(0, 5)
          .map(path => shown(path))
          .join(', ') +
        (left.length > 5 ? ' and ' + (left.length - 5) + ' more' : '') +
        ': over its size limit.',
    );
  if (!sent.length) return { findings: [], coverage };
  const given = await readCriteria(root, criteria, MAX_CRITERIA_CHARS);
  coverage.push(...omittedCriteria('Source review', given.omitted, path => shown(path)));
  const reply = await ask(reviewer, {
    root,
    prompt: sourcePrompt({ sent, criteria: given.files }),
    schema: SOURCE_SCHEMA,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  if (!reply.answer)
    return { findings: [], coverage: [...coverage, 'Source review did not run: ' + reply.reason + '.'] };
  const problem = answerProblem(reply.answer, 'reviewedFiles');
  if (problem)
    return {
      findings: [],
      coverage: [
        ...coverage,
        'Source review gave an answer in another shape than asked for (' + problem + '), so it counts as not run.',
      ],
    };
  const files = new Map(sent.map(file => [file.path, file.lines]));
  const findings = [];
  let unplaced = 0;
  for (const item of reply.answer.findings.slice(0, MAX_FINDINGS)) {
    const lines = files.get(item?.path);
    const line = lines && typeof item.anchor === 'string' ? anchorLine(lines, item.anchor) : 0;
    if (!line || !SEVERITIES.includes(item.severity) || typeof item.title !== 'string') {
      unplaced++;
      continue;
    }
    const before = await baseLines(root, base, item.path, run);
    const anchor = squash(unnumbered(item.anchor));
    findings.push({
      key: findingKey('review', item.path + '\0' + anchor),
      kind: 'review',
      severity: item.severity,
      file: item.path,
      line,
      title: shown(item.path) + ':' + line + ': ' + shown(item.title, 200),
      detail:
        'expected ' + shown(String(item.expected ?? ''), 400) + '; actual ' + shown(String(item.actual ?? ''), 400),
      ...(before && anchorLine(before, anchor) ? { preexisting: true } : {}),
    });
  }
  if (unplaced)
    coverage.push(unplaced + ' source review finding(s) did not quote a line of a file they name and were left out.');
  const read = new Set(reply.answer.reviewedFiles);
  const unread = sent.filter(file => !read.has(file.path)).map(file => shown(file.path));
  if (unread.length)
    coverage.push(
      'The reviewer did not confirm reading ' +
        unread.slice(0, 5).join(', ') +
        (unread.length > 5 ? ' and ' + (unread.length - 5) + ' more' : '') +
        '.',
    );
  return { findings, coverage };
}
