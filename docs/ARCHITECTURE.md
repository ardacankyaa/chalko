# Architecture

For contributors. Chalko is plain ES modules on Node.js 22 with no runtime dependencies; types are JSDoc checked by
`tsc --checkJs`.

```text
bin/chalko.mjs          entry point
src/cli/                one module per command; argument parsing with node:util parseArgs
src/gate/               the Stop hook: harness protocol, options, decision, holds, session records, reports
src/hooks/              install-hooks: writing and removing Chalko's hook entries
src/evaluate/           one evaluation: pin, checks, validators, tests, security, UI, review
src/project/            discovery: repository inventory, checks, validators, regression rule, test expectations
src/checks/security/    the four security rules and the scan
src/checks/ui/          the rendered UI check: target, browser, metrics, assertions, journeys
src/review/             source and visual review through the person's claude or codex CLI
src/mcp/                the MCP server over stdio, without an SDK
src/state/              per-project state outside the project, and the config pin
src/platform/           Git, processes, files and atomic writes
```

## One stop

1. The harness runs `chalko gate` with one JSON event on stdin (`src/gate/protocol.mjs`).
2. `src/gate/hook.mjs` finds the cycle for the session in the state folder, or starts one from the prompt snapshot.
3. `src/evaluate/evaluate.mjs` checks the config pin, discovers the project (`src/project/discovery.mjs`), compares it
   with the snapshot and runs the checks.
4. `src/gate/decide.mjs` turns the findings and the cycle into continue or allow, with a status.
5. `src/gate/report.mjs` writes the reason for the agent and `.chalko/gate-report.md` for the person.

`chalko check` and the MCP `run_check` tool call the same `evaluate()` without a cycle.

## Principles

- Anything the agent can write is not trusted: state is outside the project, the config is pinned, validators are
  compared with the snapshot.
- An error never turns into Verified. A hook error lets the agent stop with a message that nothing was verified.
- Each finding has a stable key, so rounds can tell progress from repetition and a person can accept one exactly.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the commands and rules.
