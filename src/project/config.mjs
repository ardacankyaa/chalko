// chalko.config.json, read once per evaluation. Each part of Chalko validates the keys it owns; this only checks that the file
// is a JSON object.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONFIG_FILE } from '../state/config-pin.mjs';

/** The parsed config, or {} when the project has none. Throws when the file is unreadable or not a JSON object. */
export async function readConfig(root) {
  let text;
  try {
    text = await readFile(join(root, CONFIG_FILE), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw Error(CONFIG_FILE + ' is unreadable (' + (error.code ?? error.message) + ')');
  }
  let config;
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw Error(CONFIG_FILE + ' is not valid JSON (' + error.message + ')');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw Error(CONFIG_FILE + ' must hold a JSON object');
  return config;
}
