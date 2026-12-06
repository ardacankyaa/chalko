import { readSync, writeSync } from 'node:fs';
import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto';
// Capture trusted functions before candidate imports. No key in argv, env or logs.
const read = readSync,
  write = writeSync,
  hmac = createHmac,
  secretKey = createSecretKey;
const stringify = JSON.stringify,
  parse = JSON.parse,
  apply = Reflect.apply;
const update = createHmac('sha256', 'capture').update,
  digest = createHmac('sha256', 'capture').digest;
function mac(key, payload) {
  const h = hmac('sha256', key);
  apply(update, h, [payload]);
  return apply(digest, h, ['hex']);
}
/** Called once by the trusted main before dynamic candidate imports.
 * A later candidate import can call this factory, but stdin is already consumed.
 * This is bounded report-integrity hardening, not hostile-code isolation.
 */
export function createOracleReporter() {
  const bytes = Buffer.alloc(32);
  let offset = 0;
  try {
    while (offset < 32) {
      const n = read(0, bytes, offset, 32 - offset, null);
      if (!n) throw Error('Missing oracle challenge');
      offset += n;
    }
    const key = secretKey(bytes);
    return result => {
      const payload = stringify(result),
        envelope = stringify({ schema: 2, payload, mac: mac(key, payload) });
      write(1, envelope + '\n');
    };
  } finally {
    bytes.fill(0);
  }
}
/** Missing, tampered, duplicated, old or plain candidate JSON is not evidence. */
export function readAuthenticatedOracle(output, key) {
  try {
    const envelope = parse(String(output).trim());
    if (envelope.schema !== 2 || typeof envelope.payload !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.mac))
      return null;
    const expected = Buffer.from(mac(key, envelope.payload), 'hex'),
      actual = Buffer.from(envelope.mac, 'hex');
    if (!timingSafeEqual(expected, actual)) return null;
    return parse(envelope.payload);
  } catch {
    return null;
  }
}
