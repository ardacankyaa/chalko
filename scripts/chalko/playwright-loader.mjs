/** Loads Playwright's chromium for the runtime UI check and the panel's browser inspector. Playwright is an optional dependency:
 * when it cannot be resolved the caller gets one coded, actionable error instead of a bare MODULE_NOT_FOUND. */
import { createRequire } from 'node:module';
export const PLAYWRIGHT_MISSING = 'CHALKO_PLAYWRIGHT_MISSING';
const missing = (specifier, detail, cause) =>
  Object.assign(
    Error(
      'Playwright is not installed for CHALKO (' +
        detail +
        ' for ' +
        JSON.stringify(specifier) +
        '). Install the optional dependency with `npm install playwright` where CHALKO is installed, or set CHALKO_PLAYWRIGHT_PATH to an installed playwright package. Rendered UI checks and visual review are unavailable until then.',
      cause ? { cause } : {},
    ),
    { code: PLAYWRIGHT_MISSING, specifier },
  );
/** Returns playwright's chromium launcher. CHALKO_PLAYWRIGHT_PATH (a module path or name) overrides the 'playwright' package. */
export function loadChromium({ env = process.env, require = createRequire(import.meta.url) } = {}) {
  const specifier = env.CHALKO_PLAYWRIGHT_PATH || 'playwright';
  let module;
  try {
    module = require(specifier);
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND')
      throw missing(specifier, 'cannot be resolved', error);
    throw error;
  }
  if (!module?.chromium || typeof module.chromium.launch !== 'function')
    throw missing(specifier, 'the module exports no chromium launcher');
  return module.chromium;
}
