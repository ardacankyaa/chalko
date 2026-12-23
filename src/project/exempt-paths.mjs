// The paths a person exempts from a rule in chalko.config.json, as globs. The install pins the config and it is a validator, so an
// agent cannot exempt a path unseen.
const MAX_EXEMPT = 100;
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** An exempt glob → RegExp: `**\/` any directories, `**` anything, `*` within one segment, `?` one character. */
export const exemptPattern = glob =>
  new RegExp(
    '^' +
      glob
        .split(/(\*\*\/|\*\*|\*|\?)/)
        .map(p =>
          p === '**/' ? '(?:.*/)?' : p === '**' ? '.*' : p === '*' ? '[^/]*' : p === '?' ? '[^/]' : escapeRegExp(p),
        )
        .join('') +
      '$',
  );

/**
 * The patterns of a config value whose only key is exempt. Throws on a malformed one, so a rule is never quietly turned off.
 * @param {any} settings
 * @param {string} key the config key, named in the error
 * @param {string} source the config file, named in the error
 * @returns {RegExp[]}
 */
export function exemptPaths(settings, key, source) {
  if (
    !settings ||
    typeof settings !== 'object' ||
    Array.isArray(settings) ||
    Object.keys(settings).some(name => name !== 'exempt')
  )
    throw Error(key + ' in ' + source + ' must be an object whose only key is exempt');
  const list = settings.exempt;
  if (list === undefined) return [];
  if (
    !Array.isArray(list) ||
    list.length > MAX_EXEMPT ||
    list.some(glob => typeof glob !== 'string' || !glob || glob.length > 200 || glob.includes('\0'))
  )
    throw Error(key + '.exempt in ' + source + ' must be an array of at most ' + MAX_EXEMPT + ' path globs');
  return list.map(exemptPattern);
}
