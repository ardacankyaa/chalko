// One-time move of data saved under earlier product names into the CHALKO namespace.
const LEGACY_PREFIXES = ['vyrun.', 'revunio.', 'harnesshub.'];

export function migrateLegacyStorage(storage) {
  const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
  for (const prefix of LEGACY_PREFIXES)
    for (const key of keys)
      if (key?.startsWith(prefix)) {
        const target = 'chalko.' + key.slice(prefix.length);
        try {
          if (storage.getItem(target) === null) storage.setItem(target, storage.getItem(key));
        } catch {
          // One key that cannot be copied must not stop the others.
        }
      }
}
