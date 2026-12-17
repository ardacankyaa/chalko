// Options shared by `chalko gate` (the Stop hook), `chalko install-hooks` and `chalko check` (one run from a terminal or CI).
import { parseArgs } from 'node:util';
import { HARNESSES } from './protocol.mjs';

export const REVIEWERS = Object.freeze(['claude', 'codex']);
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const DEFAULTS = Object.freeze({ maxRounds: 3, maxCalls: 8, maxMinutes: 10 });
const MODEL = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;

/**
 * Options that shape a gate run; install-hooks writes them into the hook command and `chalko check` accepts them too.
 * @type {Readonly<import('node:util').ParseArgsOptionsConfig>}
 */
export const GATE_OPTIONS = Object.freeze({
  agent: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  'visual-agent': { type: 'string' },
  'visual-model': { type: 'string' },
  'visual-effort': { type: 'string' },
  'max-rounds': { type: 'string' },
  'max-calls': { type: 'string' },
  'max-minutes': { type: 'string' },
  'trust-checks': { type: 'boolean' },
  'report-preexisting': { type: 'boolean' },
  'allow-untested': { type: 'boolean' },
});

function count(raw, name, max) {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max)
    throw Error('--' + name + ' must be a whole number from 1 to ' + max);
  return Number(raw);
}

function oneOf(raw, name, allowed) {
  if (raw === undefined) return undefined;
  if (!allowed.includes(raw)) throw Error('--' + name + ' must be one of ' + allowed.join(', '));
  return raw;
}

function model(raw, name) {
  if (raw === undefined) return undefined;
  if (!MODEL.test(raw)) throw Error('Invalid --' + name + ': ' + raw);
  return raw;
}

/**
 * Everything `chalko gate` accepts: the gate options plus what the installed hook adds.
 * @type {Readonly<import('node:util').ParseArgsOptionsConfig>}
 */
export const GATE_COMMAND_OPTIONS = Object.freeze({
  ...GATE_OPTIONS,
  harness: { type: 'string' },
  root: { type: 'string' },
  'prompt-snapshot': { type: 'boolean' },
});

/**
 * @typedef {{ agent: string, model: string | null, effort: string | null }} Reviewer
 * @typedef {object} GateOptions
 * @property {Reviewer | null} reviewer
 * @property {Reviewer | null} visualReviewer
 * @property {number} maxRounds
 * @property {number} maxCalls shared by the source and visual reviews
 * @property {number} maxMinutes
 * @property {boolean} trustChecks
 * @property {boolean} reportPreexisting
 * @property {boolean} requireTests
 */

/**
 * Turns parsed GATE_OPTIONS values into gate options, checking each one.
 * @param {Record<string, any>} values
 * @returns {GateOptions}
 */
export function gateOptionsFrom(values) {
  const reviewer = oneOf(values.agent, 'agent', REVIEWERS) ?? null;
  const visualReviewer = oneOf(values['visual-agent'], 'visual-agent', REVIEWERS) ?? null;
  if (!reviewer && (values.model || values.effort)) throw Error('--model and --effort need --agent');
  if (!visualReviewer && (values['visual-model'] || values['visual-effort']))
    throw Error('--visual-model and --visual-effort need --visual-agent');
  return {
    reviewer: reviewer
      ? { agent: reviewer, model: model(values.model, 'model'), effort: oneOf(values.effort, 'effort', EFFORTS) }
      : null,
    visualReviewer: visualReviewer
      ? {
          agent: visualReviewer,
          model: model(values['visual-model'], 'visual-model'),
          effort: oneOf(values['visual-effort'], 'visual-effort', EFFORTS),
        }
      : null,
    maxRounds: count(values['max-rounds'], 'max-rounds', 10) ?? DEFAULTS.maxRounds,
    maxCalls: count(values['max-calls'], 'max-calls', 40) ?? DEFAULTS.maxCalls,
    maxMinutes: count(values['max-minutes'], 'max-minutes', 60) ?? DEFAULTS.maxMinutes,
    trustChecks: values['trust-checks'] === true,
    reportPreexisting: values['report-preexisting'] === true,
    requireTests: values['allow-untested'] !== true,
  };
}

/**
 * Parses the arguments of `chalko gate`. Unknown options and stray positionals are errors, so a typo never silently widens what
 * the gate trusts.
 * @param {string[]} argv
 * @param {{ requireHarness?: boolean }} [settings]
 * @returns {{ harness: string | null, root: string | null, promptSnapshot: boolean, options: GateOptions }}
 */
export function parseGateOptions(argv, { requireHarness = true } = {}) {
  /** @type {{ values: Record<string, any>, positionals: string[] }} */
  const { values, positionals } = parseArgs({
    args: argv,
    options: GATE_COMMAND_OPTIONS,
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length) throw Error('Unexpected argument: ' + positionals[0]);
  const harness = values.harness;
  if (requireHarness && !harness) throw Error('--harness is required (' + HARNESSES.join(', ') + ')');
  if (harness !== undefined && !HARNESSES.includes(harness))
    throw Error('--harness must be one of ' + HARNESSES.join(', '));
  return {
    harness: harness ?? null,
    root: values.root ?? null,
    promptSnapshot: values['prompt-snapshot'] === true,
    options: gateOptionsFrom(values),
  };
}

/**
 * Antigravity hooks run through PowerShell, where quoting arbitrary arguments is fragile, so installed hooks pass them as one
 * base64url JSON token after --args. This expands that token in place.
 */
export function expandEncodedArgs(argv) {
  const at = argv.indexOf('--args');
  if (at < 0) return argv;
  if (argv.indexOf('--args', at + 1) >= 0) throw Error('--args may appear once');
  const token = argv[at + 1];
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,16384}$/.test(token)) throw Error('Invalid --args token');
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw Error('Invalid --args token');
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length > 200 ||
    decoded.some(value => typeof value !== 'string' || value.length > 4096 || value === '--args')
  )
    throw Error('Invalid --args token');
  return [...argv.slice(0, at), ...decoded, ...argv.slice(at + 2)];
}
