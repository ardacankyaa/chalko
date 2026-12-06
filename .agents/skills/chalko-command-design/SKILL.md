---
name: chalko-command-design
description: Add, change or review a `chalko` command, option, exit code or machine-readable output. Use when the request touches the CLI surface in scripts/chalko.mjs or the hook commands an agent harness runs.
---

# Chalko command design

## Outcome

A command a person can discover from `chalko --help` and an agent can call and parse without guessing, backed by a test that runs the real CLI.

## Know the contract before changing it

- `scripts/chalko.mjs` parses arguments (`parseArguments`) and dispatches in `main()`. Some commands have their own parser: `init`, `scan`, `integrity`, `accept` and `install-hooks`.
- Exit codes are part of the public contract: `0` Verified, `2` Needs review, `3` Blocked, `1` invocation error. Do not reuse them for other meanings.
- Errors go to stderr as one `CHALKO: <message>` line. With `--json`, stdout carries only the JSON document; on an error stdout stays empty and the exit code is `1`.
- Folder commands refuse a missing path before doing any work. Never create a project folder the user did not create.
- Hook commands (`gate`, `permit`, `guard`) are called by a harness, not a person. They read one event from stdin and always answer with the harness's expected JSON. On an internal error they give the neutral answer instead of crashing, so a broken event never blocks or approves work by accident.

## Approach

1. Write down the change as a person would type it, including the failure case (missing value, wrong folder, conflicting flags).
2. Refuse unknown or conflicting options in the parser, before any project code or check runs. Name the option in the message.
3. Keep human output short and scannable; put the full detail in `--json` and in `.chalko/` reports.
4. Pass every value that reaches a child process as an argument array. Do not build shell strings. Hook commands written into harness settings must go through `quoteArgument` in `scripts/chalko/hooks.mjs`.
5. Update `HELP` in `scripts/chalko.mjs` and keep `test/chalko-help-text.test.mjs` passing.
6. Update the guide that documents the command (`docs/CHALKO.md`, `docs/COMPLETION-GATE.md` or `README.md`) and add a line to `CHANGELOG.md`.

## Verify

- Add a regression test that runs the actual CLI with `execFile` (see `invokeCli` in `test/chalko-cli.test.mjs`) and asserts stdout, stderr and the exit code. Watch it fail before the fix.
- Run `npm test` and `npm run format:check`.

## Boundaries

Do not change an exit code, a JSON field name or a hook answer shape without saying so in the changelog. Do not add an interactive prompt to a command an agent or hook may call.
