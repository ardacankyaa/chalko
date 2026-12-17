// Rendered values bound to the project's data: a total, a count or a single value on a page must equal what the data file says.
// The file is a validator input, so an agent cannot make a wrong total pass by editing the data to match it.
//
//   { id, route = '/', selector, source, at = '', aggregate, field, locale = 'en-US' }
//
// source is a JSON file in the project and at a JSON pointer into it (RFC 6901). aggregate is one of:
//   sum, min, max   over field of each object in the array at `at`
//   count           the length of the array at `at`
//   value           the number or text at `at`
// Numbers are compared exactly as decimals: JSON numbers are read from their source text and numeric strings are accepted, so
// 0.1 + 0.2 is 0.3. The page must show the number in the locale's own format; a currency sign or unit around it is allowed.
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { identifier, onlyKeys, routePath, uiError } from './values.mjs';

export const MAX_ASSERTIONS = 16;
const MAX_SOURCE_BYTES = 256 * 1024;
const FRACTION_DIGITS = 12;
const SCALE = 10n ** BigInt(FRACTION_DIGITS);
export const AGGREGATES = Object.freeze(['sum', 'min', 'max', 'count', 'value']);
const DECIMAL = /^(-?)(\d{1,30})(?:\.(\d{1,12}))?$/;

/** A JSON number kept as its source text, so no binary rounding happens before the comparison. */
class Exact {
  constructor(text) {
    this.text = text;
  }
}

function validLocale(value) {
  try {
    return typeof value === 'string' && Intl.NumberFormat.supportedLocalesOf([value]).length === 1;
  } catch {
    return false;
  }
}

function sourcePath(value, label) {
  if (
    typeof value !== 'string' ||
    !value.endsWith('.json') ||
    value.length > 240 ||
    isAbsolute(value) ||
    /^[a-z]:/i.test(value) ||
    /[\0\\]/.test(value) ||
    value.split('/').some(part => !part || part === '.' || part === '..')
  )
    throw uiError(label + ' must be a project-relative path to a .json file');
  return value;
}

export function parseAssertions(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_ASSERTIONS)
    throw uiError('assertions must list 1-' + MAX_ASSERTIONS + ' entries');
  const ids = new Set();
  return raw.map((entry, index) => {
    const label = 'assertions[' + index + ']';
    onlyKeys(entry, ['id', 'route', 'selector', 'source', 'at', 'aggregate', 'field', 'locale'], label);
    const id = identifier(entry.id, label + '.id');
    if (ids.has(id)) throw uiError(label + '.id ' + id + ' is used twice');
    ids.add(id);
    const { selector, at = '', aggregate, field, locale = 'en-US' } = entry;
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 200 || /[\x00-\x1f\x7f]/.test(selector))
      throw uiError(label + '.selector must be a short CSS selector');
    if (typeof at !== 'string' || (at && !at.startsWith('/')) || at.length > 200)
      throw uiError(label + '.at must be a JSON pointer such as /orders');
    if (!AGGREGATES.includes(aggregate)) throw uiError(label + '.aggregate must be one of ' + AGGREGATES.join(', '));
    const needsField = ['sum', 'min', 'max'].includes(aggregate);
    if (needsField ? typeof field !== 'string' || !field || field.length > 64 : field !== undefined)
      throw uiError(
        label + '.field ' + (needsField ? 'must name the field to ' + aggregate : 'is only for sum, min and max'),
      );
    if (!validLocale(locale)) throw uiError(label + '.locale must be a locale this Node knows, such as en-US or tr-TR');
    return {
      id,
      route: routePath(entry.route ?? '/', label + '.route'),
      selector: selector.trim(),
      source: sourcePath(entry.source, label + '.source'),
      at,
      aggregate,
      ...(needsField ? { field } : {}),
      locale,
    };
  });
}

function toUnits(text) {
  const parts = DECIMAL.exec(text);
  if (!parts) return null;
  const [, sign, whole, fraction = ''] = parts;
  const units = BigInt(whole) * SCALE + BigInt(fraction.padEnd(FRACTION_DIGITS, '0'));
  return sign ? -units : units;
}

export function printUnits(units) {
  const size = units < 0n ? -units : units;
  const fraction = String(size % SCALE)
    .padStart(FRACTION_DIGITS, '0')
    .replace(/0+$/, '');
  return (units < 0n ? '-' : '') + size / SCALE + (fraction ? '.' + fraction : '');
}

const numberOf = value =>
  value instanceof Exact ? toUnits(value.text) : typeof value === 'string' ? toUnits(value.trim()) : null;

function pointer(document, path) {
  let node = document;
  for (const raw of path ? path.slice(1).split('/') : []) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(node) && /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < node.length) node = node[Number(key)];
    else if (node && typeof node === 'object' && !Array.isArray(node) && Object.hasOwn(node, key)) node = node[key];
    else throw Error('nothing at ' + path);
  }
  return node;
}

/** The expected value of one assertion: { units } for a number, { text } for text, or { error }. */
export function expectedValue(document, { at, aggregate, field }) {
  let node;
  try {
    node = pointer(document, at);
  } catch (error) {
    return { error: error.message };
  }
  const where = at || 'the top level';
  if (aggregate === 'value') {
    if (typeof node === 'string') return { text: node.trim().replace(/\s+/g, ' ') };
    const units = numberOf(node);
    return units === null ? { error: where + ' holds no number or text' } : { units };
  }
  if (!Array.isArray(node)) return { error: where + ' is not an array' };
  if (aggregate === 'count') return { units: BigInt(node.length) * SCALE };
  if (!node.length) return aggregate === 'sum' ? { units: 0n } : { error: where + ' is empty' };
  let result = null;
  for (const [index, row] of node.entries()) {
    const value =
      row && typeof row === 'object' && !Array.isArray(row) && Object.hasOwn(row, field) ? numberOf(row[field]) : null;
    if (value === null) return { error: 'row ' + (index + 1) + ' has no exact number in ' + field };
    result =
      result === null
        ? value
        : aggregate === 'sum'
          ? result + value
          : aggregate === 'min'
            ? value < result
              ? value
              : result
            : value > result
              ? value
              : result;
  }
  return { units: result };
}

/** Reads and parses an assertion's source. The path must be a regular file inside root: not a link, not a junction. */
export async function readSource(root, source) {
  const path = join(root, ...source.split('/'));
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile()) throw Error(source + ' is missing or not a regular file');
  if (info.size > MAX_SOURCE_BYTES) throw Error(source + ' is larger than 256 KiB');
  const real = await realpath(path);
  const inside = relative(await realpath(root), real);
  if (real !== path || !inside || isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep))
    throw Error(source + ' resolves through a link');
  const text = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
  try {
    // Node passes the source text of each value as a third reviver argument, which the bundled JSON.parse type does not declare yet.
    const exact = (_key, value, context) => (typeof value === 'number' ? new Exact(context.source) : value);
    return JSON.parse(text, /** @type {any} */ (exact));
  } catch {
    throw Error(source + ' is not valid JSON');
  }
}

/** Reads a displayed number in the locale's format, or returns null. Sign, currency or unit text may surround the digits. */
export function displayedUnits(text, locale) {
  const format = new Intl.NumberFormat(locale, { numberingSystem: 'latn' });
  const parts = format.formatToParts(-1234567.5);
  const group = parts.find(part => part.type === 'group')?.value ?? '';
  const decimal = parts.find(part => part.type === 'decimal')?.value ?? '.';
  const shown = String(text).trim();
  const first = shown.search(/\d/);
  if (first < 0) return null;
  const last = shown.search(/\d\D*$/);
  const before = shown.slice(0, first);
  const after = shown.slice(last + 1);
  // Accounting parentheses would read as a positive number.
  if (/[()]/.test(before + after)) return null;
  const negative = /[-\u2212]/.test(before);
  const spaces = /^[\s\u00a0\u202f]$/.test(group);
  let core = shown.slice(first, last + 1);
  if (spaces) core = core.replace(/[ \u00a0\u202f]/g, group);
  const [whole, fraction, extra] = core.split(decimal);
  if (extra !== undefined || (fraction !== undefined && !/^\d+$/.test(fraction))) return null;
  const digits = group ? whole.split(group).join('') : whole;
  if (!/^\d+$/.test(digits)) return null;
  // Grouping must be the locale's own (1,234,567 in en-US, 12,34,567 in en-IN), or absent.
  if (digits !== whole) {
    const expected = new Intl.NumberFormat(locale, { numberingSystem: 'latn', maximumFractionDigits: 0 }).format(
      BigInt(digits),
    );
    const normalized = spaces ? expected.replace(/[ \u00a0\u202f]/g, group) : expected;
    if (normalized !== whole) return null;
  }
  return toUnits((negative ? '-' : '') + digits + (fraction === undefined ? '' : '.' + fraction));
}

/** Runs in the page: the text of the one element the selector names, if it is rendered. */
export function renderedText(selector) {
  let elements;
  try {
    elements = document.querySelectorAll(selector);
  } catch {
    return { error: 'invalid CSS selector' };
  }
  if (elements.length !== 1) return { error: 'expected one element for ' + selector + ', found ' + elements.length };
  const element = elements[0];
  const box = element.getBoundingClientRect();
  if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || box.width < 1 || box.height < 1)
    return { error: selector + ' is not visible' };
  return { text: (element.innerText ?? '').trim().replace(/\s+/g, ' ').slice(0, 200) };
}

/** Compares one assertion with the page. Returns null when it holds, else the problem detail. */
export function compare(assertion, expected, rendered) {
  if (expected.error) return 'could not read the expected value from ' + assertion.source + ': ' + expected.error;
  const want = expected.text ?? printUnits(expected.units);
  if (rendered.error) return 'expected ' + want + ', but ' + rendered.error;
  if (expected.text !== undefined)
    return rendered.text === expected.text ? null : 'expected "' + want + '", got "' + rendered.text + '"';
  const shown = displayedUnits(rendered.text, assertion.locale);
  if (shown === expected.units) return null;
  return (
    'expected ' +
    want +
    ' (' +
    assertion.aggregate +
    (assertion.field ? ' of ' + assertion.field : '') +
    ' in ' +
    assertion.source +
    (assertion.at ? assertion.at : '') +
    '), got ' +
    (shown === null ? '"' + rendered.text + '", not a ' + assertion.locale + ' number' : printUnits(shown))
  );
}
