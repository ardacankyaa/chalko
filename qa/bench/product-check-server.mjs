import { createInterface } from 'node:readline';
import { registeredProductChecks } from './product-checks.mjs';
const root = process.argv[2];
if (process.argv.length !== 3 || !root) throw Error('A fixed selected repository is required');
const tool = {
  name: 'run_registered_checks',
  description:
    'Run the pre-registered Order desk public smoke and eight browser checks on the current source. Returns revision-bound receipts and actual desktop/mobile screenshots. No arguments, shell commands, paths or URLs accepted. Inspect the images for visual quality; these checks alone do not prove it.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};
let busy = false,
  requests = 0;
async function handle(m) {
  if (!m || m.jsonrpc !== '2.0' || m.id === undefined) return;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
  const error = (code, message) =>
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code, message } }) + '\n');
  if (m.method === 'initialize')
    return reply({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'chalko-registered-product-checks', version: '1.0.2' },
    });
  if (m.method === 'ping') return reply({});
  if (m.method === 'tools/list') return reply({ tools: [tool] });
  if (m.method !== 'tools/call') return error(-32601, 'Method not supported');
  if (
    m.params?.name !== tool.name ||
    !m.params.arguments ||
    typeof m.params.arguments !== 'object' ||
    Array.isArray(m.params.arguments) ||
    Object.keys(m.params.arguments).length
  )
    return error(-32602, 'Only the argument-free registered check is available');
  return run_registered_checks(reply, error);
}
async function run_registered_checks(reply, error) {
  if (busy || requests >= 12) return error(-32000, 'Registered check concurrency/call bound reached');
  busy = true;
  requests++;
  try {
    const { images, ...receipt } = await registeredProductChecks(root);
    reply({
      content: [
        { type: 'text', text: JSON.stringify(receipt) },
        ...images.map(i => ({ type: 'image', mimeType: 'image/png', data: i.data.toString('base64') })),
      ],
      isError: false,
    });
  } catch (e) {
    reply({
      content: [{ type: 'text', text: 'Registered check unavailable: ' + String(e.message).slice(0, 1000) }],
      isError: true,
    });
  } finally {
    busy = false;
  }
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  if (Buffer.byteLength(line) > 65536) {
    input.close();
    process.exitCode = 1;
    return;
  }
  try {
    void handle(JSON.parse(line));
  } catch {}
});
