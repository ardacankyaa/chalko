// Session token stays in memory. Status refresh never dispatches agents.
export function createLocalConnection({ onData, onOffline, onVerification = () => {} }) {
  let token = null,
    timer = null,
    closed = true,
    connected = null,
    epoch = 0,
    pollingEpoch = null,
    lifetime = new AbortController(),
    snapshotId = null,
    snapshotRevision = -1,
    verificationSequence = 0;
  async function request(path, options = {}, timeoutMs = 5000) {
    const requestToken = token;
    const response = await fetch('/api/local/' + path, {
      ...options,
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        Accept: 'application/json',
        ...(requestToken ? { Authorization: 'Bearer ' + requestToken } : {}),
        ...(options.headers || {}),
      },
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), lifetime.signal]),
    });
    if (response.status === 401 && token === requestToken) token = null;
    if (!response.ok) throw Error('Local connection unavailable');
    return response.json();
  }
  function publish(data) {
    const id = typeof data?.controllerId === 'string' ? data.controllerId : null,
      revision = data?.revision;
    const refresh = !connected || id !== snapshotId;
    if (id !== snapshotId) {
      snapshotId = id;
      snapshotRevision = -1;
    }
    if (Number.isSafeInteger(revision) && revision >= 0) {
      if (revision < snapshotRevision) return;
      snapshotRevision = revision;
    }
    connected = true;
    onData(data);
    if (refresh) verification().catch(() => {});
  }
  async function verification() {
    if (closed || !connected) throw Error('Local connection unavailable');
    const current = epoch,
      session = token,
      sequence = ++verificationSequence;
    try {
      const data = await request('verification', {}, 30000);
      if (!closed && current === epoch && session === token && sequence === verificationSequence) onVerification(data);
      return data;
    } catch (error) {
      if (!closed && current === epoch && (session === token || token === null) && sequence === verificationSequence)
        onVerification({ available: false, reason: 'unavailable', checkedAt: new Date().toISOString() });
      throw error;
    }
  }
  async function poll(current) {
    if (closed || current !== epoch || pollingEpoch === current) return;
    pollingEpoch = current;
    try {
      if (!token) {
        const session = await request('session');
        if (closed || current !== epoch) return;
        if (session.apiVersion !== 1 || typeof session.token !== 'string') throw Error('Unsupported local service');
        token = session.token;
        snapshotId = null;
        snapshotRevision = -1;
      }
      const session = token,
        data = await request('state');
      if (closed || current !== epoch || session !== token) return;
      publish(data);
    } catch {
      if (!closed && current === epoch && connected !== false) {
        connected = false;
        onOffline();
      }
    } finally {
      if (pollingEpoch === current) pollingEpoch = null;
      if (!closed && current === epoch) timer = setTimeout(() => poll(current), 1000);
    }
  }
  return {
    start() {
      if (!closed) return false;
      if (
        document.querySelector('meta[name="chalko-local"]')?.content !== 'enabled' ||
        !['127.0.0.1', 'localhost'].includes(location.hostname) ||
        new URLSearchParams(location.search).get('mode') === 'demo'
      )
        return false;
      closed = false;
      connected = null;
      snapshotId = null;
      snapshotRevision = -1;
      lifetime = new AbortController();
      const current = ++epoch;
      poll(current);
      return true;
    },
    async action(command) {
      if (closed || !connected) throw Error('Local connection unavailable');
      const current = epoch,
        session = token,
        data = await request('actions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command }),
        });
      if (!closed && current === epoch && session === token) publish(data);
    },
    verification,
    stop() {
      closed = true;
      connected = false;
      epoch++;
      verificationSequence++;
      clearTimeout(timer);
      lifetime.abort();
    },
  };
}
