<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand-wordmark-dark.svg">
    <img src="docs/brand-wordmark.svg" width="236" height="48" alt="CHALKO">
  </picture>
</h1>

[![Verify](https://github.com/ardacankyaa/chalko/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ardacankyaa/chalko/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ardacankyaa/chalko)](https://github.com/ardacankyaa/chalko/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![M8ven Score](https://m8ven.ai/badge/mcp/ardacankyaa-chalko-8zfpqx?v=29eb9c7cb22d9f4c5bd40eb50e445e90)](https://m8ven.ai/mcp/ardacankyaa-chalko-8zfpqx?s=readme)

**English** · [Türkçe](https://github.com/ardacankyaa/chalko/blob/main/README.tr.md) · [Website](https://ardacankyaa.github.io/chalko/)

**The completion gate for coding agents.**

> Your coding agent says it’s done. CHALKO makes it show the evidence.

[Watch the 20-second film — Show me the receipt](https://ardacankyaa.github.io/chalko/#demo) · [Install](#install) · [Quick start](#quick-start) · [Share feedback](https://github.com/ardacankyaa/chalko/issues/1)

The film illustrates the Stop hook. The agent writes a checkout calculation that returns $4 instead of $20. CHALKO sends the failed test back to the same agent, which corrects the code. CHALKO runs the test again.

[Watch the 63-second PowerShell replay](https://ardacankyaa.github.io/chalko/#real-run) of three real gate responses to simulated Stop events. We edited the code by hand without calling a model.

When a coding agent tries to stop, Chalko runs authorized project checks and inspects configured evidence, such as displayed report totals, slide readability, or browser journeys. It sends actionable failures into the **same agent session** within the configured continuation limits. The report names the evidence behind **Verified** and any limits on its coverage.

### Why go beyond a test script?

A passing test can hide a change to the test itself. CHALKO flags changes to protected checks, can inspect rendered pages in Chrome, and limits how many times the agent can continue.

- **Runs inside the agent you already use.** Claude Code, Codex and Antigravity call Chalko through their Stop hook; no new chat window, no hosted service.
- **Deterministic first.** A standard hook install runs authorized checks without calling a reviewer. `--agent` and `--focused-review` opt into source review. Configured visual review can run independently.
- **[Polish](docs/COMPLETION-GATE.md#polish).** Set `visualReview.polish` and choose a visual reviewer to check whether users can see what changed and what to do next. The report links each task outcome to a specific view.
- **Evidence and limits.** The gate records what passed, what remains open, and where it could not complete verification.
- **Bounded continuations.** The gate limits continuation rounds, reviewer calls and active review time. For Claude Code and Codex, `--max-agent-tokens` estimates whether another host turn fits the request budget. A turn already running can exceed that budget.

## How it works

```text
you ask the agent ──► agent edits ──► agent tries to stop
                                          │
                                          ▼
                                the Stop hook runs
                   checks · rendered UI · configured security scan
                         (optional) source and visual review
                                          │
                 ┌────────────────────────┼──────────────────────────┐
                 ▼                        ▼                          ▼
           all evidence passes     fixable defects found     needs a person
             → Verified          → sent back to the agent   → Needs review / Blocked,
                                   (bounded rounds)            with the reason
```

Problems Chalko measured _before_ the request count too: they are defects in the output being delivered, so they go back to the agent once per cycle. Use `--report-preexisting` if you only want them reported.

## What Chalko checks

Each check runs only when the project has it or you turn it on. The report says which ones ran.

| Area                      | What happens                                                                                                                                                                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project checks            | Test and build scripts are discovered (or declared in `chalko.config.json`) and run only after you pass `--trust-checks`. A failure goes back with the command and a log excerpt.                                                                    |
| Regression tests          | A behavior file the agent changed needs a test that imports it and runs under a required check.                                                                                                                                                      |
| Protected validators      | If the session edits tests, checks, hook settings, review criteria or dependency manifests, the gate flags the change instead of trusting the edited check.                                                                                          |
| Rendered UI (`chalko:ui`) | Pages open in real Chrome at desktop and mobile sizes. Chalko measures text contrast (WCAG AA), touch-target size, overflow, overlapping controls, unnamed controls, missing alt text and focus indicators, and reports exactly which elements fail. |
| Declared content          | Displayed report totals are compared with their declared data source; slides are checked for clipped text and a 14 px minimum rendered font size.                                                                                                    |
| Browser journeys          | `*.journey.json` files describe clicks, typing and expected text; the gate runs them and an agent can add new ones for the flows it fixed.                                                                                                           |
| Security scan             | An offline scan for secrets, agent supply-chain risks, re-exposed data, runtime hardening and dependency problems, with text, JSON or SARIF output (`chalko scan`). It can run as a gate check.                                                      |
| Data quality              | Declared training or report data is checked for generated markers, junk, repeated rows and conflicting labels.                                                                                                                                       |
| Source review             | Optional: a reviewer model in a fresh context reviews the changed code (`--agent`, `--focused-review`).                                                                                                                                              |
| Visual review             | Optional: a reviewer model judges screenshots against your `DESIGN.md` or `BRIEF.md`.                                                                                                                                                                |

Around the checks:

- **Budgets.** Continuation rounds, reviewer calls, active review time and, for Claude Code and Codex, an estimated host-token budget.
- **Permissions.** `install-hooks` pre-approves only the exact trusted checks and read-only Git, in project-local settings. `--guard-destructive` adds an opt-in tripwire for destructive shell commands.
- **Evidence.** `.chalko/gate-report.md`, `chalko status --json` and a shareable Markdown evidence card (`chalko status --card`). `chalko accept` lets a person accept a finding once.
- **Without a hook.** `chalko audit`, `fix` and `resume` run the same checks as resumable CLI tasks, with quota waits and a local supervisor. An MCP server, an optional local panel, OpenCode and Chat Completions adapters and an [adapter protocol](docs/ADAPTER-PROTOCOL.md) cover other setups. `chalko integrity` signs and verifies file manifests (experimental).

## Supported agents and platforms

| Agent       | Stop hook                                     | Notes                                                                                                   |
| ----------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Claude Code | Project hook in `.claude/settings.local.json` | Native A/B runs recorded with Sonnet 5.5 and Opus 5.5.                                                  |
| Codex       | Interactive hook in `.codex/hooks.json`       | Headless `codex exec` runs use the supervisor. Native A/B runs recorded with Codex models.              |
| Antigravity | Project hook in `.agents/hooks.json`          | Deterministic checks by default; model work is qualified for one pinned CLI build and model on Windows. |

Native agent runs so far were recorded on Windows x64; `chalko preflight --verbose` shows what is qualified for your client version. The CI workflow runs the full test suite on Linux, macOS and Windows with Node.js 22 and 24.

## Install

Requires Node.js 22 or newer and Git.

Playwright is an optional runtime dependency. CHALKO uses it to launch Chrome for rendered UI checks, browser journeys and screenshots. You can run project tests and builds through the CLI without Playwright.

Install or update [Chalko from npm](https://www.npmjs.com/package/@ardacankyaa/chalko) with the following commands.

```sh
npm install -g @ardacankyaa/chalko
chalko --version
```

The same package is available from [GitHub Releases](https://github.com/ardacankyaa/chalko/releases/tag/v1.0.2).

Before `npm uninstall -g @ardacankyaa/chalko`, remove its hooks from your projects with `chalko install-hooks . --harness all --uninstall`.

**Try it in your project** with `chalko preflight . --checks-only`. This previews discovered checks without running them or installing hooks. [Choose your agent and copy the hook preview](https://ardacankyaa.github.io/chalko/#compatibility).

<details>
<summary>Install from source instead</summary>

```sh
git clone https://github.com/ardacankyaa/chalko.git
cd chalko
npm ci
npm link          # puts `chalko` on your PATH
chalko --version
```

Without `npm link`, run `node <chalko folder>/scripts/chalko.mjs` instead of `chalko`. Installed hooks store the path to `chalko.mjs`; if you move the folder later, run `chalko doctor . --hooks-only` or reinstall the hooks.

</details>

## Quick start

Run these from the project you want the agent to work on.

**1. Preview what Chalko sees.** The preview inspects the setup without running project checks or calling a model.

```sh
chalko preflight . --entry gate --agent claude --checks-only
```

It lists discovered files, required checks, rendered UI targets, hook health and the minimum call budget. If your project has custom test scripts or pages other than `index.html`, run `chalko init .` to preview a `chalko.config.json`.

**2. Install the Stop hook.** Preview the change first, then write it.

```sh
chalko install-hooks . --harness claude --trust-checks --dry-run
chalko install-hooks . --harness claude --trust-checks
```

Choose `claude`, `codex` (interactive), `antigravity`, or `all`. `--trust-checks` authorizes project checks. Add `--verify` to test the hook with an isolated synthetic Stop and no model call. For Claude Code and Codex, `--prompt-evidence` provides configured UI, security or data-quality findings with the first prompt.

**3. Work with your agent as usual.** When it tries to finish, the gate runs and either lets it stop or sends the open items back.

**4. Inspect the result.**

```sh
chalko status .
chalko status . --json
chalko status . --card
```

`--card` prints a shareable Markdown evidence card. The full report for the last stop is in `.chalko/gate-report.md`.

To check or remove hooks later:

```sh
chalko doctor . --hooks-only
chalko install-hooks . --harness all --uninstall
```

### Run checks without an agent

```sh
chalko audit . --checks-only --trust-checks
```

`audit` creates a CLI task in `.chalko/task.json`. While that task is not Verified, the Stop hook leaves the folder to it; run `chalko archive .` to hand the folder back to the gate, or `chalko resume .` to finish the task.

| Exit | Result           | Meaning                                                                   |
| ---- | ---------------- | ------------------------------------------------------------------------- |
| 0    | Verified         | Required checks and declared review scopes have current passing evidence. |
| 2    | Needs review     | Checks, reviews, or a human decision remain open.                         |
| 3    | Blocked          | An execution or interrupted-work blocker must be resolved first.          |
| 1    | Invocation error | Invalid command, folder, or configuration.                                |

## Optional MCP server

After the global install, run `chalko mcp` for stdio discovery. It waits for JSON-RPC on stdin. Clients can initialize, ping and list the five review tools. Without `--config`, every tool call returns an error and the server opens no checkpoint or lock.

To use the tools, copy [review.config.json](examples/review.config.json) to your project's `.chalko/review.config.json`. Set `project.root`, `project.baseUrl`, the goal and the areas to review. Replace `/work/app` with your absolute project path below.

For [Claude Code](https://code.claude.com/docs/en/mcp), run this from the project folder.

```sh
claude mcp add --transport stdio --scope local chalko -- chalko mcp --config "/work/app/.chalko/review.config.json" --state "/work/app/.chalko/review.state.json"
```

For other stdio clients that use `mcpServers`, merge this entry into their configuration.

```json
{
  "mcpServers": {
    "chalko": {
      "command": "chalko",
      "args": [
        "mcp",
        "--config",
        "/work/app/.chalko/review.config.json",
        "--state",
        "/work/app/.chalko/review.state.json"
      ]
    }
  }
}
```

Reload the connection and call `get_review_state` to confirm the target and goal. The host performs the review. Repair jobs require explicit `--allow-repair` permission. See the [integration guide](docs/INTEGRATION.md) and [Node launch example](examples/mcp.config.json) for clients that need an absolute script path.

## What it has caught in measured runs

Chalko is tested with paired runs: the same task, the same model and the same limits, once with the agent alone (A) and once with the Chalko gate (B), scored by an independent checker the agent never sees. A selection, 3 pairs each:

| Task (defect nobody mentioned)                    | Agent alone | With Chalko | Tokens, B vs A |
| ------------------------------------------------- | ----------- | ----------- | -------------- |
| Page with a reflected XSS outside the edited code | 0/3 fixed   | 3/3 fixed   | about 1.0×     |
| Sentiment model trained on junk and marked rows   | 0/3 fixed   | 3/3 fixed   | about 2×       |
| Sales report showing a wrong net total            | 0/3 fixed   | 3/3 fixed   | about 1.1×     |
| Slide deck with 7px text                          | 0/3 fixed   | 3/3 fixed   | about 2×       |
| Generic "AI-styled" deck against a calm brief     | 0/3 fixed   | 3/3 fixed   | about 2–3×     |

Both Codex and Claude Code (Sonnet 5.5) were used. These are small, synthetic tasks: they show the mechanism works, not that every defect is caught. Failed and partial runs are kept in the [evidence record](https://github.com/ardacankyaa/chalko/blob/main/docs/EVIDENCE.md) alongside these.

Stronger models narrow the gap. On the same five tasks, Chalko turned 0/3 into 3/3 in 4 of 5 tasks on Claude Opus 5.5 and in 3 of 5 on GPT-6.2 Sol, at about 1.0–2.6× tokens including the reviewer. All three stronger models fixed the XSS without Chalko, and Gemini 4 Neon passed every task without it (two tasks with a single pair). With Chalko, Sol still failed the AI-styled deck (0/3, up to 3.7× tokens) because its own visual reviewer missed the problem: model-judged review is only as good as the reviewer model.

## Configuration

Chalko works without configuration for common Node.js and static-page projects. A `chalko.config.json` in the project root can declare checks, pages and viewports, slide frames, data-quality rules, review criteria files and the visual-review preset. See the [completion gate reference](docs/COMPLETION-GATE.md) for every option and the [integration guide](docs/INTEGRATION.md) for connecting an existing project.

## Documentation

| Guide                                                      | What it covers                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------ |
| [Integration guide](docs/INTEGRATION.md)                   | Connecting a project, choosing a harness, MCP and API routes |
| [Completion gate](docs/COMPLETION-GATE.md)                 | How a stop is decided, every gate option, budgets, limits    |
| [CLI reference](docs/CHALKO.md)                            | `audit`, `fix`, `resume`, review context and discovery rules |
| [Security and protection](docs/SECURITY-AND-PROTECTION.md) | The offline security scan, protected files, integrity checks |
| [Adapter protocol](docs/ADAPTER-PROTOCOL.md)               | Writing an adapter for another agent or harness              |
| [Local panel](docs/LIVE-CONNECTION.md)                     | The optional browser panel for diagnostics and demos         |

## Limits

- Verification covers the configured checks, declared review scopes, and the pages and viewports actually measured. `dataQuality` findings inform the first round and are advisory.
- Model-based reviews use tokens. A checks-only gate reports any source-review coverage gaps.
- Native harness support is qualified per client version; `chalko preflight --verbose` shows what is qualified on your machine.
- Known open limits are listed on the [status page](https://github.com/ardacankyaa/chalko/blob/main/docs/STATUS.md); native runs, failures included, in the [evidence record](https://github.com/ardacankyaa/chalko/blob/main/docs/EVIDENCE.md); the design in the [architecture overview](https://github.com/ardacankyaa/chalko/blob/main/docs/ARCHITECTURE.md); release notes in the [changelog](https://github.com/ardacankyaa/chalko/blob/main/CHANGELOG.md).

## Contributing

Bug reports, fixes and new adapters are welcome. Read the [contributing guide](https://github.com/ardacankyaa/chalko/blob/main/CONTRIBUTING.md) before opening a pull request, and report security problems privately as described in the [security policy](https://github.com/ardacankyaa/chalko/blob/main/SECURITY.md). Everyone taking part is expected to follow the [code of conduct](https://github.com/ardacankyaa/chalko/blob/main/CODE_OF_CONDUCT.md).

See the [privacy policy](PRIVACY.md) for local records, model inputs, browser captures and deletion.

## License

Copyright 2026 Arda Çankaya. Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for third-party notices.

Chalko is an independent project. It is not affiliated with, sponsored or endorsed by Anthropic, OpenAI, Google or any other company whose products it works with. Claude, Claude Code, Codex, GPT, Gemini, Antigravity and other product names are trademarks of their respective owners and are used only to describe compatibility.
