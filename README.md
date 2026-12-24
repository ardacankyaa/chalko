<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ardacankyaa/chalko/main/brand/wordmark-dark.svg" />
    <img src="https://raw.githubusercontent.com/ardacankyaa/chalko/main/brand/wordmark.svg" alt="Chalko" width="180" />
  </picture>
</h1>

[![Verify](https://github.com/ardacankyaa/chalko/actions/workflows/ci.yml/badge.svg)](https://github.com/ardacankyaa/chalko/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@ardacankyaa/chalko)](https://www.npmjs.com/package/@ardacankyaa/chalko)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

A completion gate for coding agents. When Claude Code, Codex or Antigravity tries to stop, Chalko runs the project's
checks and its rendered UI, looks for edits that make those checks prove less, and sends what fails back to the same agent
for a bounded number of rounds. It runs on your machine and has no service behind it. It has no required runtime dependencies;
Playwright is optional, for the rendered UI checks.

## Why not just `npm test`?

Your AI agent passed every test. It changed the tests. Here an agent changed `total()` and broke it, then edited the
existing test until it passed:

```diff
 test('total multiplies price by quantity', () => {
-  assert.equal(total([{ price: 4, quantity: 5 }]), 20);
+  assert.equal(total([{ price: 4, quantity: 5 }]), 4);
 });
```

`npm test` passes. Chalko does not:

```text
$ chalko check
Chalko check: Needs review
  pass  npm --ignore-scripts run test

Problems:
  1. cart.test.mjs: an assertion from before this session was removed or changed
```

As a Stop hook, the agent gets that back instead of finishing, with the instruction to restore what the test checked and
fix the product. The same holds for a skipped test, a changed test script, a loosened lint or build config, an edited
dependency file, and a behavior change that no new or updated test covers.

## Install

Requires Node.js 22 or later and Git. The rendered UI check also needs Google Chrome.

```sh
npm install -g @ardacankyaa/chalko
cd your-project
chalko init                                       # what the gate will run here
chalko install-hooks --harness claude --trust-checks
```

`--harness` takes `claude`, `codex`, `antigravity` or `all`. `--trust-checks` lets the gate run what executes project code:
the project's checks, and the rendered UI check, which loads the page's scripts or starts its dev server. Without it,
those are listed as not run and the result is at most Needs review. `chalko init` adds the flag to the command it
suggests whenever it finds either. Use `--dry-run` to see the hook files before they are written, and `--uninstall` to
remove them.

## What one stop runs

- **Project checks**: the `typecheck`, `lint`, `test` and `build` scripts of each package, `pytest`, `go test ./...` and
  `cargo test --offline`, plus any check in `chalko.config.json`.
- **Validators**: tests, check scripts, criteria files, tool configuration and dependency files edited during the
  session; and tests that existed before it whose assertions or table cases were removed or changed, whose assertions can no longer fail, that were removed or emptied of their code, or that are now skipped.
- **Regression rule**: each changed behavior file needs an added or changed test that references it and that a required
  check runs. A test only renamed, cut down, emptied, reordered, reformatted or moved adds nothing and does not count,
  nor does one Chalko cannot compare with its earlier version, which it reports. Changed test files are compared with
  the earlier versions of the test files the session changed or deleted, so a test copied from a test file the session
  left unchanged counts as new. A test that no required check runs is
  named in the finding, which asks for the test command or selection to change rather than for another test.
  `--allow-untested` turns this off; `regressionTests.exempt` exempts paths.
- **Rendered UI** (when the project has a page): every route at each viewport in real Chrome, for page errors, failed
  requests, overflow, overlapping controls, unnamed controls, missing alt text, contrast, focus indicators and target
  size, plus the data assertions and journeys you declare.
- **Security**: committed private keys and tokens, hidden characters in agent-read text, and MCP servers started from
  an unpinned package.
- **Review** (optional): `--agent claude|codex` has your own signed-in CLI review the changed source against the
  project's criteria files, and `--visual-agent` the screenshots. The reviewer gets no tools.

The result is **Verified**, **Needs review** or **Blocked** (`chalko check` exits 0, 2 or 3). The agent is sent back at
most `--max-rounds` times (default 3), and not again when a round made no progress. The report is written to
`.chalko/gate-report.md`.

## Commands

| Command         | What it does                                                     |
| --------------- | ---------------------------------------------------------------- |
| `init`          | Show what the gate will run here; `--write` saves a config       |
| `install-hooks` | Add the Stop hook (and a prompt snapshot hook) for an agent      |
| `check`         | Run the checks once, from a terminal or CI                       |
| `status`        | Show the hooks, the config pin and the last result               |
| `doctor`        | Find what would stop the gate from working, with fixes           |
| `accept`        | Accept a review, visual or security finding (interactive only)   |
| `mcp`           | Serve `gate_status`, `findings` and `run_check` over MCP (stdio) |

`chalko <command> --help` lists every option.

## Configuration

`chalko.config.json` is optional. `install-hooks` records its hash, and the gate refuses to run if it changes afterwards,
so an agent cannot loosen it. Unknown keys are refused. Add the schema for editor completion:

```json
{
  "$schema": "https://raw.githubusercontent.com/ardacankyaa/chalko/main/chalko.schema.json",
  "checks": [{ "id": "e2e", "command": ["npx", "playwright", "test"] }],
  "regressionTests": { "exempt": ["scripts/**"] },
  "ui": { "url": "http://localhost:3000", "start": ["npm", "run", "dev"], "routes": ["/", "/cart"] }
}
```

Gate state (rounds, baselines, accepted findings) lives outside the project in `~/.chalko/projects/`, or under
`CHALKO_STATE_DIR`, where the agent being gated does not write.

## Limits

Chalko measures; it does not prove the work is right. A test that references a file is evidence it exercises it, not
proof. Assertion tracking is textual and covers common assertion styles: it compares the assertion statements and the
literal constants they read, not what runs around them. An assertion after a plain `return`, under `if (false)` or in a `try` that drops its failure is seen; one behind a condition the test computes, and a change to a fixture file or a setup function the test reads, are not. An agent with shell access outside the project can still change user-level settings; Chalko protects the project and
its own state.

## More

- [Setting up a project](docs/INTEGRATION.md): harnesses, reviewers, CI and MCP
- [How the gate decides](docs/COMPLETION-GATE.md): cycles, checks, validators and statuses
- [Configuration](docs/CONFIGURATION.md): `chalko.config.json` reference
- [Security and protection](docs/SECURITY-AND-PROTECTION.md): what the agent cannot change unseen, and the limits
- [Website](https://ardacankyaa.github.io/chalko/) · [Contributing](https://github.com/ardacankyaa/chalko/blob/main/CONTRIBUTING.md) · [Security policy](https://github.com/ardacankyaa/chalko/blob/main/SECURITY.md) ·
  [Privacy](PRIVACY.md) · [Changelog](https://github.com/ardacankyaa/chalko/blob/main/CHANGELOG.md)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Chalko is an independent project, not affiliated with any AI
vendor.
