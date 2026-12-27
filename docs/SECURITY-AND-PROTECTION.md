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
- **Open findings.** A cycle that ends short of Verified holds the files it changed, so the next prompt does not make them
  the new starting point. They are released with `chalko accept --release`, which needs an interactive terminal.
- **Commits.** An agent's commits do not hide its work from MCP `run_check`: it counts from the commit the server started
  at and refuses a later `base`. `chalko check` without `--base` warns when the tree is clean and `HEAD` is ahead of
  its upstream.
- **The gate's state.** Rounds, snapshots, the pin and accepted findings live in `~/.chalko/projects/` (or
  `CHALKO_STATE_DIR`), outside the project. The project's `.chalko/` holds only reports.
- **Acceptance.** Accepting a finding needs an interactive terminal. There is no MCP tool for it, and checks, validators
  and weakened tests cannot be accepted at all.

## What the gate runs

- Project checks, and the rendered UI check that runs the page's scripts or dev server, run through the Stop hook only
  when `chalko install-hooks` was given `--trust-checks`, and through MCP `run_check` only when `chalko mcp` was started
  with it. `chalko check` takes no such option: it runs the ones that apply by default, with the config as it is on disk
  and no config pin, so run it only on a project you trust. Project checks run as argv without a shell. npm scripts run
  with `--ignore-scripts`, so lifecycle hooks do not run first.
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

Findings carry the file and line, never the secret. Turn the scan off with `"security": false`, or
keep it off test data that has to hold what it looks for, such as the control characters a parser must reject, with
`"security": { "exempt": ["tests/data/**"] }`. Agent settings such as `.mcp.json` are read whatever is exempt. Every file the session
changed is scanned, with credential files and MCP settings, including data files too large for review. Past 5,000 files
in all, the unchanged ones beyond are not read again. When what changed is not known, the files left unread are reported.

Credential files such as `.env`, `.npmrc`, `.netrc` and key files are left out of the project inventory, so they are never
hashed or sent to a reviewer. The scan reads one when Git would commit it: tracked, or untracked and not ignored. An
ignored one, or any outside a Git repository, is not read.

A file over 512 KiB, of any kind, is not scanned at all, not even its first 512 KiB. It is listed in the result as not
read, so the result is at most Needs review.

## Limits

- An agent that can write outside the project can change user-level settings or the harness. Chalko protects the project
  and its own state, not the machine.
- The interactive-terminal check of `chalko accept` and `chalko accept --release` does not prove that a person is at the
  keyboard, and nothing about it is cryptographic. An agent's shell tool usually has no terminal, so the check keeps
  accepting and releasing a deliberate act at a terminal; a process that opens a pseudo-terminal of its own gets past it.
- A check you trusted runs project code the agent can edit, such as a new test file. Run the harness in a sandbox if you
  need that contained.
- Assertion tracking is textual: it compares the assertion statements, and the literal constants of their file they read,
  with their earlier version. What runs around them is not compared. An assertion after a plain `return`, under `if (false)`, in a `try` whose `catch` drops the failure, in a file that exits with success first or in a test made a function nothing calls is seen as one that can no longer fail; a `return` or a skip under a condition the test computes, a constant built from other names
  (`const EXPECTED = BASE * 2`), a setup function, a list of cases built by code, and a fixture file the test reads can all change unseen. A check that
  runs the tests still shows a test that fails; a loosened one passes.
- Assertion tracking covers common assertion styles, not every framework. Go's `if got != want { t.Errorf(…) }` is not read
  as one: only removing or emptying such a test is reported. Options that skip a test and
  are not written in its call, such as `test('a', options, …)`, are found only where the runner's counts are read and no test
  passed: Node's test runner today. Vitest, Jest, pytest and other runners are judged by their exit code.
- A skipped test counts as moved when the same text, comments and layout aside, leaves one test file and appears in
  another. In its own file a skipped test that keeps its title or defining line is the same test, whatever its body now
  holds. Two identical skipped tests are told apart by count only.
- Whether a test file runs is read from the checks' commands. Where a check may run tests in a way Chalko cannot read,
  such as a wrapper script, `make test` or a filter by test name or shard, an assertion moved to any test file counts as
  kept. A script is taken to run no tests when its text, and that of the local scripts it imports or names, names no
  test runner or test file; one that starts tests through a path it builds at run time is taken for a build script.
- A failed test is read only from the summary of Node's test runner. Another runner behind a wrapper that exits 0 is
  judged by that exit code.
- A test reference is evidence that a test exercises a file, not proof that it tests the change.
- A hold lasts for the session. A new session starts from the project as it is, and so does the next cycle after
  `chalko accept --release`.
- In a repository of more than 5,000 files, a security finding already there in an unchanged file past the first 5,000 is
  not found. When the session changes that file, the finding counts as new.

Report a way past any of this privately; see [SECURITY.md](https://github.com/ardacankyaa/chalko/blob/main/SECURITY.md).
