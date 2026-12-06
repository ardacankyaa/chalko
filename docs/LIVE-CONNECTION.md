# Live local project connection

The running CHALKO panel connects to the CHALKO project folder. The panel, browser worker and local MCP proxy share one controller and checkpoint.

## Start

From this repository:

```sh
npm ci
npm run build
npm run dev
```

Open http://127.0.0.1:4173/?mode=live#overview.

The local project card shows the actual project root and review status. **Start browser checks**, **Pause** and **Resume** operate on the controller. Updates appear without importing files. Reload keeps the same disk-backed review. **Return to demo** preserves the live review and restores the separate local demo.

Playwright is a pinned optional dependency. The worker uses installed Chromium when available, otherwise Chrome. Install Chromium with `npx playwright install chromium` if neither is present. `CHALKO_BROWSER_CHANNEL` or `CHALKO_PLAYWRIGHT_PATH` can select an existing environment installation.

For the portable demo without the local service, use `node scripts/serve.mjs`. On the local server, `?mode=demo` disables the live client for that view. The Pages build always remains static.

## What runs

The local browser worker checks all eight panel routes in English desktop and Turkish mobile: HTTP response, heading, browser errors, accessible input labels, viewport overflow and project identity. Screenshots and observations are stored per run and pass. Every actual observation has a unique attempt filename and exclusive write; confirmation, verification, retry and worker restart preserve earlier artifacts. Observation JSON records the job ID and screenshot SHA-256. Scan categories may share one cached observation for the same view. Confirmation opens a fresh browser context. These hashes identify captured bytes; they do not constitute a malicious-storage integrity guarantee.

Two complete clean passes end the configured review. Blocked coverage remains incomplete. These checks do not establish subjective design quality, test every user journey, or replace a coding harness.

The browser worker does not edit source. If a finding needs repair or a decision, it yields. After repairs are authorized, restart the controller with:

```sh
npm run dev -- --allow-repair
```

The coding harness can then claim the queued repair, make the change with its own tools, and report verification evidence. Native permissions still apply.

## Connect the coding harness

To connect a local Codex session, add a project-scoped MCP entry such as:

```toml
[mcp_servers.chalko]
command = "node"
args = ["/absolute/path/CHALKO/scripts/local-mcp.mjs", "--controller-file", "/absolute/path/CHALKO/.chalko/live/controller.json"]
```

Use the actual paths visible to your client and load the trusted project / MCP connection. Other stdio MCP clients can launch the same command with their supported configuration format. The portable review skill still governs discovery, evidence and authorization.

The proxy reads the local descriptor privately; no token belongs in copied settings or the panel. `get_review_state` must show the correct project before work. Its queue is the same queue displayed in the panel.

A browser worker and coding harness cannot claim the same in-flight job. Pause or wait for the browser worker to yield before coding work. A graceful native-proxy disconnect reconciles its unfinished job; interrupted mutations are never blindly replayed.

The legacy standalone MCP and runner commands remain available for other explicitly configured projects. They refuse a checkpoint already owned by this controller.

The local controller preserves the saved scope of reviews started before the panel pages were renamed. It archives a completed legacy review under the checkpoint lock before opening the current scope. For a legacy review that still shows findings or a decision, starting a new run archives the saved review and opens the current scope. If the archive cannot be created safely, the saved review stays available.

When a legacy archive copy is interrupted, the controller can recover an empty reservation or an incomplete JSON file whose bytes match the beginning of the saved checkpoint. It saves the incomplete file separately with an `.interrupted` suffix before publishing the complete archive. If a different archive already occupies that location, the panel displays the path and preserves both files.

## Persistence and recovery

- Live checkpoint: `.chalko/live/review.state.json`.
- Worker intent: the adjacent `.control.json` file.
- Descriptor and private session token: `.chalko/live/controller.json`.
- Completed-run archive: `.chalko/live/runs/`.
- Browser evidence: `.chalko/live/evidence/`.

An armed worker waits for a reported quota deadline, checks again automatically and can resume after controller restart. A user pause clears that intent and wins over retry. Quota tests use controlled results; no real provider quota reset was exercised.

A skill, MCP proxy or local controller cannot wake a stopped native AI client. Executable model selection and unattended model work still require a supported provider adapter / external worker. Current MCP routing remains advisory.

## Local access boundary

The server binds to loopback and fixes its project at startup. Requests cannot choose arbitrary project paths or commands. Local access requires a session token, accepted Host / Origin and fetch metadata; mutations require JSON. The static build contains neither the local API nor its descriptor, evidence or checkpoint.

The design follows [OWASP's CSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) on origin checks, custom request headers and non-simple JSON requests. This is a scoped implementation with tests, not a security certification.

## Verification

The source checkout's `qa/local-connection.mjs` exercises the loopback controller, rendered panel and real stdio proxy with synthetic tasks. `qa/verification-panel.mjs` checks how the panel reports the saved CLI task. Current checked-in results are in `docs/STATUS.md` in the source checkout.
