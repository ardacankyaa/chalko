import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateLegacyStorage } from '../web/legacy-storage.mjs';

function memoryStorage(entries) {
  const map = new Map(Object.entries(entries));
  return {
    get length() {
      return map.size;
    },
    key: i => [...map.keys()][i] ?? null,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    entries: () => Object.fromEntries(map),
  };
}

test('panel data saved under the VYRUN prefix moves to CHALKO without replacing newer data', () => {
  const storage = memoryStorage({
    'vyrun.run': 'old run',
    'vyrun.locale': 'tr',
    'chalko.locale': 'en',
    'other.key': 'kept',
  });
  migrateLegacyStorage(storage);
  assert.deepEqual(storage.entries(), {
    'vyrun.run': 'old run',
    'vyrun.locale': 'tr',
    'chalko.locale': 'en',
    'other.key': 'kept',
    'chalko.run': 'old run',
  });
});

test('the VYRUN prefix wins over older product prefixes for the same key', () => {
  const storage = memoryStorage({ 'revunio.run': 'oldest', 'vyrun.run': 'newer' });
  migrateLegacyStorage(storage);
  assert.equal(storage.getItem('chalko.run'), 'newer');
});
