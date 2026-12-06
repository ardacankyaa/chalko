import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAUDE_VERIFIED_EVIDENCE,
  CODEX_LAUNCHER_ALIVE_EVIDENCE,
  evaluateAdapterContract,
} from '../src/adapter-contract.mjs';

const LEAK = /worktree|artifacts[\\/]|g08|matched-|20261\d|Order Desk|C:\\|\\Users\\/i;

test('shipped evidence records carry no developer paths or internal run codes', () => {
  for (const evidence of [CLAUDE_VERIFIED_EVIDENCE, CODEX_LAUNCHER_ALIVE_EVIDENCE])
    assert.doesNotMatch(JSON.stringify(evidence), LEAK);
  for (const key of ['seriesId', 'runs', 'path', 'planId', 'fixtureId']) {
    assert.equal(key in CLAUDE_VERIFIED_EVIDENCE, false);
    assert.equal(key in CODEX_LAUNCHER_ALIVE_EVIDENCE, false);
  }
  assert.match(CLAUDE_VERIFIED_EVIDENCE.scope, /one fixed web-app task/i);
  assert.match(CODEX_LAUNCHER_ALIVE_EVIDENCE.scope, /Does not prove independent detached operation/);
});

test('contract notes stay free of internal codes for verified and unverified profiles', () => {
  const pinned = evaluateAdapterContract({ adapter: 'claude', ...CLAUDE_VERIFIED_EVIDENCE });
  const codex = evaluateAdapterContract({ adapter: 'codex', ...CODEX_LAUNCHER_ALIVE_EVIDENCE });
  for (const contract of [pinned, codex, evaluateAdapterContract({ adapter: 'claude' })])
    assert.doesNotMatch(JSON.stringify(contract), LEAK);
  assert.match(pinned.qualificationNote, /^Matches the verified profile: Claude Code 2\.1\.325 with claude-sonnet-5-5/);
  assert.match(pinned.capabilities.sourceReview.note, /one fixed web-app task only/);
});

test('an undetected Claude client version is reported as not detected, not as a mismatch or a synthetic client', () => {
  const contract = evaluateAdapterContract({ adapter: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
  assert.ok(contract.statusBadges.includes('protocol_synthetic'));
  assert.ok(!contract.statusBadges.includes('native_verified'));
  assert.equal(contract.verifiedEvidence, null);
  assert.match(contract.qualificationNote, /client version not detected/);
  assert.doesNotMatch(contract.qualificationNote.split('. Live')[0], /model|effort/);
  assert.match(
    contract.qualificationNote,
    /Live verification covers only Claude Code 2\.1\.325 with claude-sonnet-5-5/,
  );
});

test('unset model and effort and a different version are each named', () => {
  const none = evaluateAdapterContract({ adapter: 'claude' }).qualificationNote;
  assert.match(none, /client version not detected; model not selected; effort not selected/);
  const other = evaluateAdapterContract({
    adapter: 'claude',
    clientVersion: 'Claude Code 2.1.300',
    model: 'claude-opus-5-5',
    effort: 'medium',
    platform: 'linux',
  }).qualificationNote;
  assert.match(other, /client version 2\.1\.300 differs from 2\.1\.325/);
  assert.match(other, /model claude-opus-5-5 differs from claude-sonnet-5-5/);
  assert.match(other, /platform linux\/x64 differs from win32\/x64/);
  assert.doesNotMatch(other.split('. Live')[0], /effort/);
});

test('non-Claude contracts have no Claude qualification note', () => {
  assert.equal(evaluateAdapterContract({ adapter: 'codex' }).qualificationNote, null);
});
