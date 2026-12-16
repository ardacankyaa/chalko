import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUiConfig, thresholdsFrom } from '../src/checks/ui/config.mjs';

const journey = (steps, extra = {}) => ({ journeys: [{ id: 'j', steps, ...extra }] });
const click = { action: 'click', target: { role: 'button', name: 'Save' } };
const check = { action: 'assertText', target: { selector: '#out' }, expected: 'Saved' };
const total = extra => ({
  assertions: [
    { id: 't', selector: '#total', source: 'data/orders.json', aggregate: 'sum', field: 'amount', ...extra },
  ],
});

test('ui is absent, off, or an object with known keys only', () => {
  assert.equal(parseUiConfig(undefined), null);
  assert.equal(parseUiConfig(false), false);
  for (const raw of [
    true,
    [],
    { route: '/' },
    { thresholds: { 'products.reusedImage': 0 } },
    { sections: [] },
    { reportTotals: [] },
  ])
    assert.throws(() => parseUiConfig(raw), /Invalid ui config/, JSON.stringify(raw));
  const config = parseUiConfig({ routes: ['/', '/cart', '/'], viewports: [[1280, 800]] });
  assert.deepEqual(config.routes, ['/', '/cart']);
  assert.deepEqual(config.viewports, [[1280, 800]]);
  assert.deepEqual(config.minFontSize, { mobile: null, desktop: null });
});

test('the check only reaches servers on this machine, and static stays inside the project', () => {
  assert.equal(parseUiConfig({ url: 'http://127.0.0.1:3000/', start: ['npm', 'run', 'dev'] }).start.length, 3);
  for (const url of ['http://example.com:80/', 'http://127.0.0.1/', 'file:///x', 'http://user:pw@localhost:3000/'])
    assert.throws(() => parseUiConfig({ url }), /127\.0\.0\.1|absolute/, url);
  assert.throws(() => parseUiConfig({ start: ['npm', 'start'] }), /start needs url/);
  assert.throws(() => parseUiConfig({ url: 'http://localhost:3000/', static: 'dist' }), /exclusive/);
  for (const folder of ['../site', '/abs', 'C:/x', '.git', 'a/../../b'])
    assert.throws(() => parseUiConfig({ static: folder }), /inside the project/, folder);
  const services = parseUiConfig({
    services: [{ id: 'api', url: 'http://127.0.0.1:4000/health', start: ['node', 'api.mjs'] }],
  });
  assert.deepEqual(services.allowedLocalOrigins, ['http://127.0.0.1:4000']);
  assert.equal(services.services[0].readyPath, '/health');
  assert.throws(() => parseUiConfig({ allowedLocalOrigins: ['http://127.0.0.1:4000/api'] }), /no path/);
});

test('a loosened threshold is always listed against its default', () => {
  const { effective, loosened } = thresholdsFrom({
    'contrast.belowAA': 2,
    'targets.below24': { mobile: null },
    'targets.below44': { desktop: 3 },
  });
  assert.deepEqual(effective['contrast.belowAA'], { mobile: 2, desktop: 2 });
  assert.deepEqual(loosened, [
    'contrast.belowAA.mobile max 2 (default max 0)',
    'contrast.belowAA.desktop max 2 (default max 0)',
    'targets.below24.mobile not enforced (default max 0)',
  ]);
  assert.throws(() => thresholdsFrom({ 'overflow.horizontal': -1 }), /non-negative/);
  assert.throws(() => thresholdsFrom({ 'targets.below24': { tablet: 1 } }), /unknown key/);
});

test('minFontSize is one size or a size per mobile and desktop', () => {
  assert.deepEqual(parseUiConfig({ minFontSize: 12 }).minFontSize, { mobile: 12, desktop: 12 });
  assert.deepEqual(parseUiConfig({ minFontSize: { mobile: 14 } }).minFontSize, { mobile: 14, desktop: null });
  for (const value of [0, 100, '12px', { phone: 12 }])
    assert.throws(() => parseUiConfig({ minFontSize: value }), /minFontSize|unknown key/, JSON.stringify(value));
});

test('journeys are declarative steps with at least one assertion', () => {
  const [parsed] = parseUiConfig(
    journey([click, check], { route: '/form', viewport: [390, 900], allowStatus: [401] }),
  ).journeys;
  assert.deepEqual(parsed, {
    id: 'j',
    route: '/form',
    viewport: [390, 900],
    allowStatus: [401],
    steps: [click, check],
  });
  const refused = [
    journey([click]),
    journey([{ action: 'goto', target: { selector: 'a' } }, check]),
    journey([{ action: 'click', target: { role: 'heading', name: 'x' } }, check]),
    journey([{ action: 'click', target: { selector: 'a', role: 'link' } }, check]),
    journey([{ action: 'type', target: { selector: 'input' }, value: 'x'.repeat(41) }, check]),
    journey([{ action: 'press', target: { selector: 'input' }, key: 'F5' }, check]),
    journey([{ action: 'reload' }, { action: 'reload' }, { action: 'reload' }, { action: 'reload' }, check]),
    journey([{ ...check, expected: 3 }]),
    journey([{ ...click, expected: 'x' }, check]),
    journey([check], { allowStatus: [302] }),
    journey([check], { url: 'http://evil.test/' }),
    {
      journeys: [
        { id: 'a', steps: [check] },
        { id: 'a', steps: [check] },
      ],
    },
  ];
  for (const raw of refused) assert.throws(() => parseUiConfig(raw), /Invalid ui config/, JSON.stringify(raw));
});

test('assertions name a project data file, an aggregate and a known locale', () => {
  const [parsed] = parseUiConfig(total({ at: '/orders', locale: 'tr-TR' })).assertions;
  assert.deepEqual(parsed, {
    id: 't',
    route: '/',
    selector: '#total',
    source: 'data/orders.json',
    at: '/orders',
    aggregate: 'sum',
    field: 'amount',
    locale: 'tr-TR',
  });
  assert.equal(parseUiConfig(total({ aggregate: 'count', field: undefined })).assertions[0].field, undefined);
  const refused = [
    total({ aggregate: 'avg' }),
    total({ field: undefined }),
    total({ aggregate: 'count' }),
    total({ source: '../secrets.json' }),
    total({ source: 'data/orders.csv' }),
    total({ source: 'C:/data.json' }),
    total({ at: 'orders' }),
    total({ locale: 'xx-NOPE-123' }),
    total({ url: '/x' }),
  ];
  for (const raw of refused) assert.throws(() => parseUiConfig(raw), /Invalid ui config/, JSON.stringify(raw));
});
