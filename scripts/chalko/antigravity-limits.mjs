import path from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { runCommand } from './process.mjs';
export const ANTIGRAVITY_METADATA_VERSIONS = Object.freeze(['1.4.7', '1.5.3']);
const ZERO_FIELDS = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'];
const SOURCE = 'native-cli-readonly-usage';
const unknown = reason => ({
  kind: 'unknown',
  reason,
  retryAt: null,
  scope: 'unattributed',
  ordinaryUsageAllowed: null,
  automaticRecoveryVerified: false,
});
const text = (v, n) => typeof v === 'string' && v.length <= n;
const keys = (o, allowed) =>
  o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => allowed.includes(k));
function noInference(p) {
  return (
    p &&
    p.status === 'SUCCESS' &&
    p.conversation_id === '' &&
    p.num_turns === 0 &&
    keys(p.usage, ZERO_FIELDS) &&
    ZERO_FIELDS.every(k => p.usage[k] === 0)
  );
}
function dataFor(p, name) {
  if (
    !noInference(p) ||
    !text(p.response, 256 * 1024) ||
    p.command?.name !== name ||
    !p.command.data ||
    typeof p.command.data !== 'object'
  )
    throw Error('Invalid read-only metadata envelope');
  return p.command.data;
}
function canonicalReset(value) {
  const calendar = value.slice(0, 10),
    hour = Number(value.slice(11, 13));
  if (hour > 23 || new Date(calendar + 'T00:00:00.000Z').toISOString().slice(0, 10) !== calendar)
    throw Error('Invalid reset calendar');
  return new Date(value).toISOString();
}
function groupsFor(p) {
  const data = dataFor(p, 'usage');
  if (
    !keys(data, ['description', 'groups']) ||
    !Array.isArray(data.groups) ||
    !data.groups.length ||
    data.groups.length > 20
  )
    throw Error('Invalid quota groups');
  const seen = new Set();
  let count = 0;
  return data.groups.map(g => {
    if (
      !keys(g, ['name', 'description', 'buckets']) ||
      !text(g.name, 200) ||
      !Array.isArray(g.buckets) ||
      !g.buckets.length ||
      g.buckets.length > 64
    )
      throw Error('Invalid quota group');
    return {
      name: g.name,
      buckets: g.buckets.map(b => {
        if (
          ++count > 256 ||
          !keys(b, ['id', 'name', 'window', 'remaining_fraction', 'reset_time', 'description']) ||
          (b.description !== undefined && !text(b.description, 500)) ||
          !text(b.id, 100) ||
          !b.id ||
          seen.has(b.id) ||
          !text(b.name, 200) ||
          !text(b.window, 40) ||
          !Number.isFinite(b.remaining_fraction) ||
          b.remaining_fraction < 0 ||
          b.remaining_fraction > 1 ||
          !text(b.reset_time, 50) ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(b.reset_time) ||
          !Number.isFinite(Date.parse(b.reset_time))
        )
          throw Error('Invalid or duplicate quota window');
        seen.add(b.id);
        return {
          id: b.id,
          name: b.name,
          window: b.window,
          remainingFraction: b.remaining_fraction,
          resetAt: canonicalReset(b.reset_time),
        };
      }),
    };
  });
}
function familyFor(model) {
  if (/^(?:claude-(?:opus|sonnet)-5-5-(?:low|medium|high)|gpt-oss-120b-medium)$/.test(model ?? ''))
    return { family: 'claude-and-gpt', ids: ['3p-weekly', '3p-5h'] };
  if (
    /^(?:gemini-3\.8-flash-(?:low|medium|high)|gemini-4-(?:neon|hydrogen)-(?:low|medium|high|xhigh))$/.test(model ?? '')
  )
    return { family: 'gemini', ids: ['gemini-weekly', 'gemini-5h'] };
  return null;
}
/** Observational native quota windows only. This is not permission, billing
 * authorization, isolated agent execution or a natural-reset recovery trial. */
export function classifyAntigravityLimits(payload, { model, now = Date.now() } = {}) {
  try {
    const groups = groupsFor(payload),
      family = familyFor(model);
    if (!family) return unknown('model_bucket_attribution_unavailable');
    if (!Number.isSafeInteger(now) || now < 0) throw Error('Invalid observation time');
    const matched = groups.filter(g => g.buckets.some(b => family.ids.includes(b.id)));
    if (
      matched.length !== 1 ||
      matched[0].buckets.length !== family.ids.length ||
      !family.ids.every(id => matched[0].buckets.some(b => b.id === id))
    )
      return unknown('quota_bucket_set_changed');
    const buckets = family.ids.map(id => matched[0].buckets.find(b => b.id === id));
    if (
      buckets.some(
        b =>
          b.window !== (b.id.endsWith('-weekly') ? 'weekly' : '5h') ||
          Date.parse(b.resetAt) <= now ||
          Date.parse(b.resetAt) - now > 366 * 86400000,
      )
    )
      return unknown('stale_or_invalid_reset_metadata');
    const blocked = buckets.filter(b => b.remainingFraction === 0);
    return {
      kind: blocked.length ? 'quota' : 'ready',
      reason: blocked.length ? 'native_shared_windows_exhausted' : 'native_shared_windows_available',
      retryAt: blocked.length
        ? blocked
            .map(b => b.resetAt)
            .sort()
            .at(-1)
        : null,
      scope: 'shared-model-family',
      family: family.family,
      bucketIds: family.ids,
      ordinaryUsageAllowed: null,
      automaticRecoveryVerified: false,
      source: SOURCE,
    };
  } catch {
    return unknown('invalid_native_quota_metadata');
  }
}
export async function probeAntigravityLimits(
  { root, model, timeoutMs = 30000, executable } = {},
  { execute = runCommand, now = Date.now } = {},
) {
  const result = {
    providerInvoked: false,
    classification: unknown('not_observed'),
    snapshot: null,
    version: null,
    source: SOURCE,
  };
  try {
    if (
      typeof root !== 'string' ||
      !path.isAbsolute(root) ||
      /[\0\r\n]/.test(root) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 60000 ||
      (model !== undefined && (!text(model, 128) || !model)) ||
      (executable !== undefined &&
        (typeof executable !== 'string' || !path.isAbsolute(executable) || /[\0\r\n]/.test(executable)))
    )
      throw Error('Invalid metadata options');
    const installed =
      process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
        : path.join(homedir(), '.local', 'bin', 'agy');
    const program = executable ?? (existsSync(installed) ? installed : 'agy'),
      deadline = Date.now() + timeoutMs;
    const call = async (args, timeoutCapMs = 10000) => {
      const left = deadline - Date.now();
      if (left < 1) throw Error('Metadata deadline');
      return execute({
        command: [program, ...args],
        cwd: root,
        timeoutMs: Math.min(timeoutCapMs, left),
        maxOutputBytes: args.includes('--version') ? 4096 : 256 * 1024,
      });
    };
    const version = await call(['--version']);
    if (version.status !== 'passed') throw Error('Version unavailable');
    result.version = version.output.trim();
    if (!ANTIGRAVITY_METADATA_VERSIONS.includes(result.version))
      return { ...result, classification: unknown('metadata_version_unqualified') };
    const metadata = async command => {
      const directUsage = result.version === '1.5.3' && command === 'usage';
      const before = Date.now(),
        left = deadline - before;
      if (left < 1) throw Error('Metadata deadline');
      const runnerCap = directUsage ? 35000 : 10000;
      if (directUsage && left < 1000) throw Error('Metadata deadline');
      if (command === 'usage') result.providerInvoked = null;
      const printSeconds = directUsage
        ? Math.min(30, Math.max(1, Math.floor((Math.min(runnerCap, left) - 1000) / 1000)))
        : 10;
      const r = await call(
        ['--print', '/' + command, '--output-format', 'json', '--print-timeout', `${printSeconds}s`],
        runnerCap,
      );
      let p;
      try {
        p = JSON.parse(r.output);
      } catch {
        result.providerInvoked = null;
        throw Error('Invalid metadata JSON');
      }
      if (!noInference(p)) {
        result.providerInvoked = Number.isSafeInteger(p?.num_turns) && p.num_turns > 0 ? true : null;
        throw Error('Unexpected agent turn or unknown usage');
      }
      if (command === 'usage') result.providerInvoked = false;
      if (r.status !== 'passed') throw Error('Metadata process failed');
      return p;
    };
    if (result.version !== '1.5.3') {
      const help = dataFor(await metadata('help'), 'help');
      if (!Array.isArray(help.commands) || help.commands.length > 200 || !help.commands.some(c => c?.name === 'usage'))
        return { ...result, classification: unknown('readonly_usage_builtin_unavailable') };
    }
    const payload = await metadata('usage'),
      groups = groupsFor(payload);
    const after = await call(['--version']);
    if (after.status !== 'passed' || after.output.trim() !== result.version)
      return { ...result, classification: unknown('native_version_changed_during_probe') };
    const observedAt = new Date(now()).toISOString();
    return {
      ...result,
      snapshot: {
        schema: 1,
        observedAt,
        version: result.version,
        source: SOURCE,
        groups,
        rawHash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
        scope: 'Fresh vendor-reported shared quota windows; no backend model identity or automatic execution grant.',
      },
      classification: classifyAntigravityLimits(payload, { model, now: now() }),
    };
  } catch {
    return { ...result, classification: unknown('native_quota_metadata_unavailable') };
  }
}
