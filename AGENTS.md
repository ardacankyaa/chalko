# Agent instructions

Chalko is a completion gate for coding agents. When an agent tries to stop, Chalko runs the project's checks and
rendered-UI checks, notices edits to tests and other validators, and sends failures back to the same agent for a bounded
number of rounds.

## Commands

```sh
npm ci
npm test              # all tests
npm run test:unit     # fast tests, no browser
npm run test:e2e      # end-to-end and browser tests (needs Chrome)
npm run build
npm run lint          # ESLint
npm run typecheck     # tsc --checkJs over bin/, src/ and scripts/
npm run format:check  # fix with npm run format
```

Run `npm run check` (lint, typecheck, tests and build) before you finish a code change.

## Rules

- No runtime dependencies. Use Node.js 22 built-ins; development tools go in `devDependencies`.
- A behavior change comes with a test that fails without it. Never weaken, skip or delete a check or test to make
  something pass; fix the cause, or explain in the pull request why the check was wrong.
- Comments say why the code is the way it is. They do not narrate past runs, dates, experiments or who decided what.
- Documentation is written for people who use or contribute to Chalko. Do not add session notes, status logs or
  hand-off context to the repository.
- Do not start runs that use real model accounts or quota. Offline tests and recorded fixtures are the validation.
- Keep credentials, personal data, local run output (`.chalko/`, `artifacts/`) and machine-specific paths out of commits.
- Code, messages and documentation are in English.
