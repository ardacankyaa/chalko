import { join } from 'node:path';
import { startServer } from '../scripts/serve.mjs';
export async function verificationPreview({ root = process.cwd(), url = process.env.CHALKO_URL } = {}) {
  if (url) return { url, owned: false, close: async () => {} };
  const app = await startServer({ projectRoot: root, staticRoot: join(root, 'dist'), port: 0, local: false });
  let closing;
  return { url: app.url, owned: true, close: () => (closing ??= app.close()) };
}
