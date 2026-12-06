import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const POLICY_FILES = Object.freeze(['chalko.config.json', 'vyrun.config.json']);

/** Read the current project policy, with legacy filename support. */
export async function readPolicyFile(root) {
  for (const file of POLICY_FILES) {
    try {
      return { file, text: await readFile(join(root, file), 'utf8') };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}
