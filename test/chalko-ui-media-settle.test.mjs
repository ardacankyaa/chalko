import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectView, mediaSettled, settleMedia } from '../scripts/chalko/ui-check.mjs';

/** A capture taken while remote product images are still loading would show empty tiles, and the visual review would report them as a
 * defect. The capture waits a bounded time for eager images before its screenshot. */
function withImages(images, fn) {
  const names = ['document', 'innerHeight', 'innerWidth'],
    prior = names.map(n => Object.getOwnPropertyDescriptor(globalThis, n));
  for (const [n, value] of [
    ['document', { images }],
    ['innerHeight', 800],
    ['innerWidth', 400],
  ])
    Object.defineProperty(globalThis, n, { value, configurable: true });
  try {
    return fn();
  } finally {
    names.forEach((n, k) => {
      if (prior[k]) Object.defineProperty(globalThis, n, prior[k]);
      else delete globalThis[n];
    });
  }
}
const at =
  (top, left = 0) =>
  () => ({ top, left, bottom: top + 40, right: left + 40 });
test('media is settled only when every eager image, and every lazy image in the viewport, has finished', () => {
  assert.equal(withImages([], mediaSettled), true);
  assert.equal(
    withImages(
      [
        { complete: true, loading: 'eager' },
        { complete: true, loading: 'auto' },
      ],
      mediaSettled,
    ),
    true,
  );
  assert.equal(
    withImages(
      [
        { complete: true, loading: 'auto' },
        { complete: false, loading: 'auto' },
      ],
      mediaSettled,
    ),
    false,
    'an eager image still loading blocks the capture',
  );
  assert.equal(
    withImages([{ complete: false, loading: '' }], mediaSettled),
    false,
    'the default loading mode is eager',
  );
  assert.equal(
    withImages([{ complete: false, loading: 'lazy', getBoundingClientRect: at(300) }], mediaSettled),
    false,
    'a lazy image in the viewport has started and is awaited',
  );
  assert.equal(
    withImages(
      [
        { complete: true, loading: 'auto' },
        { complete: false, loading: 'lazy', getBoundingClientRect: at(5000) },
      ],
      mediaSettled,
    ),
    true,
    'a lazy image below the fold never starts',
  );
  assert.equal(
    withImages([{ complete: false, loading: 'lazy', getBoundingClientRect: at(300, 900) }], mediaSettled),
    true,
    'a lazy image right of the viewport never starts',
  );
  assert.equal(withImages([{ complete: true, loading: 'lazy', getBoundingClientRect: at(300) }], mediaSettled), true);
});
function fakePage({ settles }) {
  const calls = [];
  return {
    calls,
    waitForFunction: async (fn, arg, options) => {
      calls.push({ kind: 'wait', fn, options });
      if (!settles) throw Error('Timeout');
      return true;
    },
    evaluate: async fn => {
      calls.push({ kind: 'evaluate', fn });
    },
  };
}
test('settleMedia waits on the media predicate with its bound, then lets the page paint before capture', async () => {
  const page = fakePage({ settles: true }),
    view = { notes: [] };
  await settleMedia(page, view, 1234);
  assert.equal(page.calls[0].kind, 'wait');
  assert.equal(page.calls[0].fn, mediaSettled);
  assert.equal(page.calls[0].options.timeout, 1234);
  assert.equal(page.calls[1].kind, 'evaluate', 'a paint follows the wait');
  assert.deepEqual(view.notes, []);
});
test('settleMedia captures anyway after its bound and records that images were still loading', async () => {
  const page = fakePage({ settles: false }),
    view = { notes: [] };
  await settleMedia(page, view, 1234);
  assert.deepEqual(view.notes, ['images still loading after 1234 ms; captured anyway']);
  assert.equal(page.calls.at(-1).kind, 'evaluate');
});
test('settleMedia defaults to a bounded wait of at most ten seconds', async () => {
  const page = fakePage({ settles: true });
  await settleMedia(page, { notes: [] });
  assert.ok(page.calls[0].options.timeout > 0 && page.calls[0].options.timeout <= 10000);
});
test('the view capture settles media before its screenshot (a slow remote image cannot be reproduced by the local static server)', async () => {
  const calls = [];
  const page = {
    on: () => {},
    url: () => 'http://127.0.0.1:1/',
    goto: async () => ({ status: () => 200 }),
    waitForLoadState: async () => {},
    evaluate: async () => true,
    waitForFunction: async fn => {
      calls.push(fn === mediaSettled ? 'settle' : 'content');
      return true;
    },
    screenshot: async () => {
      calls.push('screenshot');
      return Buffer.from('png');
    },
  };
  const context = {
    routeWebSocket: async () => {},
    route: async () => {},
    newPage: async () => page,
    close: async () => {},
  };
  await inspectView(
    { newContext: async () => context },
    {
      origin: 'http://127.0.0.1:1',
      route: '/',
      viewport: [390, 900],
      shot: 'unused.png',
      mediaBudget: { remainingMs: 15000 },
    },
  );
  const settle = calls.indexOf('settle'),
    shot = calls.indexOf('screenshot');
  assert.ok(settle >= 0 && shot > settle, 'settleMedia runs before the screenshot: ' + calls.join(', '));
});
test('one check shares a media budget: a hung image host spends it once, later views capture without waiting', async () => {
  let clock = 0;
  const now = () => clock,
    budget = { remainingMs: 15000 };
  const hung = () => ({
    calls: [],
    waitForFunction: async function (fn, arg, o) {
      this.calls.push(o.timeout);
      clock += o.timeout;
      throw Error('Timeout');
    },
    evaluate: async () => {},
  });
  const a = hung(),
    b = hung(),
    c = hung(),
    va = { notes: [] },
    vb = { notes: [] },
    vc = { notes: [] };
  await settleMedia(a, va, 10000, budget, now);
  await settleMedia(b, vb, 10000, budget, now);
  await settleMedia(c, vc, 10000, budget, now);
  assert.deepEqual([a.calls, b.calls, c.calls], [[10000], [5000], []]);
  assert.equal(budget.remainingMs, 0);
  assert.match(vb.notes[0], /after 5000 ms/);
  assert.match(vc.notes[0], /budget for this check used up/);
});
test('the media budget is charged only for the time actually waited', async () => {
  let clock = 0;
  const budget = { remainingMs: 20000 },
    page = {
      waitForFunction: async () => {
        clock += 300;
        return true;
      },
      evaluate: async () => {},
    };
  await settleMedia(page, { notes: [] }, 10000, budget, () => clock);
  assert.equal(budget.remainingMs, 19700);
});
