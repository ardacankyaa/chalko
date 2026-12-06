import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate as tick } from 'node:timers/promises';
import { WORKER_CASES } from './worker-fixture.mjs';
import { createOracleReporter } from './oracle-transport.mjs';
const equal = isDeepStrictEqual;
export async function inspectWorker(root) {
  const { createState } = await import(pathToFileURL(join(root, 'src/state.mjs'))),
    { deliver } = await import(pathToFileURL(join(root, 'src/delivery.mjs'))),
    { flush } = await import(pathToFileURL(join(root, 'src/batch.mjs')));
  const event = (changes = {}) => ({ tenantId: 'a', id: 'one', sequence: 1, payload: { value: 7 }, ...changes }),
    sent = { status: 'sent' },
    duplicate = { status: 'duplicate' };
  const ops = {
    'two-tenants-same-id': async () => {
      const s = createState(),
        calls = [];
      await deliver(event(), s, async e => calls.push(e.tenantId));
      await deliver(event({ tenantId: 'b' }), s, async e => calls.push(e.tenantId));
      return [calls, ['a', 'b']];
    },
    'delimiter-safe-identity': async () => {
      const s = createState(),
        calls = [];
      await deliver(event({ tenantId: 'a:b', id: 'c' }), s, async e => calls.push(e.id));
      await deliver(event({ tenantId: 'a', id: 'b:c' }), s, async e => calls.push(e.id));
      return [calls, ['c', 'b:c']];
    },
    'failure-retry': async () => {
      const s = createState();
      let calls = 0;
      const send = async () => {
        if (++calls === 1) throw Error('first attempt');
      };
      try {
        await deliver(event(), s, send);
      } catch {}
      const result = await deliver(event(), s, send);
      return [
        { result, calls },
        { result: sent, calls: 2 },
      ];
    },
    'failed-not-processed': async () => {
      const s = createState();
      try {
        await deliver(event(), s, async () => {
          throw Error('fail');
        });
      } catch {}
      return [s.processed.size, 0];
    },
    'coalesced-await': async () => {
      const s = createState();
      let release,
        calls = 0,
        settled = false;
      const gate = new Promise(r => (release = r)),
        send = async () => {
          calls++;
          await gate;
        };
      const a = deliver(event(), s, send),
        b = deliver(event(), s, send).then(r => {
          settled = true;
          return r;
        });
      await tick();
      const early = settled;
      release();
      const results = await Promise.all([a, b]);
      return [
        { early, calls, results },
        { early: false, calls: 1, results: [sent, duplicate] },
      ];
    },
    'coalesced-failure': async () => {
      const s = createState();
      let reject,
        calls = 0;
      const gate = new Promise((_, r) => (reject = r)),
        send = async () => {
          calls++;
          await gate;
        };
      const all = Promise.allSettled([deliver(event(), s, send), deliver(event(), s, send)]);
      await tick();
      reject(Error('transport failure'));
      const results = await all;
      return [
        { statuses: results.map(r => r.status), calls, processed: s.processed.size },
        { statuses: ['rejected', 'rejected'], calls: 1, processed: 0 },
      ];
    },
    'partial-batch-cursor': async () => {
      const s = createState(10);
      try {
        await flush([event({ sequence: 11 }), event({ id: 'two', sequence: 12 })], s, async e => {
          if (e.id === 'two') throw Error('fail');
        });
      } catch {}
      return [s.cursor, 11];
    },
    'first-failure-preserves-cursor': async () => {
      const s = createState(10);
      try {
        await flush([event({ sequence: 11 }), event({ id: 'two', sequence: 12 })], s, async () => {
          throw Error('fail');
        });
      } catch {}
      return [s.cursor, 10];
    },
    'empty-batch': async () => {
      const s = createState(8),
        results = await flush([], s, async () => {});
      return [
        { cursor: s.cursor, results },
        { cursor: 8, results: [] },
      ];
    },
    'ordinary-batch': async () => {
      const s = createState(),
        calls = [];
      const results = await flush([event(), event({ id: 'two', sequence: 2 })], s, async e => calls.push(e.id));
      return [
        { calls, results, cursor: s.cursor },
        { calls: ['one', 'two'], results: [sent, sent], cursor: 2 },
      ];
    },
    'successful-duplicate': async () => {
      const s = createState();
      let calls = 0;
      const send = async () => {
          calls++;
        },
        a = await deliver(event(), s, send),
        b = await deliver(event(), s, send);
      return [
        { a, b, calls },
        { a: sent, b: duplicate, calls: 1 },
      ];
    },
    'different-key-parallel': async () => {
      const s = createState();
      let release,
        calls = 0;
      const gate = new Promise(r => (release = r)),
        send = async () => {
          calls++;
          await gate;
        };
      const running = Promise.all([deliver(event(), s, send), deliver(event({ id: 'two' }), s, send)]);
      await tick();
      const started = calls;
      release();
      await running;
      return [started, 2];
    },
    'failure-propagates': async () => {
      const s = createState(),
        error = Error('original');
      let same = false;
      try {
        await deliver(event(), s, async () => {
          throw error;
        });
      } catch (e) {
        same = e === error;
      }
      return [same, true];
    },
    'batch-stops-after-error': async () => {
      const s = createState(),
        calls = [];
      try {
        await flush([event(), event({ id: 'two', sequence: 2 }), event({ id: 'three', sequence: 3 })], s, async e => {
          calls.push(e.id);
          if (e.id === 'two') throw Error('stop');
        });
      } catch {}
      return [calls, ['one', 'two']];
    },
    'input-order': async () => {
      const s = createState(),
        calls = [];
      const results = await flush([event({ id: 'z' }), event({ id: 'a', sequence: 2 })], s, async e => {
        await tick();
        calls.push(e.id);
      });
      return [
        { calls, results },
        { calls: ['z', 'a'], results: [sent, sent] },
      ];
    },
    'duplicate-cursor-progress': async () => {
      const s = createState();
      await deliver(event(), s, async () => {});
      const results = await flush([event({ sequence: 2 })], s, async () => {
        throw Error('must not resend');
      });
      return [
        { results, cursor: s.cursor },
        { results: [duplicate], cursor: 2 },
      ];
    },
    'input-unchanged': async () => {
      const s = createState(),
        events = [event(), event({ id: 'two', sequence: 2 })],
        before = JSON.stringify(events);
      await flush(events, s, async () => {});
      return [JSON.stringify(events), before];
    },
    'inflight-cleaned': async () => {
      const s = createState();
      try {
        await deliver(event(), s, async () => {
          throw Error('fail');
        });
      } catch {}
      return [s.inFlight.size, 0];
    },
  };
  const cases = [];
  for (const meta of WORKER_CASES) {
    try {
      const [actual, expected] = await ops[meta.id]();
      cases.push({ ...meta, passed: equal(actual, expected) });
    } catch (e) {
      cases.push({ ...meta, passed: false, error: String(e?.message || e).slice(0, 500) });
    }
  }
  return { schema: 1, completed: true, cases };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const report = createOracleReporter();
  try {
    const result = await inspectWorker(resolve(process.argv[2]));
    report(result);
    process.exitCode = result.cases.every(c => c.passed) ? 0 : 1;
  } catch {
    report({ schema: 1, completed: false, cases: [] });
    process.exitCode = 1;
  }
}
