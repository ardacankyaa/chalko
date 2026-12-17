// chalko accept: a person marks a review finding as accepted, so the gate stops sending the agent back for it. There is
// deliberately no MCP tool or hook for this: an agent must not be able to accept its own findings.
import { realpath } from 'node:fs/promises';
import { isAcceptable } from '../evaluate/evaluate.mjs';
import { ACCEPTED_RECORD, FINDINGS_RECORD, openProjectState } from '../state/store.mjs';
import { parseCommand } from './args.mjs';

export const help = `Usage: chalko accept [folder] [--id KEY --reason TEXT | --clear]

Without options, lists the open findings from the last gate run and the accepted ones.
Accepting needs an interactive terminal. Only review, visual and security findings can be
accepted; a failing check, an edited validator or a weakened test cannot. Rendered UI limits
are set in ui.thresholds in chalko.config.json instead.

Options:
  --id KEY        Accept the open finding with this key
  --reason TEXT   Why it is acceptable (required with --id)
  --clear         Remove every accepted finding
  -h, --help      Show this help`;

export const options = { id: { type: 'string' }, reason: { type: 'string' }, clear: { type: 'boolean' } };

function list(open, accepted) {
  const lines = [];
  lines.push(open.length ? 'Open findings:' : 'No open findings from the last gate run.');
  for (const finding of open)
    lines.push('  ' + finding.key + '  ' + finding.title + (isAcceptable(finding) ? '' : '  (cannot be accepted)'));
  if (accepted.length) {
    lines.push('', 'Accepted:');
    for (const finding of accepted) lines.push('  ' + finding.key + '  ' + finding.title + ' — ' + finding.reason);
  }
  return lines.join('\n');
}

/**
 * @param {string[]} argv
 * @param {import('./args.mjs').CommandIo} [io]
 */
export async function run(
  argv,
  { print = console.log, cwd, stdin = process.stdin, stdout = process.stdout, env } = {},
) {
  const { values, root: given } = parseCommand(argv, options, { cwd });
  const root = await realpath(given);
  const state = await openProjectState(root, { env });
  const open = (await state.read(FINDINGS_RECORD))?.findings ?? [];
  const accepted = (await state.read(ACCEPTED_RECORD))?.findings ?? [];
  if (!values.id && !values.clear) {
    if (values.reason) throw Error('--reason needs --id');
    print(list(open, accepted));
    return 0;
  }
  if (values.id && values.clear) throw Error('Use --id or --clear, not both');
  // An agent's shell tool has no terminal. This does not stop a determined process that fakes one; it keeps accepting a
  // deliberate act of the person at the keyboard.
  if (!stdin.isTTY || !stdout.isTTY) throw Error('Accepting findings needs an interactive terminal');
  if (values.clear) {
    await state.write(ACCEPTED_RECORD, { schema: 1, findings: [] });
    print('Cleared ' + accepted.length + ' accepted finding(s).');
    return 0;
  }
  const finding = open.find(item => item.key === values.id);
  if (!finding) throw Error('No open finding has the key ' + values.id + '. Run chalko accept to list them.');
  if (!isAcceptable(finding))
    throw Error('This finding cannot be accepted: fix it, or change the check and reinstall the hooks.');
  const reason = (values.reason ?? '').trim();
  if (!reason || reason.length > 500) throw Error('--reason is required, at most 500 characters');
  const next = [
    ...accepted.filter(item => item.key !== finding.key),
    { key: finding.key, kind: finding.kind, title: finding.title, reason, at: new Date().toISOString() },
  ];
  await state.write(ACCEPTED_RECORD, { schema: 1, findings: next });
  print('Accepted ' + finding.key + '.');
  return 0;
}
