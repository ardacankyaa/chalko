import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { messages, t, normalizeLanguage } from '../src/i18n.mjs';
test('English is the fallback, Turkish is an explicit option', () => {
  assert.equal(normalizeLanguage(undefined), 'en');
  assert.equal(normalizeLanguage('de'), 'en');
  assert.equal(normalizeLanguage('tr'), 'tr');
  assert.equal(t('action.run'), 'Run demo');
  assert.equal(t('action.run', 'tr'), 'Demoyu çalıştır');
});
test('interpolation and both locale dictionaries have complete matching keys', () => {
  assert.deepEqual(Object.keys(messages.en).sort(), Object.keys(messages.tr).sort());
  assert.ok(Object.keys(messages.en).length > 80);
  assert.equal(t('run.pass', 'en', { pass: 3 }), 'Pass 3');
  assert.equal(t('run.pass', 'tr', { pass: 3 }), 'Tur 3');
});

test('every translation key the panel references exists in English and Turkish', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const script = ['app.mjs', 'verification-view.mjs', 'local-connection.mjs']
    .map(file => readFileSync(new URL('../web/' + file, import.meta.url), 'utf8'))
    .join('\n');
  const keys = new Set();
  for (const match of html.matchAll(/data-i18n(?:-label|-placeholder|-group)?="([^"]+)"/g)) keys.add(match[1]);
  // Any quoted, full key-shaped literal in a known namespace counts, wherever it appears (ternaries, maps, calls).
  // Prefixes built by concatenation end in a dot and are not full keys; file names are not keys.
  const namespaces = new Set(Object.keys(messages.en).map(key => key.split('.')[0]));
  for (const match of script.matchAll(/'([a-z][A-Za-z]*(?:\.[A-Za-z0-9_]+)+)'/g)) {
    const key = match[1];
    if (/\.(mjs|js|json|html|css|svg)$/.test(key)) continue;
    if (namespaces.has(key.split('.')[0])) keys.add(key);
  }
  assert.ok(keys.size > 100, 'The scan found the panel keys.');
  const missing = [...keys].filter(key => !(key in messages.en) || !(key in messages.tr));
  assert.deepEqual(missing, []);
});
