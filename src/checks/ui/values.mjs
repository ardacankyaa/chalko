// Value rules shared by the parts of the ui config: routes, viewports and local origins. Errors name the key, so a person can fix
// chalko.config.json from the message alone.

export const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

export function uiError(message) {
  return Error('Invalid ui config in chalko.config.json: ' + message);
}

/** Throws unless value is an object whose keys are all in allowed. */
export function onlyKeys(value, allowed, label) {
  if (!isObject(value)) throw uiError(label + ' must be an object');
  const extra = Object.keys(value).find(key => !allowed.includes(key));
  if (extra !== undefined) throw uiError('unknown key ' + label + '.' + extra);
}

export function routePath(value, label) {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.length > 512 ||
    /[\0\s\\]/.test(value)
  )
    throw uiError(label + ' must be a path starting with /');
  return value;
}

export function viewport(value, label) {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(n => Number.isInteger(n) && n >= 200 && n <= 4000))
    throw uiError(label + ' must be a [width, height] pair of 200-4000 px');
  return [...value];
}

export function argv(value, label) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 40 ||
    !value.every(word => typeof word === 'string' && word && word.length < 4096 && !word.includes('\0'))
  )
    throw uiError(label + ' must be a nonempty argv array');
  return [...value];
}

export function identifier(value, label, max = 40) {
  if (typeof value !== 'string' || !new RegExp('^[a-zA-Z0-9_-]{1,' + max + '}$').test(value))
    throw uiError(label + ' must match [a-zA-Z0-9_-]{1,' + max + '}');
  return value;
}

/** A loopback http(s) URL with an explicit port, so the check never reaches past the machine it runs on. */
export function loopbackUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw uiError(label + ' must be an absolute http URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !LOOPBACK.has(url.hostname) ||
    url.username ||
    url.password ||
    !url.port
  )
    throw uiError(label + ' must be http(s)://127.0.0.1, localhost or [::1] with an explicit port');
  return url;
}
