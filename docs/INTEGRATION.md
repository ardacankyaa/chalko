# Connect an existing project

The primary CHALKO workflow runs directly from your CLI and agent Stop hook without opening any GUI panel: the agent checks compatibility with `chalko preflight`, initializes missing project checks with `chalko init` when needed, previews and installs project hooks with explicit user permission (`chalko install-hooks`), and receives gate findings or human-decision prompts back in the same agent session via `chalko gate` and `chalko status --json`. Target-app browser and screenshot inspection runs directly from the CLI/target E2E checks without CHALKO's panel.

For CHALKO's own optional local panel and MCP browser queue, see the optional setup section below and the [live controller connection](LIVE-CONNECTION.md).

## 1. CLI-first setup (primary path)

From the target repository (replace `chalko` with `node '<CHALKO folder>/scripts/chalko.mjs'` if not linked globally):

1. **Check compatibility and discover checks** (no model calls or project checks run):
   ```sh
   chalko preflight /path/to/existing-app --agent claude
   ```
2. **Initialize project checks if needed** (preview first, write only with confirmation):
   ```sh
   chalko init /path/to/existing-app
   chalko init /path/to/existing-app --write
   ```
3. **Preview and install the Stop hook within granted permission**:
   ```sh
   chalko install-hooks /path/to/existing-app --harness claude --dry-run
   chalko install-hooks /path/to/existing-app --harness claude --trust-checks
   ```
   Omit `--trust-checks` if checks have not been approved yet; see [COMPLETION-GATE.md](COMPLETION-GATE.md) for `--harness codex` and `--harness antigravity` and policy pinning (`chalko.config.json`).
4. **Complete, repair, and surface human decisions in-session**:
   When the coding agent tries to finish, the Stop hook runs `chalko gate --harness <name>`. Failed checks return actionable findings (`decision: "block"`) so the agent repairs within bounds and re-verifies. Unapproved checks, mid-session policy mismatches, quota limits, or uncertain outcomes allow the turn with an explicit in-session message explaining what was verified and what decision is needed. Full machine-readable evidence stays in `chalko status /path/to/existing-app --json` and local checkpoints (see [CLI reference](CHALKO.md)).

## Choose the connection

| Piece                      | What it does                                                           | What it cannot do                                                   |
| -------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| CLI + Stop hook (`gate`)   | Primary path: preflight, deterministic checks, repair handoff          | Bypass host approvals or execute unapproved checks                  |
| harness-review skill       | Teaches discovery, evidence, confirmation and verification             | Persist or wake a stopped host by itself                            |
| MCP queue bridge           | Optional: gives a connected agent a work unit and records its evidence | Browse your app, change the host model or bypass host permissions   |
| Your coding harness        | Uses its own file, browser and test tools                              | Gain tools or access merely by copying a skill                      |
| External adapter + worker  | Can execute configured model routing and retry after quota             | Reuse a chat subscription as a generic API without supported access |
| Local panel / GitHub Pages | Optional local diagnostics/demo viewer and setup generator             | Replace the primary CLI/hook flow or execute a local MCP server     |

Use the **CLI + Stop hook** workflow first. Add the optional local panel or MCP queue bridge only when you want the browser review queue UI or diagnostics viewer, and add an external adapter only when you need executable routing or unattended wake-up.

## Optional local panel & MCP queue setup

The generator in **Connect a project** does not install files in your project automatically; it produces text for you to review, copy or download. Start with read-only review.

### Optional step 1: Prepare a project-specific review contract

Open **Connect a project** in the panel. Enter the actual paths of your CHALKO clone and existing application. They must be paths visible to the machine running the harness, including WSL / remote workspace differences.

Enter the running app URL, first route and review goal. After generating, choose **Download setup guide** to get one Markdown file with a preview command, all five artifacts, merge instructions and a connection check. The guide's commands use `chalko`; it also gives the source-checkout form by absolute path, `node '<CHALKO folder>/scripts/chalko.mjs'`, for a checkout that is not linked. The command examples below use `chalko` in the same way. Edit the form and generate again whenever the paths or scope change.

The five artifacts are:

- `.chalko/review.config.json`
- The selected harness's skill or rule file
- A project-scoped MCP entry
- A `.gitignore` addition
- A first-review prompt

Replace the example acceptance criterion before starting. Extend `areas` to include actual routes, roles, viewports and empty / error / success states. The first route is only a starting item, not automatically complete discovery of your application.

```json
{
  "mode": "adapter",
  "project": {
    "root": "/absolute/path/to/existing-app",
    "baseUrl": "http://localhost:3000/"
  },
  "goal": "Review checkout without modifying source files.",
  "areas": [
    {
      "id": "checkout-mobile",
      "label": "Checkout · mobile · customer",
      "path": "/checkout",
      "role": "customer test account",
      "viewport": { "width": 390, "height": 844 },
      "state": "payment error",
      "risk": "high",
      "acceptance": ["Repeated clicks must create at most one payment."]
    }
  ],
  "policy": {
    "cleanPasses": 2,
    "maxPasses": 6,
    "maxCalls": 80,
    "maxRepairAttempts": 2,
    "autoRepair": false
  }
}
```

No credentials belong in this file. Provide test accounts through your harness's existing approved mechanism. Ignore the local `.chalko/` directory unless you deliberately curate records for sharing.

### Optional step 2: Install instructions and the native MCP entry

With the npm CLI on your PATH, use `chalko mcp --config /absolute/path/existing-app/.chalko/review.config.json --state /absolute/path/existing-app/.chalko/review.state.json`. Keep both paths absolute because the client chooses the working directory. Without `--state`, the checkpoint defaults to `.chalko/mcp-review.json` in that directory.

Plain `chalko mcp` always starts in discovery mode. It accepts `initialize`, `ping` and `tools/list` and rejects all tool calls until restarted with `--config`. The standalone `node scripts/mcp-server.mjs` also supports discovery in an empty folder. For compatibility, that script still looks for `demo.config.json` and then `harness.config.json` in its working directory. A missing explicit config or an invalid config fails startup.

Merge the entry into existing configuration; do not overwrite unrelated servers or instructions.

| Harness                     | Skill / instructions                             | Project MCP configuration                                                                                                                                                 |
| --------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex                       | `.agents/skills/harness-review/SKILL.md`         | `.codex/config.toml` in a trusted project (interactive hooks via `.codex/hooks.json`; headless `codex exec` does not fire passive hooks and requires `chalko supervisor`) |
| Claude Code                 | `.claude/skills/harness-review/SKILL.md`         | `.mcp.json`                                                                                                                                                               |
| Antigravity CLI / App / IDE | `.agents/skills/harness-review/SKILL.md`         | `.agents/mcp_config.json` under `mcpServers.chalko`                                                                                                                       |
| Cursor                      | `.cursor/rules/harness-review.mdc`               | `.cursor/mcp.json`                                                                                                                                                        |
| DeepSeek Harness            | Portable `harness-review` skill or review prompt | `chalko.cordis.yml` passed with `--patch`                                                                                                                                 |
| OpenCode 1                  | Portable `harness-review` skill or review prompt | `opencode.json` under `mcp.chalko`                                                                                                                                        |
| OpenCode 2                  | Portable `harness-review` skill or review prompt | `opencode.jsonc` under `mcp.servers.chalko`                                                                                                                               |
| OMP (Oh My Pi)              | Portable `harness-review` skill or review prompt | `.omp/mcp.json` under `mcpServers.chalko`                                                                                                                                 |
| Other                       | Supported skill / instruction mechanism          | Adapt to the client's own stdio schema                                                                                                                                    |

Codex uses a TOML table, not the generic `mcpServers` JSON object:

```toml
[mcp_servers.chalko]
command = "node"
args = ["/absolute/path/CHALKO/scripts/mcp-server.mjs", "--config", "/absolute/path/existing-app/.chalko/review.config.json", "--state", "/absolute/path/existing-app/.chalko/review.state.json"]
```

Claude Code and Cursor use a JSON entry under `mcpServers`; the generator produces their native project file paths and absolute argv values.

Antigravity uses that JSON shape in `.agents/mcp_config.json`. After reloading Customizations in the CLI, App or IDE, confirm the loaded project and tools. The generated setup guide previews `install-hooks <project> --harness antigravity --trust-checks --dry-run`. Review the checks before removing `--dry-run`, then trust the workspace and inspect the [completion gate](COMPLETION-GATE.md) in `.agents/hooks.json`. A Stop continuation returns failures to the same running agent within the gate's bounds.

The Antigravity gate runs checks only when no `--agent` is selected. Native CLI source review requires `--agent antigravity --model gemini-3.8-flash-low` on Windows x64 with the pinned Google CLI 1.5.3 build at its default installation path. Requests run serially with inline source context. Fix mode can use read-only proposals for the host to apply.

Provider usage and internal calls are unknown. Native qualification covers neither token or cost caps, account-principal binding, nor automatic quota recovery. Intrinsic `send_message` can remain available with `tools: []`. An observed tool attempt disqualifies the native turn. Desktop hook execution and App continuation require separate qualification. Gemini API and Vertex use separate credentials and adapters. Product quality and token efficiency require separate evidence.

[Official MCP configuration](https://antigravity.google/docs/mcp) · [Workspace discovery](https://antigravity.google/docs/customization-discovery) · [Hooks](https://antigravity.google/docs/hooks)

The browser queue and the repository gate have separate completion states. The connected agent supplies the browser and other permitted tools. Continuing after the host stops requires an external runner. Model selection stays with the host.

For future App continuation, the vendor documents [sidecars](https://antigravity.google/docs/sidecars/) with `agentapi send-message <conversation_id> <prompt>`. That is an App-only capability, separate from IDE and CLI. The documented sidecar locations and explicit enablement live in global configuration; this setup does not write or enable them. A project-held plugin preview alone does not establish a running supervisor. Before implementing automatic continuation, CHALKO still needs qualified App quota/reset metadata, binding to the authorized project and conversation, pause and deadline checks, and reconciliation of uncertain message delivery. CLI quota metadata cannot silently stand in for that App contract.

DeepSeek Harness loads the generated patch with `dsh --profile tui --patch ./chalko.cordis.yml`. Use your configured model in that profile. OpenCode loads its project entry and OMP can reload with `/mcp reload`. Select the provider and API model in your client. The generated files contain local paths only. [DeepSeek CLI flags](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.md) · [DeepSeek MCP](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/mcp.md) · [OpenCode MCP](https://opencode.ai/docs/mcp-servers/) · [OMP MCP](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md)

The server process records state only at its configured checkpoint path. The connected coding agent performs the application inspection. Native workspace trust, MCP approvals, browser access and tool permissions continue to apply.

### Optional step 3: Verify before reviewing

Reload the MCP connection in your client. Confirm that these tools are visible:

- `get_review_state`
- `claim_review_job`
- `report_review_result`
- `report_review_quota`
- `set_review_paused`

Call `get_review_state`. Check `project.root`, `project.baseUrl`, `goal`, `areas` and `policy.autoRepair`. A connection to the wrong project is a blocker.

The server rejects a checkpoint whose target / goal / declared areas differ from the requested config. Use a separate state file for a changed scope. Do not attach the same state file to two harnesses or a worker simultaneously.

### Optional step 4: Run the first review

Use the generated first-review prompt. The intended sequence is:

1. Load the skill and project instructions.
2. Read `get_review_state`.
3. Call `claim_review_job`.
4. Inspect its returned `context.project` and `context.area` using the host's available tools.
5. Call `report_review_result` with the exact job ID and evidence.
6. Repeat until the controller has no eligible work.

A discovery result has `findings: []` when nothing is observed; findings need a stable key, title, severity, expected / actual behavior, evidence and reproduction steps. See [ADAPTER-PROTOCOL.md](ADAPTER-PROTOCOL.md).

Without browser or test tools, the host should report blocked coverage rather than inventing a successful review. Visual evaluation also needs your design criteria and references; the MCP queue alone supplies no aesthetic judgment.

### Optional step 5: Authorize repairs separately

The generated MCP launch omits `--allow-repair`. It creates a review-only queue and stops with confirmed findings before repairs.

After the user authorizes repair, an operator may add `--allow-repair` to that project's server args and reload the connection. The server updates repair permission and resumes specifically a repair-authorization wait. Removing the flag revokes repair permission, including queued repairs. This flag does not bypass native file or tool approvals.

Unknown errors, missing model capacity and changed scope remain separate blockers.

## Quota, routing and the panel

In MCP mode, routing is advisory: the server cannot change a client's active model. A stopped client cannot be awakened by this server or by the skill.

For unattended retries and executable routing, implement a trusted command adapter with [ADAPTER-PROTOCOL.md](ADAPTER-PROTOCOL.md), configured real model IDs and supported effort levels, then use `scripts/runner.mjs --config YOUR_CONFIG --state YOUR_STATE --watch`. Do not run it on the MCP checkpoint concurrently.

The static panel can import an exported checkpoint. Imported and fetched snapshots are read-only, including demo-mode records: the panel does not recover, replay or execute their jobs. The project, goal and source appear on Overview. Snapshots use tab-scoped sessionStorage and survive reload; Return to demo restores the prior local demo. If storage is unavailable, a temporary-view notice explains that reload will discard the view. The original disk checkpoint is unchanged.

The panel is not a live local MCP controller and cannot open project files from a GitHub Pages origin. GitHub control remains a separate demo-only reference workflow in this version.

## What has actually been checked

The generator, native config syntax, context propagation, queue semantics and stdio protocol are tested locally with a disposable fixture project. The fixture's application file must remain unchanged. No existing user application is connected. No paid model calls are made.

Codex, Claude Code and Cursor native UI sessions have not been exercised end to end; availability of their tools and approvals remains client-dependent.

## Official references

- [Codex skills](https://learn.chatgpt.com/docs/build-skills)
- [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- [Claude Code skills](https://code.claude.com/docs/en/skills)
- [Claude Code MCP](https://code.claude.com/docs/en/mcp)
- [Cursor rules](https://cursor.com/docs/rules)
- [Cursor MCP](https://cursor.com/docs/mcp)

## Locally qualified OpenCode CLI review and proposal repair

The `opencode` adapter is qualified against the pinned OpenCode `v1.18.31` source and installed Windows CLI binary for bounded, tool-free inline source reviews and read-only edit proposals. Choose one of these explicitly allowlisted anonymous model IDs: `opencode/big-pickle`, `opencode/ling-3.0-flash-fin-free`, `opencode/mimo-v2.5-free`, `opencode/nemotron-3-ultra-free` or `opencode/nemotron-3.5-lightning-free`. The provider's anonymous model availability can change. CHALKO starts OpenCode in a private deny-all runtime, disables inherited project configuration, and passes no host credentials or project MCP/tools. Each call goes through an authenticated loopback relay that accepts only the selected model and saved native session, strips OpenCode's placeholder bearer header, and forwards to the fixed anonymous completion endpoint. CHALKO applies an accepted exact-hash proposal and runs the project's required checks itself. Native file tools, visual review and UX review are unsupported. Usage telemetry is unknown, so `--max-tokens` and effort variants are unavailable.

```sh
chalko audit /path/to/project --agent opencode --model opencode/big-pickle --trust-checks
chalko fix /path/to/project --agent opencode --model opencode/big-pickle --repair-strategy proposal --trust-checks --background
```

The relay saves a trustworthy `Retry-After` deadline with the native session. The supervisor can retry that session when the deadline passes. Billing and rate limits without a deadline require operator inspection. Quota behavior has local synthetic-upstream coverage. Provider usage and natural subscription recovery remain unqualified. [OpenCode v1.18.31 source](https://github.com/anomalyco/opencode/tree/v1.18.31) · [OpenCode CLI reference](https://opencode.ai/docs/cli/commands)

## API-backed CLI review and repair

The `api` adapter sends a bounded source or image snapshot to an OpenAI-compatible Chat Completions endpoint. Choose a model with `--model` or `CHALKO_API_MODEL`. Use `--fast-model` and `--deep-model` to assign other models to those roles. The standard model is the fallback. Pass effort flags only for models that support the requested level.

Set `CHALKO_API_BASE_URL` to the provider base URL, including its API version prefix if required. The default is `https://api.deepseek.com`. Supply `CHALKO_API_KEY` in the invoking process environment. `DEEPSEEK_API_KEY` is accepted only at the official DeepSeek origin. Local HTTP endpoints are accepted on loopback. The checkpoint records the endpoint and model policy. Start a new task when changing endpoints. Choose an endpoint authorized to receive the inspected code and screenshots. [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)

```sh
chalko audit /path/to/project --agent api --model deepseek-flash --trust-checks --watch
chalko fix /path/to/project --new --agent api --model deepseek-flash --trust-checks --background
chalko status /path/to/project
```

API reviewers receive bounded source snapshots. A scope with missing required context stays unverified. Image review requires a model and endpoint that accept image inputs. API repair uses the existing bounded proposal mechanism with expected source hashes and protected validation files. CHALKO applies allowed edits and runs checks locally.

A rate limit with a valid `Retry-After` deadline puts the same task in `waiting_limit`. Watch mode or the background supervisor retries it after that deadline using the saved model policy. Deadline-based waits and recognized headerless throttles share a limit of three quota waits between successful calls. Without a usable server deadline, official DeepSeek HTTP 429 responses and compatible responses with an explicit `rate_limit_exceeded` code use local delays of 5, 15 and 45 seconds. The checkpoint preserves the retry count across process restarts. A further throttle blocks the task for inspection. Local delays describe the retry policy; a provider reset requires provider evidence. Credit limits, billing limits and unclassified HTTP 429 responses without a usable deadline require attention. A retry is a fresh API request for the persisted task. Token totals come from the provider response. Missing usage remains unknown. [DeepSeek error codes](https://api-docs.deepseek.com/quick_start/error_codes/)

The DeepSeek Harness, OpenCode and OMP MCP settings connect their own configured API model to the review queue. The CLI API adapter is the autonomous verification and repair path. Automatic Stop hooks for these three hosts require a separate native integration.

### Hold an API harness request across a temporary rate limit

Run `chalko api-bridge` with the upstream `CHALKO_API_BASE_URL` and API key environment above. Set `CHALKO_BRIDGE_TOKEN` to a separate random token of 24–200 letters, digits or URL-safe punctuation. For a harness that allows a custom OpenAI-compatible Chat Completions provider, use `http://127.0.0.1:4147/v1` and supply the bridge token as its provider key. The upstream API key stays in the bridge process.

For each incoming Chat Completions request, the bridge keeps that request open and retries only explicit temporary 429 responses. It honors a usable `Retry-After` within the request timeout, otherwise uses the same bounded backoff for known temporary throttles without a usable header. It forwards billing and unknown limits without a retry, and stops if the client disconnects. `--port` and `--timeout-seconds` can override port 4147 and the 180-second timeout. Successful streamed responses pass through. The bridge keeps that request in memory; both processes and the client request must remain alive. Persistent CLI tasks continue to use `--agent api --background` to durably resume the CHALKO review/repair task. OpenCode documents `opencode run --session <id>` for continuing an OpenCode session. Local CLI checks cover the direct API task, connected bridge requests and the separately qualified five-model OpenCode adapter; they do not establish live provider recovery. [OpenCode CLI reference](https://opencode.ai/docs/cli/commands)
