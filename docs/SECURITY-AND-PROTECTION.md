# Security and protection

The gate is only useful if the agent it gates cannot get past it. This is what Chalko protects, how, and where that
stops.

## What the agent cannot change unseen

- **The config.** `chalko.config.json` is pinned by hash at `install-hooks`. A change blocks the gate until you review it
  and install again. `chalko mcp` pins it when it starts.
- **The checks.** Check scripts, the files npm scripts run, criteria files, tool configuration and dependency files are
  validators; an edit to one is reported and is never Verified while it stays.
- **The tests.** A test that existed before the session cannot lose an assertion, gain a skip or disappear without it
  being reported.
- **The gate's state.** Rounds, snapshots, the pin and accepted findings live in `~/.chalko/projects/` (or
  `CHALKO_STATE_DIR`), outside the project. The project's `.chalko/` holds only reports.
- **Acceptance.** Only a person at an interactive terminal can accept a finding. There is no MCP tool for it, and checks,
  validators and weakened tests cannot be accepted at all.

## What the gate runs

- Project checks, and the rendered UI check that runs the page's scripts or dev server, run only with `--trust-checks`.
  Project checks run as argv without a shell. npm scripts run with `--ignore-scripts`, so
  lifecycle hooks do not run first.
- Discovery reads files; it never runs project code.
- The rendered UI check blocks requests that leave the app, except styles, scripts, fonts, images and media.
- Reviewers get no tools. What they may read is in the prompt, so they cannot read secrets, run commands or edit files.
- Git is queried read-only, with optional locks, fsmonitor and the untracked cache off.

## The security scan

Four rules over the files the project would commit, without running project code:

| Rule                 | Finds                                                                         |
| -------------------- | ----------------------------------------------------------------------------- |
| `secret.private-key` | PEM private keys and binary key files                                         |
| `secret.token`       | provider tokens and API keys                                                  |
| `agent.hidden-text`  | characters that make text read differently from what a program does with it   |
| `agent.mcp-unpinned` | MCP servers in agent configuration started from an unpinned package or a pipe |

Findings carry the file and line, never the secret. Turn the scan off with `"security": false`.

## Limits

- An agent that can write outside the project can change user-level settings or the harness. Chalko protects the project
  and its own state, not the machine.
- A check you trusted runs project code the agent can edit, such as a new test file. Run the harness in a sandbox if you
  need that contained.
- Assertion tracking is textual. It covers common assertion styles, not every framework. A skip written as a value the
  text does not show, such as `{ skip: someFlag }`, is found only where the runner's counts are read: Node's test runner
  today. Vitest, Jest, pytest and other runners are judged by their exit code.
- A skip that moves between files is matched by count. A test unskipped in one file and another skipped elsewhere is
  reported through the assertions the newly skipped test hides; a skipped test with no assertion Chalko recognizes is not.
- A test reference is evidence that a test exercises a file, not proof that it tests the change.

Report a way past any of this privately; see [SECURITY.md](https://github.com/ardacankyaa/chalko/blob/main/SECURITY.md).
