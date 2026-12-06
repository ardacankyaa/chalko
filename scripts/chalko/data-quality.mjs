// Deterministic data-quality measurement for declared training or evaluation data (no model call). It reports rows a careful pipeline
// would drop or review before training: text with generated-text markers (for example "as an AI language model"), the same text with
// conflicting labels, heavy repeats, and empty, junk or placeholder rows. Markers are heuristics: well-written synthetic text without
// them is not detected. Findings are evidence for the agent, not a gate failure; the data file itself stays protected.
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DATA_QUALITY_KEYS = Object.freeze({
  'data.generatedMarkers': 'rows with generated-text markers (for example "as an AI language model")',
  'data.conflictingLabels': 'the same text with conflicting labels',
  'data.repeatedRows': 'the same text repeated 3 or more times',
  'data.junkRows': 'empty, junk or placeholder rows',
});
const MAX_SOURCES = 8,
  MAX_BYTES = 8 * 1024 * 1024,
  MAX_ROWS = 200000,
  NAME = /^[A-Za-z_][\w.-]{0,63}$/;
const GENERATED = [
  /\bas an ai(?: language model| assistant)?\b/i,
  /\bi(?:'m| am) (?:an ai|sorry, but i can(?:no|')t)\b/i,
  /\bas of my (?:last )?(?:knowledge|training) (?:cutoff|update)\b/i,
  /\bregenerate response\b/i,
  /\b(?:bir )?yapay zek[aâ](?: dil modeli| asistanı| modeli)? olarak\b/iu,
  /\bbilgi (?:kesim|kesme) tarihim\b/iu,
];
const JUNK = [
  /^\s*$/,
  /\{\{[^}]*\}\}/,
  /^\s*\[[^\]]*\]\s*$/,
  /\blorem ipsum\b/i,
  /\b(?:asdf|qwer|zxcv|qwerty|asdfgh)\w*\b/i,
  /^\s*(?:todo|tbd|n\/a|null|undefined)\s*$/i,
];

export function parseDataQualityConfig(raw) {
  if (raw === undefined || raw === false) return null;
  const fail = message => {
    throw Error('Invalid dataQuality: ' + message);
  };
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_SOURCES) fail('expected 1-' + MAX_SOURCES + ' sources');
  const ids = new Set();
  return raw.map((entry, i) => {
    const label = 'dataQuality[' + i + ']';
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(label + ' must be an object');
    const extra = Object.keys(entry).filter(k => !['id', 'source', 'text', 'label'].includes(k));
    if (extra.length) fail(label + ' has unknown key ' + extra[0]);
    const { source, text, label: labelField } = entry;
    const id = entry.id ?? source;
    if (typeof id !== 'string' || !id || id.length > 80 || ids.has(id)) fail(label + '.id must be unique');
    ids.add(id);
    if (
      typeof source !== 'string' ||
      source.length > 200 ||
      !/\.(?:csv|json|jsonl)$/i.test(source) ||
      source.split('/').some(part => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part))
    )
      fail(label + '.source must be a relative .csv, .json or .jsonl path');
    if (typeof text !== 'string' || !NAME.test(text)) fail(label + '.text must name the text column');
    if (labelField !== undefined && (typeof labelField !== 'string' || !NAME.test(labelField)))
      fail(label + '.label must name the label column');
    return { id, source, text, ...(labelField ? { label: labelField } : {}) };
  });
}

// RFC 4180-style CSV: quoted fields may hold commas, doubled quotes and newlines. Row numbers are 1-based data rows (header excluded).
export function parseCsv(content) {
  const records = [];
  let field = '',
    record = [],
    quoted = false;
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (quoted) {
      if (c === '"' && content[i + 1] === '"') ((field += '"'), i++);
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') (record.push(field), (field = ''));
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && content[i + 1] === '\n') i++;
      record.push(field);
      records.push(record);
      ((record = []), (field = ''));
    } else field += c;
  }
  if (field || record.length) (record.push(field), records.push(record));
  const [header = [], ...rows] = records.filter(r => !(r.length === 1 && r[0] === ''));
  return rows.map(r => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ''])));
}

export async function readDataRows(root, source) {
  const file = join(root, source),
    info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw Error(source + ' is not a regular file');
  if (info.size > MAX_BYTES) throw Error(source + ' is larger than ' + MAX_BYTES + ' bytes');
  const content = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
  let rows;
  if (/\.csv$/i.test(source)) rows = parseCsv(content);
  else if (/\.jsonl$/i.test(source))
    rows = content
      .split(/\r?\n/)
      .filter(l => l.trim())
      .map(l => JSON.parse(l));
  else rows = JSON.parse(content);
  if (!Array.isArray(rows)) throw Error(source + ' must hold rows');
  return rows.slice(0, MAX_ROWS);
}

function normalize(text) {
  const value = String(text ?? '').normalize('NFC');
  // Plain I is ambiguous. Only use Turkish casing for words with a distinctive Turkish letter.
  const lower = value.replace(/[\p{L}\p{M}]+/gu, word =>
    /[ĞğİıŞş]/u.test(word) ? word.toLocaleLowerCase('tr') : word.toLowerCase(),
  );
  return lower
    .replace(/i\u0307/g, 'i')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Findings for one source: [{ key, count, rows, examples }], each with 1-based row numbers. */
export function analyzeDataRows(rows, { text, label }) {
  const generated = [],
    junk = [],
    groups = new Map();
  rows.forEach((row, i) => {
    const value = String(row?.[text] ?? ''),
      n = i + 1;
    const key = normalize(value);
    if (GENERATED.some(re => re.test(value))) generated.push(n);
    else if (JUNK.some(re => re.test(value)) || key.split(' ').length < 2) junk.push(n);
    if (!key) return;
    const g = groups.get(key) ?? { text: value, rows: [], labels: new Map() };
    g.rows.push(n);
    if (label) g.labels.set(String(row?.[label] ?? ''), (g.labels.get(String(row?.[label] ?? '')) ?? 0) + 1);
    groups.set(key, g);
  });
  const conflicting = [...groups.values()].filter(g => g.labels.size > 1);
  const repeated = [...groups.values()].filter(g => g.rows.length >= 3 && g.labels.size <= 1);
  const sample = n => clip(String(rows[n - 1]?.[text] ?? ''), 70);
  const findings = [];
  if (generated.length)
    findings.push({
      key: 'data.generatedMarkers',
      count: generated.length,
      rows: generated,
      examples: generated.slice(0, 2).map(n => 'row ' + n + ' "' + sample(n) + '"'),
    });
  if (conflicting.length)
    findings.push({
      key: 'data.conflictingLabels',
      count: conflicting.reduce((s, g) => s + g.rows.length, 0),
      rows: conflicting.flatMap(g => g.rows),
      examples: conflicting
        .slice(0, 3)
        .map(g => '"' + clip(g.text, 60) + '" labelled ' + [...g.labels].map(([l, c]) => l + '×' + c).join(', ')),
    });
  if (repeated.length)
    findings.push({
      key: 'data.repeatedRows',
      count: repeated.reduce((s, g) => s + g.rows.length, 0),
      rows: repeated.flatMap(g => g.rows),
      examples: repeated.slice(0, 3).map(g => '"' + clip(g.text, 60) + '" ×' + g.rows.length),
    });
  if (junk.length)
    findings.push({
      key: 'data.junkRows',
      count: junk.length,
      rows: junk,
      examples: junk.slice(0, 3).map(n => 'row ' + n + ' "' + sample(n) + '"'),
    });
  return findings;
}

/** Evidence items for first-round evidence: one bounded line per finding kind and source. */
export async function dataQualityEvidenceItems(root, config, { read = readDataRows } = {}) {
  const items = [];
  for (const source of config ?? []) {
    let rows;
    try {
      rows = await read(root, source.source);
    } catch (error) {
      items.push({
        kind: 'data',
        id: source.id,
        line: source.source + ': data quality could not be read (' + clip(String(error.message), 120) + ')',
      });
      continue;
    }
    for (const f of analyzeDataRows(rows, source))
      items.push({
        kind: 'data',
        id: f.key,
        line:
          source.source +
          ' (' +
          rows.length +
          ' rows): ' +
          f.count +
          ' ' +
          DATA_QUALITY_KEYS[f.key] +
          ' (' +
          f.key +
          '); rows ' +
          f.rows.slice(0, 12).join(', ') +
          (f.rows.length > 12 ? ', …' : '') +
          '. e.g. ' +
          f.examples.join('; '),
      });
  }
  return items;
}
