import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyRequestProfile } from '../scripts/chalko/quota-profile.mjs';
test('legacy profile parsing extracts only literal request fields, never command permissions', () => {
  assert.deepEqual(
    legacyRequestProfile(
      ['claude', '--model', 'opus-model', '--effort', 'medium', '--dangerously-skip-permissions'],
      'claude',
    ),
    { model: 'opus-model', effort: 'medium', tier: 'unknown' },
  );
  assert.deepEqual(
    legacyRequestProfile(
      [
        'C:\\tools\\codex.exe',
        'exec',
        '--model',
        'gpt-model',
        '-c',
        'model_reasoning_effort="high"',
        '--config',
        'sandbox_mode="danger-full-access"',
      ],
      'codex',
    ),
    { model: 'gpt-model', effort: 'high', tier: 'unknown' },
  );
  assert.deepEqual(legacyRequestProfile(['claude', '-p', '--tools', ''], 'claude'), {
    model: undefined,
    effort: undefined,
    tier: 'unknown',
  });
});
test('ambiguous, unsupported or malformed profile forms are not guessed into defaults', () => {
  for (const [adapter, command] of [
    ['claude', ['claude', '--model', 'first', '--model', 'second']],
    ['claude', ['claude', '--effort', 'medium', '--effort', 'high']],
    ['claude', ['claude', '--model=other']],
    ['claude', ['claude', '-m', 'other']],
    ['claude', ['claude', '--effort=high']],
    ['claude', ['claude', '--model', '--other']],
    ['codex', ['codex', '--config', 'model_reasoning_effort=high']],
    ['codex', ['codex', '--config=model_reasoning_effort="medium"']],
    ['claude', ['not-claude', '--model', 'first']],
    ['codex', ['claude', '--model', 'other']],
  ])
    assert.equal(legacyRequestProfile(command, adapter), null);
  assert.equal(legacyRequestProfile(['claude', '--model', 'bad\nmodel'], 'claude'), null);
});
