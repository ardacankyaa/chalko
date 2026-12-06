import assert from 'node:assert/strict';
import test from 'node:test';
import { runAutomaticSmoke } from '../scripts/chalko/ui-smoke.mjs';

test(
  'automatic smoke probe allows 10s context startup and 5s navigation under loaded runners',
  { timeout: 20000 },
  async () => {
    const control = {
      kind: 'declared control',
      selector: '#zero',
      name: 'Zero size',
      expected: null,
      controls: null,
      requiredTarget: 'zero-size',
    };
    let gotoTimeout = null;
    const page = {
      on() {},
      async goto(_url, options) {
        gotoTimeout = options?.timeout ?? null;
      },
      locator() {
        return {
          async waitFor() {},
          async click() {},
        };
      },
      async evaluate(fn, arg) {
        if (typeof fn === 'string') return [control];
        if (!arg) return undefined;
        return {
          state: JSON.stringify([[false, null], null, null]),
          targetVisible: false,
          selected: false,
          overflow: 0,
        };
      },
    };
    const browser = {
      async newContext() {
        // Exceed the old 4,500 ms smoke probe deadline while staying well inside the 10,000 ms budget.
        await new Promise(resolve => setTimeout(resolve, 4700));
        return {
          async routeWebSocket() {},
          async route() {},
          async addInitScript() {},
          async close() {},
          async newPage() {
            return page;
          },
        };
      },
    };
    const outcome = await runAutomaticSmoke(browser, 'http://127.0.0.1:4173', [
      {
        route: '/',
        viewport: [800, 650],
        sourceFile: 'index.html',
        loadedPath: '/',
        smokeControls: [control],
      },
    ]);
    assert.ok(
      Number.isInteger(gotoTimeout) && gotoTimeout >= 5000,
      `Expected goto timeout >= 5000, got ${gotoTimeout}`,
    );
    assert.equal(outcome.checks.length, 1);
    assert.equal(outcome.checks[0].selector, '#zero');
    assert.equal(outcome.checks[0].status, 'failed');
    assert.ok(outcome.checks[0].details.some(d => d.includes('no observable change')));
  },
);
