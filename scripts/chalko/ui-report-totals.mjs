import { readFile } from 'node:fs/promises';
import { hash } from './evidence.mjs';
import { evaluateWithSelector } from './ui-rendered-findings.mjs';
import { textGeometry } from './ui-text-geometry.mjs';

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_ROWS = 5000;
// Fixed point preserves decimal inputs and sums without binary rounding.
const FRACTION_DIGITS = 6;
const SCALE = 10n ** BigInt(FRACTION_DIGITS);
const SOURCE_DECIMAL = /^(-?)(\d{1,15})(?:\.(\d{1,6}))?$/;
const DISPLAY_DECIMAL = {
  'en-US': /^-?(?:\d{1,19}|\d{1,3}(?:,\d{3}){1,6})(?:\.\d{1,6})?$/,
  'tr-TR': /^-?(?:\d{1,19}|\d{1,3}(?:\.\d{3}){1,6})(?:,\d{1,6})?$/,
};

export function parseReportTotals(raw, routePath, fail) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) fail('reportTotals must list 1-8 checks');
  const ids = new Set();
  return raw.map((entry, i) => {
    const label = 'reportTotals[' + i + ']';
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      Object.keys(entry).some(key => !['id', 'route', 'selector', 'source', 'field', 'locale'].includes(key))
    )
      fail(label + ' must be an object with id, optional route, selector, source, field and optional locale');
    const { id, route = '/', selector, source, field, locale = 'en-US' } = entry;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(id) || ids.has(id))
      fail(label + '.id must be unique and match [a-zA-Z0-9_-]{1,40}');
    ids.add(id);
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 200 || /[\x00-\x1f\x7f]/.test(selector))
      fail(label + '.selector must be a short CSS selector');
    if (
      typeof source !== 'string' ||
      source.length > 200 ||
      !source.endsWith('.json') ||
      source.split('/').some(part => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part))
    )
      fail(label + '.source must be a project-relative JSON path');
    if (typeof field !== 'string' || !/^[\p{L}\p{N}_-]{1,64}$/u.test(field))
      fail(label + '.field must name a JSON row field');
    if (typeof locale !== 'string' || !Object.hasOwn(DISPLAY_DECIMAL, locale))
      fail(label + '.locale must be en-US or tr-TR');
    return { id, route: routePath(route, label + '.route'), selector: selector.trim(), source, field, locale };
  });
}

export function validateReportTargets(checks, routes, fileHashes) {
  for (const { id, route, source } of checks)
    if (!routes?.includes(route)) throw Error('Report total ' + id + ' needs the configured UI route ' + route);
    else if (!Object.hasOwn(fileHashes ?? {}, source))
      throw Error('Report total ' + id + ' needs an inventoried source file: ' + source);
}

function decimal(value, pattern = SOURCE_DECIMAL) {
  const parts = pattern.exec(value);
  if (!parts) return null;
  const [, sign, integer, fraction = ''] = parts;
  const units = BigInt(integer) * SCALE + BigInt(fraction.padEnd(FRACTION_DIGITS, '0'));
  return sign ? -units : units;
}

function printDecimal(units) {
  const amount = units < 0n ? -units : units;
  const fraction = String(amount % SCALE)
    .padStart(FRACTION_DIGITS, '0')
    .replace(/0+$/, '');
  return (units < 0n ? '-' : '') + amount / SCALE + (fraction ? '.' + fraction : '');
}

async function readRows(root, source, resolveStaticFile, sourceHash) {
  try {
    const urlPath = '/' + source.split('/').map(encodeURIComponent).join('/');
    const input = await resolveStaticFile(root, urlPath);
    if (!input?.file || input.size > MAX_SOURCE_BYTES) throw Error('unsafe, unavailable or larger than 256 KiB');
    const bytes = await readFile(input.file);
    if (bytes.length > MAX_SOURCE_BYTES || hash(bytes) !== sourceHash)
      throw Error('changed after repository inventory');
    const rows = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''), (_key, value, context) =>
      typeof value === 'number' && !/^-?\d{1,15}$/.test(context?.source ?? '') ? null : value,
    );
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_ROWS)
      throw Error('expected a JSON array of 1–' + MAX_ROWS + ' rows');
    return { rows, sourceHash };
  } catch (error) {
    return { error: error instanceof SyntaxError ? 'invalid JSON' : error.code ? 'unreadable source' : error.message };
  }
}

export async function prepareReportTotals(root, checks, fileHashes, resolveStaticFile) {
  const sources = new Map();
  const prepared = [];
  for (const check of checks) {
    const { source, field } = check;
    if (!sources.has(source)) sources.set(source, readRows(root, source, resolveStaticFile, fileHashes[source]));
    const { rows, sourceHash, error } = await sources.get(source);
    if (error) {
      prepared.push({ ...check, error });
      continue;
    }
    let units = 0n;
    let errorRow = 0;
    for (const [i, row] of rows.entries()) {
      const value =
        row && typeof row === 'object' && !Array.isArray(row) && Object.hasOwn(row, field) ? row[field] : null;
      const parsed = typeof value === 'string' || Number.isSafeInteger(value) ? decimal(String(value)) : null;
      if (parsed === null) {
        errorRow = i + 1;
        break;
      }
      units += parsed;
    }
    prepared.push(
      errorRow
        ? {
            ...check,
            sourceHash,
            error: 'row ' + errorRow + ' field ' + field + ' must be a safe integer or an exact decimal string',
          }
        : { ...check, sourceHash, rows: rows.length, units },
    );
  }
  return prepared;
}

function readRenderedTotal(_select, { selector, url }, measure) {
  if (location.href !== new URL(url).href) return { error: 'the browser left the declared report route' };
  let elements;
  try {
    elements = document.querySelectorAll(selector);
  } catch {
    return { error: 'invalid CSS selector' };
  }
  if (elements.length !== 1) return { error: 'expected one rendered element, found ' + elements.length };
  const element = elements[0];
  if (element.childElementCount) return { error: 'select the element containing only the numeric text' };
  const nodes = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
  const measurements = nodes.map(node => measure(node));
  const unsupported = measurements.find(geometry => geometry?.unsupported);
  if (unsupported) return { error: 'total text uses unmeasured ' + unsupported.unsupported };
  if (!measurements.length || measurements.some(geometry => !geometry || geometry.clipped > 1))
    return { error: 'total text is hidden or clipped' };
  return { value: (element.innerText ?? '').trim().slice(0, 90) };
}

export async function inspectReportTotals(page, checks, url) {
  const outcomes = [];
  for (const { units, locale, error, ...check } of checks) {
    if (error) {
      outcomes.push({ ...check, passed: false, detail: 'could not verify ' + check.source + ': ' + error });
      continue;
    }
    const expected = printDecimal(units);
    const rendered = await evaluateWithSelector(page, readRenderedTotal, { selector: check.selector, url }, [
      textGeometry,
    ]);
    const displayed = rendered.value;
    const normalized =
      displayed && DISPLAY_DECIMAL[locale].test(displayed)
        ? locale === 'tr-TR'
          ? displayed.replaceAll('.', '').replace(',', '.')
          : displayed.replaceAll(',', '')
        : '';
    const actualUnits = decimal(normalized, /^(-?)(\d{1,19})(?:\.(\d{1,6}))?$/);
    const actual = actualUnits === null ? null : printDecimal(actualUnits);
    const passed = actualUnits === units;
    const detail =
      'expected ' +
      expected +
      ' from ' +
      check.source +
      ' (' +
      check.rows +
      ' rows, field ' +
      check.field +
      '), got ' +
      (rendered.error ?? (actual === null ? 'no plain ' + locale + ' number' : displayed));
    outcomes.push({ ...check, expected, actual, passed, ...(passed ? {} : { detail }) });
  }
  return outcomes;
}
