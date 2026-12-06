import test from 'node:test';
import assert from 'node:assert/strict';
import { rememberDecision, activeDecisions } from '../src/memory.mjs';
test('a revised decision supersedes guidance without losing provenance', () => {
  const s = { runId: 'project-a' };
  rememberDecision(s, { topic: 'Rounding', rule: 'Last payer gets the difference' }, 1);
  rememberDecision(s, { topic: 'Rounding', rule: 'Show the difference explicitly' }, 2);
  assert.equal(s.decisions.length, 2);
  assert.equal(activeDecisions(s).length, 1);
  assert.equal(activeDecisions(s)[0].rule, 'Show the difference explicitly');
});
test('guidance from another scope is not silently reused', () => {
  const s = { runId: 'project-a' };
  rememberDecision(s, { topic: 'Color', rule: 'Orange' }, 1);
  s.runId = 'project-b';
  assert.equal(activeDecisions(s).length, 0);
});
