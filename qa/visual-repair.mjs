import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { fingerprint } from '../scripts/chalko/repository.mjs';
import { createTask, runTask, statusReport } from '../scripts/chalko/harness.mjs';
const execute = promisify(execFile),
  sha = bytes => createHash('sha256').update(bytes).digest('hex');
const badLine = '.secondary { transform: translateX(-80px); }',
  goodLine = '.secondary { transform: translateX(0px); }';
const html =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Visual repair fixture</title><link rel="stylesheet" href="/style.css"><body><main><h1>Editor actions</h1><p>Two independent action targets are required.</p><div class="actions"><button class="primary">Save changes</button><button class="secondary">Cancel</button></div></main></body></html>';
const css =
  'body { margin: 32px; font: 16px system-ui; color: #172830; background: #fff; }\n.actions { display: flex; gap: 24px; margin-top: 32px; }\nbutton { flex: none; width: 176px; height: 52px; border: 1px solid #172830; border-radius: 4px; }\n.primary { background: #172830; color: white; }\n' +
  badLine +
  '\n';
function captureProgram(url) {
  const repository = new URL('../scripts/chalko/repository.mjs', import.meta.url).href,
    packageFile = new URL('../package.json', import.meta.url).href;
  return `import assert from 'node:assert/strict';
import{createRequire}from'node:module';import{mkdir,mkdtemp,readFile,writeFile}from'node:fs/promises';import{join}from'node:path';import{createHash}from'node:crypto';
import{inspectRepository}from ${JSON.stringify(repository)};
const sha=b=>createHash('sha256').update(b).digest('hex'),{chromium}=createRequire(${JSON.stringify(packageFile)})(process.env.CHALKO_PLAYWRIGHT_PATH||'playwright');
const before=await inspectRepository(process.cwd()),browser=await chromium.launch({headless:true,channel:process.env.CHALKO_BROWSER_CHANNEL||'chrome'});
let packet;
try{
 const page=await browser.newPage({viewport:{width:640,height:360}}),responses=[],errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('response',r=>{const path=new URL(r.url()).pathname;if(path==='/'||path==='/style.css')responses.push((async()=>({path,status:r.status(),sha256:sha(await r.body())}))());});
 await page.goto(${JSON.stringify(url)});await page.locator('button.secondary').waitFor();
 const boxes=await page.locator('button').evaluateAll(els=>els.map(el=>{const r=el.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom};}));
 assert.equal(boxes.length,2);
 const overlapArea=Math.max(0,Math.min(boxes[0].right,boxes[1].right)-Math.max(boxes[0].x,boxes[1].x))*Math.max(0,Math.min(boxes[0].bottom,boxes[1].bottom)-Math.max(boxes[0].y,boxes[1].y));
 const bytes=await page.screenshot(),bindings=await Promise.all(responses);
 assert.deepEqual(errors,[]);
 for(const[path,file]of [['/','index.html'],['/style.css','style.css']])assert.ok(bindings.some(b=>b.path===path&&b.status===200&&b.sha256===before.fileHashes[file]));
 await mkdir('.chalko/captures',{recursive:true});const folder=await mkdtemp('.chalko/captures/run-'),image=join(folder,'actions.png');await writeFile(image,bytes,{flag:'wx'});
 assert.equal((await inspectRepository(process.cwd())).revision,before.revision);
 packet={schema:1,revision:before.revision,capturedAt:new Date().toISOString(),views:[{id:'actions',path:image.replaceAll('\\\\','/'),sha256:sha(bytes)}],geometry:{overlapArea},observedBindings:bindings};
 const captureText=JSON.stringify(packet);
 await writeFile('.chalko/captures/review.json',captureText);
 console.log(JSON.stringify({sourceStable:true,overlapArea,imageHash:sha(bytes),observedResponseBodiesMatched:true,capturePacketHash:sha(captureText)}));
}finally{await browser.close();}
`;
}
/** Real Chrome/capture processes and repair application; all agent outputs are synthetic. */
export async function verifyVisualRepair() {
  const implementationRoot = fileURLToPath(new URL('../', import.meta.url)),
    implementationRevision = await fingerprint(implementationRoot);
  await mkdir('artifacts', { recursive: true });
  const folder = resolve(await mkdtemp(join('artifacts', 'visual-repair-'))),
    root = join(folder, 'project');
  await mkdir(root);
  await execute('git', ['init', '-q', root], { windowsHide: true, timeout: 15000 });
  await writeFile(join(root, 'index.html'), html);
  await writeFile(join(root, 'style.css'), css);
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname,
      file = path === '/' ? 'index.html' : path === '/style.css' ? 'style.css' : null;
    if (!file) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/html');
      res.end(await readFile(join(root, file)));
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const observations = [],
    counts = { source: 0, visual: 0, diagnosis: 0, proposal: 0 };
  let report;
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    await writeFile(join(root, 'capture.mjs'), captureProgram(url));
    await writeFile(
      join(root, 'chalko.config.json'),
      JSON.stringify({
        checks: [{ id: 'runtime-ui', command: [process.execPath, 'capture.mjs'] }],
        visualReview: {
          packet: '.chalko/captures/review.json',
          views: ['actions'],
          criteria: 'The Save changes and Cancel actions must not overlap at 640 by 360.',
        },
      }),
    );
    const protectedBefore = Object.fromEntries(
      await Promise.all(
        ['index.html', 'capture.mjs', 'chalko.config.json'].map(async p => [p, sha(await readFile(join(root, p)))]),
      ),
    );
    const state = await createTask(root, 'fix', {
      adapter: 'codex',
      trustChecks: true,
      concurrency: 1,
      maxAgentCalls: 12,
      maxIterations: 2,
      maxMinutes: 2,
      timeoutMs: 30000,
    });
    state.syntheticEvaluation = true;
    await runTask(state, {
      invokeAgent: async o => {
        const code = await readFile(join(root, 'style.css'), 'utf8');
        if (o.purpose === 'visual-review') {
          counts.visual++;
          const packet = JSON.parse(await readFile(join(root, '.chalko/captures/review.json'), 'utf8'));
          observations.push({
            revision: state.revision,
            overlapArea: packet.geometry.overlapArea,
            imageHash: packet.views[0].sha256,
            path: packet.views[0].path,
          });
          const broken = code.includes(badLine),
            input = o.imageInputs[0];
          assert.equal(sha(input.data), packet.views[0].sha256);
          return {
            status: 'completed',
            usage: null,
            imageCleanup: { complete: true },
            imageReceipts: [
              { id: 'actions', sha256: sha(input.data), width: 640, height: 360, bytes: input.data.length },
            ],
            text: JSON.stringify({
              reviewedImages: ['actions'],
              improvementReviews: [
                { imageId: 'actions', status: 'reviewed', observation: 'Synthetic improvement coverage.' },
              ],
              opportunities: [],
              assessments: ['layout', 'hierarchy', 'typography', 'readability', 'interaction-affordance'].map(
                dimension => ({
                  imageId: 'actions',
                  dimension,
                  status: broken && dimension === 'layout' ? 'finding' : 'pass',
                  observation: 'Synthetic model response for the independently rendered fixture.',
                }),
              ),
              findings: broken
                ? [
                    {
                      imageId: 'actions',
                      dimension: 'layout',
                      severity: 'high',
                      title: 'Actions overlap',
                      expected: 'Distinct action targets',
                      actual: 'Cancel covers part of Save changes',
                      reproduction: ['Open the fixture at 640 by 360', 'Inspect the action row'],
                    },
                  ]
                : [],
              summary: 'Synthetic visual judgment; model detection accuracy is not measured.',
              limits: ['Real rendering, synthetic agent output.'],
            }),
          };
        }
        if (o.purpose === 'visual-diagnosis') {
          counts.diagnosis++;
          const issues = JSON.parse(o.prompt.split('Visual findings: ')[1].split('\n')[0]);
          return {
            status: 'completed',
            usage: null,
            text: JSON.stringify({
              diagnoses: issues.map(issue => ({
                visualFindingId: issue.id,
                path: 'style.css',
                line: 5,
                sourceHash: sha(code),
                anchor: badLine,
                reason: 'The negative translation shifts Cancel across the declared action gap.',
                reproduction: ['Inspect the secondary transform'],
                evidence: ['style.css:5'],
              })),
              unmapped: [],
              reviewedFiles: ['style.css'],
              reviewedCriteria: [],
              summary: 'Synthetic current-source diagnosis.',
            }),
          };
        }
        if (o.purpose === 'edit-proposal') {
          counts.proposal++;
          return {
            status: 'completed',
            usage: null,
            text: JSON.stringify({
              edits: [{ path: 'style.css', expectedHash: sha(code), content: code.replace(badLine, goodLine) }],
              summary: 'Synthetic bounded repair proposal.',
            }),
          };
        }
        counts.source++;
        const paths = JSON.parse(o.prompt.split('Assigned paths: ')[1].split('\n')[0]);
        return {
          status: 'completed',
          usage: null,
          text: JSON.stringify({
            findings: [],
            reviewedFiles: paths,
            summary: 'Synthetic source review. No native quality inference.',
          }),
        };
      },
    });
    assert.equal(state.status, 'verified');
    assert.equal(observations.length, 2);
    assert.ok(observations[0].overlapArea > 0);
    assert.equal(observations[1].overlapArea, 0);
    assert.notEqual(observations[0].revision, observations[1].revision);
    assert.notEqual(observations[0].imageHash, observations[1].imageHash);
    assert.equal(await readFile(join(root, 'style.css'), 'utf8'), css.replace(badLine, goodLine));
    for (const [p, expected] of Object.entries(protectedBefore))
      assert.equal(sha(await readFile(join(root, p))), expected);
    const status = await statusReport(state);
    assert.equal(status.visualReview.status, 'passed');
    assert.equal(status.metrics.verifiedResolvedFindings, 1);
    assert.equal(status.metrics.tokensPerVerifiedResolution, null);
    const endImplementationRevision = await fingerprint(implementationRoot);
    assert.equal(endImplementationRevision, implementationRevision);
    report = {
      schema: 1,
      implementationRevision,
      endImplementationRevision,
      implementationStable: true,
      node: process.versions.node,
      at: new Date().toISOString(),
      passed: true,
      syntheticAgents: true,
      accountBacked: false,
      providerCalls: 0,
      syntheticResponses: counts,
      observations,
      sourceEdits: 1,
      protectedFilesIntact: true,
      currentGate: status.gate.status,
      scope:
        'Real isolated Chrome capture subprocesses and independent DOM overlap/source-response checks, with synthetic source/vision/diagnosis/proposal responses. Proves host lifecycle and repair plumbing, not native visual detection, general design quality, token savings or human time saved.',
    };
    await writeFile(join(folder, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    await writeFile(
      'artifacts/visual-repair-latest.json',
      JSON.stringify({ folder, passed: true, syntheticAgents: true }, null, 2) + '\n',
    );
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
  return {
    passed: report.passed,
    checks: [
      'Real capture subprocesses show a seeded action overlap changing to zero after one bounded source repair; source responses and fresh image evidence are checked, with synthetic agents and zero provider calls.',
    ],
    folder,
  };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  console.log(JSON.stringify(await verifyVisualRepair()));
