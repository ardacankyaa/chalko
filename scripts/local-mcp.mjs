// Stdio adapter for the running local controller. Both clients share one queue owner.
import './lib/legacy-env.mjs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
async function main() {
  const args = process.argv.slice(2),
    i = args.indexOf('--controller-file'),
    path = resolve(i < 0 ? '.chalko/live/controller.json' : args[i + 1]);
  let descriptor;
  try {
    descriptor = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw Error('Start npm run dev in the CHALKO project before connecting its local MCP server.');
  }
  const url = new URL(descriptor.url);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    typeof descriptor.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(descriptor.token)
  )
    throw Error('Invalid local controller descriptor.');
  const owner = randomUUID(),
    headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + descriptor.token,
      'X-CHALKO-Client': owner,
    };
  async function send(endpoint, input) {
    const response = await fetch(new URL(endpoint, url), {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(20000),
      redirect: 'error',
    });
    if (!response.ok)
      throw Error(
        'Local controller rejected the request (' +
          response.status +
          '). Restart the MCP connection if the controller was restarted.',
      );
    return response.status === 204 ? null : response.json();
  }
  let pending = Promise.resolve();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', line => {
    pending = pending.then(async () => {
      let request;
      try {
        if (line.length > 1048576) throw Error('Oversized request');
        request = JSON.parse(line);
        const result = await send('/api/local/mcp', request);
        if (result) process.stdout.write(JSON.stringify(result) + '\n');
      } catch (e) {
        if (request?.id !== undefined)
          process.stdout.write(
            JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: e.message } }) + '\n',
          );
        else process.stderr.write('Local MCP request failed.\n');
      }
    });
  });
  await new Promise(r => lines.once('close', r));
  await pending;
  try {
    await send('/api/local/release', {});
  } catch {}
}
main().catch(e => {
  process.stderr.write(e.message + '\n');
  process.exitCode = 1;
});
