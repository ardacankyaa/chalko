# Contributing to Chalko

Thanks for helping. Bug reports, fixes, documentation and new adapters are all welcome.

## Before you start

- For anything larger than a small fix, open an issue first and describe the problem and the change you have in mind. It saves rework on both sides.
- Security problems are not reported in public issues. Follow [SECURITY.md](SECURITY.md).
- Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Set up

You need Node.js 22 or newer and Git. The rendered UI tests also need Google Chrome.

```sh
npm ci
npx playwright install chrome   # only if Chrome is not installed yet
npm test
```

## Checks to run

| Change                  | Run                                                       |
| ----------------------- | --------------------------------------------------------- |
| Any code change         | `npm run check` (lint, typecheck, tests and build)        |
| Unit or end-to-end only | `npm run test:unit` or `npm run test:e2e` while iterating |
| Formatting              | `npm run format:check` (fix with `npm run format`)        |

CI runs the tests and the build on Linux and Windows with Node.js 22 and 24, and on macOS with 24.

## What a good pull request looks like

- **One change, explained.** Say what was wrong, how you found it, and how the change fixes it.
- **A regression test for behavior changes.** A fix comes with a test that fails without it.
- **Checks stay as strict as they were.** Never lower a threshold, skip a test or loosen a check to make something pass. If a check is wrong, fix the check and explain why in the pull request.
- **Honest results.** Failed, partial and unknown outcomes stay in the record. Unknown token usage is not zero. "Verified" is never claimed for something that was not checked.
- **English for code, messages and docs.**
- **No private data.** Keep credentials, personal data, local run artifacts and machine-specific paths out of commits, tests and screenshots.
- **Formatted.** Prettier settings are in `.prettierrc.json`; `npm run format:check` must pass.

## Where things are

- `bin/chalko.mjs` is the CLI entry; each command is in `src/cli/`.
- `src/gate/` is the Stop-hook completion gate, and `src/evaluate/` decides what a stop finds.
- `src/project/` discovers checks and validators, `src/checks/` holds the rendered UI check and the security scan, and
  `src/review/` the optional source and visual reviewers.
- `src/mcp/` is the MCP server, which reads the gate and can run the checks; `src/hooks/` installs the hooks.
- `test/` holds unit tests; `test/e2e/` holds end-to-end and browser tests.

## Working with coding agents

`AGENTS.md` holds the instructions coding agents read in this repository. They apply to human contributors as well.

Runs against real model accounts (native smoke runs, A/B pilots) cost money and quota. Do not start them as part of a pull request; the offline tests and saved-output replays are the expected validation. Maintainers run native evaluations separately.

## License

By contributing, you agree that your contributions are licensed under the [Apache License, Version 2.0](LICENSE), the license of this project.
