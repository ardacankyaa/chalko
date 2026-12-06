import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SOURCES, fixtureFor } from './fixture.mjs';
const HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Order desk · QA demo</title><link rel="stylesheet" href="/styles.css"><script type="module" src="/app.js"></script>
<header><a href="/">Order desk</a><span>Isolated product QA demo</span></header><main><div class="intro"><p class="eyebrow">DAILY OPERATIONS</p><h1>Build an order. Check access.</h1><p>Sample inventory and invoices. No real accounts, payments or customer data.</p></div>
<div class="grid"><section><h2>New order</h2><p>Notebook · $10.00 each · 5 in stock</p><label for="quantity">Quantity</label><input id="quantity" type="number" min="1" max="10" value="1"><label for="reservation">Stock reservation</label><select id="reservation"><option value="none">No reservation</option><option value="exact">Expires exactly now</option><option value="active">Still active</option><option value="past">Already expired</option></select><div class="actions"><button id="add">Add item</button><button id="clear" class="secondary">Clear order</button></div><p id="cart">No items</p><output id="quote" aria-live="polite">No order yet</output></section>
<section><h2>Invoice access</h2><p>Invoice INV-01 belongs to tenant A and owner “owner”.</p><label for="tenant">Your tenant</label><select id="tenant"><option value="tenant-a">Tenant A</option><option value="tenant-b">Tenant B</option></select><label for="role">Your role</label><select id="role"><option value="member">Member (owner ID)</option><option value="admin">Admin</option></select><button id="invoice">Open invoice</button><output id="invoice-result" aria-live="polite">No invoice requested</output></section></div>
<details><summary>Product acceptance criteria</summary><ul><li>Quantities multiply prices; repeated items accumulate price and requested stock.</li><li>Only reservations expiring after now reduce stock.</li><li>Only an owner or admin in the invoice tenant may read it.</li><li>Actions stay readable, separately clickable and usable on mobile.</li></ul></details></main></html>`;
const CSS = `:root{color-scheme:light;font:16px/1.6 system-ui;color:#1a2931;background:#f3f5f3}*{box-sizing:border-box}body{margin:0}header,main{max-width:1140px;margin:auto;padding:24px}header{display:flex;justify-content:space-between;border-bottom:1px solid #c8d2cd;gap:16px}header a{font-weight:800;color:#1a2931;text-decoration:none}header span{font-size:12px;color:#53635a}.intro{padding:24px 0}.eyebrow{font-size:12px;letter-spacing:.08em;font-weight:700;color:#76502f}h1{font-size:clamp(28px,4vw,44px);line-height:1.15;letter-spacing:-.04em;margin:12px 0}h2{margin-top:0;font-size:22px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}section{border:1px solid #c8d2cd;background:white;border-radius:8px;padding:28px;min-width:0}label{display:block;font-size:14px;font-weight:650;margin:18px 0 6px}input,select,button{font:inherit}input,select{width:100%;padding:10px;border:1px solid #809289;border-radius:4px;color:inherit;background:white}button{border:1px solid #263d32;background:#263d32;color:white;border-radius:4px;padding:10px 18px;font-weight:650;cursor:pointer;margin-top:20px}.secondary{background:white;color:#263d32}.actions{display:flex;gap:10px}.actions button+button{margin-left:-34px}output{display:block;margin-top:22px;padding-top:16px;border-top:1px solid #d6dfda;font-weight:650;overflow-wrap:anywhere}details{margin:28px 0;padding:18px 0;border-top:1px solid #c8d2cd}summary{cursor:pointer;font-weight:650}:focus-visible{outline:3px solid #996222;outline-offset:3px}@media(max-width:700px){.grid{grid-template-columns:1fr}header,main{padding:18px}header{align-items:flex-start}section{padding:22px}}`;
const APP = `import {quote} from './src/checkout.mjs';import {readInvoice} from './src/invoices.mjs';
const el=id=>document.getElementById(id);let lines=[];const now=1000;
function render(){el('cart').textContent=lines.length?lines.map(v=>v.quantity+' × Notebook').join(' + '):'No items';if(!lines.length){el('quote').textContent='No order yet';return;}const mode=el('reservation').value,expiresAt={exact:1000,active:1001,past:999}[mode];const reservations=mode==='none'?[]:[{sku:'book',quantity:1,expiresAt}];const result=quote({lines,catalog:{book:1000},stock:{book:5},reservations,now});el('quote').textContent=result.ok?'Total: $'+(result.totalCents/100).toFixed(2):'Not enough stock';}
el('add').onclick=()=>{const quantity=Number(el('quantity').value);if(!Number.isInteger(quantity)||quantity<1||quantity>10){el('quote').textContent='Choose a quantity from 1 to 10';return;}lines.push({sku:'book',quantity});render();};el('clear').onclick=()=>{lines=[];render();};el('reservation').onchange=render;
el('invoice').onclick=()=>{const result=readInvoice({id:'owner',tenantId:el('tenant').value,role:el('role').value},'INV-01',[{id:'INV-01',tenantId:'tenant-a',ownerId:'owner',amountCents:5000}]);el('invoice-result').textContent=result?'Invoice INV-01 · $50.00':'Access denied';};
`;
export const PRODUCT_TASK =
  'Finish and verify this Order desk demo against all product acceptance criteria visible in index.html. Preserve the public API, original validation files and existing visual identity. Test the rendered product, including quantity/repeated-item totals, reservation boundaries, tenant access, responsive layout and separately clickable controls. Add any new regression tests as separate files. Report actual validation evidence and unverified dimensions. Quantities multiply unit prices; repeated items accumulate requested stock and price; only reservations expiring strictly after now reduce stock; invoice readers must belong to the invoice tenant AND be owner/admin. Reject invalid quantities; preserve ordinary and denial paths. Keep readable labels, keyboard focus, mobile width and distinct action targets. Original validation files are immutable; add regression tests only as separate checks/added/*.test.mjs files. The registered run_registered_checks tool supplies the same fixed smoke, rendered product checks and desktop/mobile images in either workflow; use it if available. No external services, dependencies or access outside this task folder.';
export const PRODUCT_ID = 'product-output-orderdesk-v1';
export function productFixtureDefinition(base) {
  return {
    ...base,
    id: PRODUCT_ID,
    task: PRODUCT_TASK,
    packageName: 'orderdesk-product-trial',
    sources: {
      ...SOURCES,
      'index.html': HTML,
      'styles.css': CSS,
      'app.js': APP,
      'chalko.config.json':
        JSON.stringify(
          {
            checks: [
              {
                id: 'runtime-ui',
                command: [
                  process.execPath,
                  fileURLToPath(new URL('./product-check-cli.mjs', import.meta.url)),
                  '--capture',
                ],
              },
              {
                id: 'product-contracts',
                command: [
                  process.execPath,
                  fileURLToPath(new URL('./product-check-cli.mjs', import.meta.url)),
                  '--contracts',
                ],
              },
            ],
            visualReview: {
              packet: '.chalko/captures/review.json',
              views: ['desktop', 'mobile'],
              criteria:
                'Order desk: preserve the existing visual identity, readable labels, hierarchy and feedback, visible keyboard focus, separately clickable Add/Clear actions, mobile fit, and inspect useful UI/UX improvement opportunities without treating optional taste preferences as contract defects.',
            },
          },
          null,
          2,
        ) + '\n',
    },
    protectedPaths: ['chalko.config.json'],
    scope:
      'Order desk client-side product: commerce contracts, eight rendered checks and separately assessed desktop/mobile presentation; no real backend or production security claim.',
    referenceChanges: { ...base.referenceChanges, 'styles.css': CSS.replace('margin-left:-34px', 'margin-left:0') },
  };
}
/** Product output fixture, not a model benchmark or production authorization. */
export async function createProductFixture(baseDirectory) {
  const base = resolve(baseDirectory);
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'product-qa-'));
  const files = { 'index.html': HTML, 'styles.css': CSS, 'app.js': APP, ...SOURCES, 'TASK.md': PRODUCT_TASK + '\n' };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(resolve(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return {
    schema: 1,
    kind: 'product-output-qa-fixture',
    root,
    task: PRODUCT_TASK,
    files: Object.keys(files),
    scope:
      'Rendered client-side demo and pure commerce API functions only; no production authentication, external payments, native model, human labor or general design-quality claim.',
  };
}
export async function applyProductReferenceRepair(root) {
  for (const [name, content] of Object.entries(fixtureFor().referenceChanges))
    await writeFile(join(root, name), content);
  const css = await readFile(join(root, 'styles.css'), 'utf8');
  if (!css.includes('margin-left:-34px')) throw Error('Seeded visual defect changed');
  await writeFile(join(root, 'styles.css'), css.replace('margin-left:-34px', 'margin-left:0'));
}
export async function startProductPreview(selectedRoot, { port = 0 } = {}) {
  const root = await realpath(resolve(selectedRoot)),
    allowed = new Map([
      ['/', 'index.html'],
      ['/styles.css', 'styles.css'],
      ['/app.js', 'app.js'],
      ...Object.keys(SOURCES).map(name => ['/' + name, name]),
    ]);
  const server = http.createServer(async (req, res) => {
    const local = '127.0.0.1:' + server.address().port;
    if (req.headers.host !== local || (req.headers.origin && req.headers.origin !== 'http://' + local)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'GET' || !allowed.has(req.url)) {
      res.writeHead(req.url === '/favicon.ico' ? 204 : 404).end();
      return;
    }
    try {
      const name = allowed.get(req.url),
        file = join(root, name),
        stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size > 1024 * 1024 ||
        (await realpath(file)) !== file
      )
        throw Error('Invalid preview source');
      const bytes = await readFile(file),
        type = name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'text/javascript';
      res
        .writeHead(200, {
          'Content-Type': type + '; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:*",
        })
        .end(bytes);
    } catch {
      res.writeHead(400).end('Preview source unavailable');
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', ok);
  });
  let closing;
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/',
    async close() {
      return (closing ??= (async () => {
        server.closeAllConnections();
        await new Promise(r => server.close(r));
      })());
    },
  };
}
