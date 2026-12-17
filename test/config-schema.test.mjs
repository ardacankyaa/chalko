// chalko.schema.json is what editors check chalko.config.json against, so it must accept exactly the keys the code accepts and
// state the same limits. Each list here comes from the module that enforces it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHECK_KEYS, CONFIG_KEYS, MAX_CHECKS, MAX_CRITERIA_FILES } from '../src/project/discovery.mjs';
import { DEFAULT_THRESHOLDS, UI_KEYS } from '../src/checks/ui/config.mjs';
import { ACTIONS, MAX_JOURNEYS, MAX_STEPS, PRESS_KEYS, ROLES } from '../src/checks/ui/journeys.mjs';
import { AGGREGATES, MAX_ASSERTIONS } from '../src/checks/ui/assertions.mjs';

const schema = JSON.parse(readFileSync(new URL('../chalko.schema.json', import.meta.url), 'utf8'));
const keys = node => Object.keys(node.properties).sort();
const sorted = list => [...list].sort();
const { ui, step, target } = schema.$defs;

test('the schema accepts the same keys as the code, and nothing else', () => {
  for (const node of [schema, schema.properties.checks.items, ui, ui.properties.thresholds, step])
    assert.equal(node.additionalProperties, false);
  assert.deepEqual(keys(schema), sorted(CONFIG_KEYS));
  assert.deepEqual(keys(schema.properties.checks.items), sorted(CHECK_KEYS));
  assert.deepEqual(keys(schema.properties.regressionTests), ['exempt']);
  assert.deepEqual(keys(ui), sorted(UI_KEYS));
  assert.deepEqual(keys(ui.properties.thresholds), sorted(Object.keys(DEFAULT_THRESHOLDS)));
});

test('the schema lists the same choices as the code', () => {
  assert.deepEqual(step.properties.action.enum, [...ACTIONS]);
  assert.deepEqual(step.properties.key.enum, [...PRESS_KEYS]);
  assert.deepEqual(target.oneOf[1].properties.role.enum, [...ROLES]);
  assert.deepEqual(ui.properties.assertions.items.properties.aggregate.enum, [...AGGREGATES]);
});

test('the schema states the same limits as the code', () => {
  assert.equal(schema.properties.checks.maxItems, MAX_CHECKS);
  assert.equal(schema.properties.criteriaFiles.maxItems, MAX_CRITERIA_FILES);
  assert.equal(ui.properties.assertions.maxItems, MAX_ASSERTIONS);
  assert.equal(ui.properties.journeys.maxItems, MAX_JOURNEYS);
  assert.equal(ui.properties.journeys.items.properties.steps.maxItems, MAX_STEPS);
});

test('the check id pattern agrees with the code on ids at its edges', async () => {
  const { validCheckId } = await import('../src/project/discovery.mjs');
  const pattern = new RegExp(schema.properties.checks.items.properties.id.pattern);
  for (const id of [
    'lint',
    'web:test',
    'packages/api:test',
    'a.b',
    '../a',
    '.a',
    '/a',
    'a/',
    'a//b',
    'a b',
    'x'.repeat(121),
  ])
    assert.equal(pattern.test(id), validCheckId(id), id);
});
