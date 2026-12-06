import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_MODEL_CATALOG,
  CLAUDE_VERIFIED_EVIDENCE,
  CODEX_LAUNCHER_ALIVE_EVIDENCE,
  ANTIGRAVITY_PINNED,
} from '../src/adapter-contract.mjs';
import { MODEL_PROFILES } from '../qa/bench/experiment.mjs';

test('PROVIDER_MODEL_CATALOG exposes current advisory Codex, Claude and Antigravity models and prompt guidance without mutating pinned evidence', () => {
  assert.equal(Object.isFrozen(PROVIDER_MODEL_CATALOG), true);
  assert.equal(PROVIDER_MODEL_CATALOG.advisory, true);
  assert.equal(PROVIDER_MODEL_CATALOG.verifiedOn, '2026-11-20');

  assert.equal(CLAUDE_VERIFIED_EVIDENCE.model, 'claude-sonnet-5-5');
  assert.equal(CODEX_LAUNCHER_ALIVE_EVIDENCE.model, 'gpt-6-astra');
  assert.deepEqual(ANTIGRAVITY_PINNED.models, ['gemini-3.8-flash-low']);

  assert.equal(PROVIDER_MODEL_CATALOG.claude.standard, 'claude-sonnet-5-5');
  assert.equal(PROVIDER_MODEL_CATALOG.claude.deep, 'claude-opus-5-5');
  assert.equal(PROVIDER_MODEL_CATALOG.claude.frontier, 'claude-fable-5-2');
  assert.equal(PROVIDER_MODEL_CATALOG.claude.fast, 'claude-haiku-5-5');
  assert.ok(PROVIDER_MODEL_CATALOG.claude.models.includes('claude-fable-5-2'));
  assert.ok(PROVIDER_MODEL_CATALOG.claude.models.includes('claude-haiku-5-5'));
  assert.match(PROVIDER_MODEL_CATALOG.claude.promptGuidance, /effort|adaptive thinking/i);

  assert.equal(PROVIDER_MODEL_CATALOG.codex.standard, 'gpt-6.2-sol');
  assert.equal(PROVIDER_MODEL_CATALOG.codex.deep, 'gpt-6.2-astra');
  assert.ok(PROVIDER_MODEL_CATALOG.codex.models.includes('gpt-6.2-astra'));
  assert.ok(PROVIDER_MODEL_CATALOG.codex.models.includes('gpt-6.2-sol'));
  assert.match(PROVIDER_MODEL_CATALOG.codex.promptGuidance, /model_reasoning_effort|effort/i);

  assert.equal(PROVIDER_MODEL_CATALOG.antigravity.nativeQualified, 'gemini-3.8-flash-low');
  assert.equal(PROVIDER_MODEL_CATALOG.antigravity.standard, 'gemini-4-neon-high');
  assert.equal(PROVIDER_MODEL_CATALOG.antigravity.fast, 'gemini-4-hydrogen-medium');
  assert.equal(PROVIDER_MODEL_CATALOG.antigravity.deep, 'gemini-4-argon-high');
  assert.ok(PROVIDER_MODEL_CATALOG.antigravity.models.includes('gemini-4-neon-xhigh'));
  assert.ok(PROVIDER_MODEL_CATALOG.antigravity.models.includes('gemini-4-hydrogen-low'));
  assert.match(PROVIDER_MODEL_CATALOG.antigravity.promptGuidance, /gemini-3\.8-flash-low/);
});

test('MODEL_PROFILES keeps historical benchmark keys immutable and adds current profiles', () => {
  assert.deepEqual(MODEL_PROFILES.sonnet, { adapter: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
  assert.equal(MODEL_PROFILES.astra.model, 'gpt-6-astra');
  assert.equal(MODEL_PROFILES.opus.model, 'claude-opus-5-5');

  assert.equal(MODEL_PROFILES['astra-6.2'].adapter, 'codex');
  assert.equal(MODEL_PROFILES['astra-6.2'].model, 'gpt-6.2-astra');
  assert.equal(MODEL_PROFILES['sol-6.2'].adapter, 'codex');
  assert.equal(MODEL_PROFILES['sol-6.2'].model, 'gpt-6.2-sol');
  assert.equal(MODEL_PROFILES.fable.adapter, 'claude');
  assert.equal(MODEL_PROFILES.fable.model, 'claude-fable-5-2');
  assert.equal(MODEL_PROFILES.haiku.adapter, 'claude');
  assert.equal(MODEL_PROFILES.haiku.model, 'claude-haiku-5-5');
});
