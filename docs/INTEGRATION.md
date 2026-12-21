# Setting up a project

## Before you start

- Node.js 22 or later and Git.
- For the rendered UI check: Google Chrome. Playwright is installed with Chalko as an optional dependency; set
  `CHALKO_PLAYWRIGHT_PATH` to use another copy.
- For review: the `claude` or `codex` CLI, installed and signed in. Chalko never installs or logs in to either.

```sh
npm install -g @ardacankyaa/chalko
cd your-project
chalko init
chalko doctor
```

`init` shows the checks, the UI target, the security scan and the criteria files the gate will use. `doctor` finds what
would stop the gate from working, including hooks left by Chalko 1.x, and prints the fix for each.

## Install the hook

```sh
chalko install-hooks --harness claude --trust-checks
```

| Harness       | File written                  | After installing                                              |
| ------------- | ----------------------------- | ------------------------------------------------------------- |
| `claude`      | `.claude/settings.local.json` | loaded without a restart; keep the file out of Git            |
| `codex`       | `.codex/hooks.json`           | trust the project `.codex` folder, then the hooks in `/hooks` |
| `antigravity` | `.agents/hooks.json`          | trust the workspace once                                      |

`--harness all` installs all three. Only Chalko's own entries are added, replaced or removed; other settings and hooks
stay as they were. Run with `--dry-run` first to see the exact content, and `--uninstall` to remove it.

`--trust-checks` lets the gate run the project's checks and the rendered UI check, which runs the page's scripts or dev
server. For Claude Code it also adds exact allow rules for the project's checks
(`Bash(npm --ignore-scripts run test)`, never a prefix rule). For Codex it prints `prefix_rule` lines for you to review and
add yourself.

Options that shape the gate are written into the hook command: `--max-rounds`, `--max-minutes`, `--allow-untested`,
`--report-preexisting`, and the reviewer options `--agent`, `--model`, `--effort`, `--visual-agent`, `--visual-model`,
`--visual-effort` and `--max-calls`. Run `install-hooks` again to change them.

```sh
chalko install-hooks --harness claude --trust-checks --agent codex --effort high
```

## Day to day

Work with the agent as usual. When it stops, read the status it reports, or:

```sh
chalko status
```

The full report is in `.chalko/gate-report.md`. If you change `chalko.config.json`, run `install-hooks` again to pin the
new version.

## In CI

`chalko check` runs the same evaluation once, with the checks as they are on disk, and exits 0, 2 or 3. It needs no
`--trust-checks`: by default it runs the project's checks and the rendered UI check that apply, and both run project
code. Run it only on a project you trust; on a pull request, it runs the pull request's code as any test job does:

```yaml
- uses: actions/checkout@v6
  with:
    fetch-depth: 0 # --base needs the history; a shallow checkout has no origin/main to compare with
- run: npx @ardacankyaa/chalko check --base origin/main
```

`--base` counts the changes since that ref; without it, the uncommitted changes count, and `chalko check` warns when
there are none while `HEAD` is ahead of its upstream.

## Over MCP

An agent or client can ask the gate directly:

```sh
chalko mcp /path/to/project --trust-checks
```

The tools are `gate_status`, `findings` and `run_check`. None accepts a finding: that stays with a person at a terminal.
`--trust-checks` lets `run_check` run the project's checks and the rendered UI check; without it, they are listed as not
run and the result is at most Needs review.
`run_check` counts the changes since the commit the server started at, so commits made during the session are checked;
a `base` it is given must be that commit or an earlier one. A server started before the first commit counts from the
project as it was at start.
Without a folder, `chalko mcp` only describes itself and reads no project.
