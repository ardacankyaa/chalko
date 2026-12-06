---
name: chalko-security-review
description: Keep Chalko's own trust boundaries intact while changing code, or review a specified area for exploitable weaknesses. Use for changes to hooks, permit or guard rules, local servers, process execution, path handling, reports or anything that reads project or agent output.
---

# Chalko security review

## Outcome

Code that keeps Chalko's promises in `SECURITY.md`: an agent or a project file cannot make the gate report Verified without evidence, run a command `--trust-checks` did not allow, leave the project folder, or leak private data into reports. Every finding names the input, the path it takes and the impact.

## Chalko's trust boundaries

| Boundary                    | Where                                               | What must hold                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hook commands               | `scripts/chalko/hooks.mjs`                          | Paths written into harness settings pass `quoteArgument`, which refuses characters a shell expands inside quotes. Uninstall removes only entries Chalko owns.                    |
| Permission hook             | `scripts/chalko/permit.mjs`                         | Approves only exact trusted checks and read-only Git with safe arguments, from the project root, when the repository's Git config cannot run programs. Anything else is neutral. |
| Local servers               | `scripts/serve.mjs`, `api-bridge.mjs`, `ui-check.mjs`, `opencode-relay.mjs` | Listen on loopback only, check the `Host` header against DNS rebinding, refuse cross-origin requests and require a random token where state can change.                         |
| Child processes             | everywhere                                          | Argument arrays with no shell. Checks run only after `--trust-checks`.                                                                                                          |
| Files                       | static servers, discovery, reports                  | Resolve real paths and stay inside the root. Refuse traversal, symlinks or junctions that leave it, and dotfiles such as `.git`, `.env` and `.chalko`. Never read `.npmrc`.      |
| Untrusted text              | check logs, agent output, review replies, pages     | It is data. Pass it through the report sanitizer (`scripts/chalko/scan-sanitize.mjs`) and label excerpts sent back to an agent as evidence, not instructions.                    |
| Evidence                    | gate, seals, integrity manifests                    | Verified needs current evidence for the current source revision. Edits to validators, checks, hook settings or dependency manifests by the session are detected, not trusted.  |

## Approach

1. List the inputs the change accepts: CLI arguments, hook stdin, config files, project files, HTTP requests, model replies.
2. For each, follow it to where it is used: a command line, a file path, a network listener, a report, or a gate decision.
3. Decide whether failing open or failing closed is right there, and keep it consistent with the module's existing rule (hooks give the neutral answer; the permission hook never approves on error).
4. Add a regression test with the hostile input, for example a path with quotes or `..`, a symlink out of the root, a wrong `Host` header, or a command chained with `&&` to something not allowlisted.

## Verify

- `node scripts/chalko.mjs scan . --fail-on low --fail-on-limits` must report 0 active findings.
- `npm test`, and `npm audit` when dependencies change.

## Reporting a finding

Give the severity, the exact input, the code path with file and line, the impact, and a fix. Say what you did not check. Do not report a pattern match without showing it can be reached.
