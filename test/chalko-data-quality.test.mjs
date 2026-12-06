import './support/owner-data.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeDataRows,
  dataQualityEvidenceItems,
  parseCsv,
  parseDataQualityConfig,
} from '../scripts/chalko/data-quality.mjs';
import { collectPromptEvidence } from '../scripts/chalko/prompt-evidence.mjs';
import { actionableItems } from '../scripts/chalko/gate-verdict.mjs';
import { VISUAL_RUBRIC_PRESETS } from '../scripts/chalko/visual-rubrics.mjs';

// Synthetic data only.
const csv = rows => 'text,label\n' + rows.map(([t, l]) => '"' + t.replaceAll('"', '""') + '",' + l).join('\n') + '\n';

test('dataQuality config: sources, columns and refusals', () => {
  assert.equal(parseDataQualityConfig(undefined), null);
  assert.deepEqual(parseDataQualityConfig([{ source: 'data/train.csv', text: 'text', label: 'label' }]), [
    { id: 'data/train.csv', source: 'data/train.csv', text: 'text', label: 'label' },
  ]);
  for (const bad of [
    {},
    [],
    [{ source: '../x.csv', text: 't' }],
    [{ source: 'a.txt', text: 't' }],
    [{ source: 'a.csv' }],
    [{ source: 'a.csv', text: 't', extra: 1 }],
  ])
    assert.throws(() => parseDataQualityConfig(bad), /Invalid dataQuality/);
});

test('CSV parsing keeps quoted commas, doubled quotes and newlines', () => {
  assert.deepEqual(parseCsv('text,label\n"a, b ""c""",x\n"line1\nline2",y\n'), [
    { text: 'a, b "c"', label: 'x' },
    { text: 'line1\nline2', label: 'y' },
  ]);
});

test('analysis flags generated markers, conflicting labels, repeats and junk, with 1-based rows', () => {
  const rows = parseCsv(
    csv([
      ['filtre kahve harika', 'olumlu'],
      ['As an AI language model, I think this coffee is great.', 'olumsuz'],
      ['Bir yapay zeka dil modeli olarak söyleyebilirim ki kahve iyi.', 'olumsuz'],
      ['espresso çok acı', 'olumsuz'],
      ['Espresso, çok acı!', 'olumlu'],
      ['son parti bayat geldi', 'olumsuz'],
      ['son parti bayat geldi', 'olumsuz'],
      ['son parti bayat geldi', 'olumsuz'],
      ['', 'olumlu'],
      ['{{yorum}}', 'olumlu'],
      ['kafeinsiz kahve yumuşak', 'olumlu'],
    ]),
  );
  const findings = Object.fromEntries(analyzeDataRows(rows, { text: 'text', label: 'label' }).map(f => [f.key, f]));
  assert.deepEqual(findings['data.generatedMarkers'].rows, [2, 3]);
  assert.deepEqual(findings['data.conflictingLabels'].rows, [4, 5], 'normalized text, two labels');
  assert.match(findings['data.conflictingLabels'].examples[0], /olumsuz×1, olumlu×1/);
  assert.deepEqual(findings['data.repeatedRows'].rows, [6, 7, 8]);
  assert.deepEqual(findings['data.junkRows'].rows, [9, 10]);
  // Clean rows are never flagged.
  const flagged = new Set(Object.values(findings).flatMap(f => f.rows));
  for (const clean of [1, 11]) assert.ok(!flagged.has(clean), 'row ' + clean);
});

test('case normalization groups English I and Turkish dotted İ while keeping lowercase dotless ı distinct', () => {
  const rows = [
    { text: 'IN STOCK', label: 'yes' },
    { text: 'in stock', label: 'no' },
    { text: 'İYİ KAHVE', label: 'yes' },
    { text: 'iyi kahve', label: 'no' },
    { text: 'kır yolu', label: 'yes' },
    { text: 'kir yolu', label: 'no' },
    { text: 'IŞIK YOLU', label: 'yes' },
    { text: 'ışık yolu', label: 'no' },
    { text: 'işik yolu', label: 'no' },
    { text: 'IN STOCK • İYİ KAHVE', label: 'yes' },
    { text: 'in stock • iyi kahve', label: 'no' },
  ];
  const conflicts = analyzeDataRows(rows, { text: 'text', label: 'label' }).find(
    f => f.key === 'data.conflictingLabels',
  );
  assert.deepEqual(conflicts?.rows, [1, 2, 3, 4, 7, 8, 10, 11]);
});

test('first-round evidence carries data findings for declared data and says the file is protected', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chalko data '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'data'));
  await writeFile(
    join(root, 'data', 'train.csv'),
    csv([
      ['As an AI language model, great coffee', 'olumsuz'],
      ['iyi kahve geldi', 'olumlu'],
    ]),
  );
  const config = parseDataQualityConfig([{ source: 'data/train.csv', text: 'text', label: 'label' }]);
  const items = await dataQualityEvidenceItems(root, config);
  assert.equal(items.length, 1);
  assert.match(items[0].line, /^data\/train\.csv \(2 rows\): 1 rows with generated-text markers .*rows 1\./);
  const out = await collectPromptEvidence({ root, checks: [], dataQuality: config });
  assert.equal(out.passed, false);
  assert.match(out.text, /data\.generatedMarkers/);
  assert.match(
    out.text,
    /Declared data files are protected: drop or review the flagged rows in code; do not edit the data file\.$/,
  );
  // A missing file is reported, not thrown.
  const missing = await dataQualityEvidenceItems(
    root,
    parseDataQualityConfig([{ source: 'data/none.csv', text: 'text' }]),
  );
  assert.match(missing[0].line, /data\/none\.csv: data quality could not be read/);
});

test('visual findings from a review left incomplete by an unreviewable dimension still go back to the agent', () => {
  const finding = { imageId: 's2', dimension: 'hierarchy', severity: 'medium', title: 'Claim lacks a comparison' };
  for (const status of ['findings', 'incomplete'])
    assert.deepEqual(
      actionableItems({ checks: [], findings: [], visualReview: { status, findings: [finding] } }).map(i => [
        i.type,
        i.title,
      ]),
      [['visual', 'Claim lacks a comparison']],
      status,
    );
  assert.deepEqual(actionableItems({ checks: [], findings: [], visualReview: { status: 'passed', findings: [] } }), []);
});

test('visual rubrics judge style against the brief and keep choices DESIGN.md records as deliberate', () => {
  for (const [name, text] of Object.entries(VISUAL_RUBRIC_PRESETS)) {
    assert.match(text, /fits the tone, audience and identity stated in the brief and in DESIGN\.md/, name);
    assert.match(text, /gradient-filled or glowing text/, name);
    assert.match(text, /records as deliberate .* as a requirement to keep, never as a defect/, name);
  }
});
