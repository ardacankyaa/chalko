# CHALKO Defensive Security & Integrity Verification

CHALKO integrates security scanning, domain-scoped defensive review checklists, and runtime integrity verification implemented in this repository without third-party libraries, built on Node.js >=22 built-ins (`node:crypto`, `node:fs/promises`, `node:child_process`, `node:path`).

## Security and Protection Capabilities

These security and integrity modules follow CHALKO's fail-closed architecture and use only Node.js built-ins; `playwright` remains an optional runtime dependency (`optionalDependencies`) for rendered-UI checks:

### Deterministic scanning

`chalko scan` runs five offline packs without model calls. Inside a Git repository it uses `git ls-files` with `core.fsmonitor=false`, `core.untrackedCache=false` and `--no-optional-locks`. It bounds the scan at 2,000 files and 512 KiB per file and records skipped files and caps in `summary.limits`. The implementation lives in `scripts/chalko/security-scan.mjs` and `scripts/chalko/sarif.mjs`.

- `secrets` detects PEM private key headers, cloud and provider token patterns, and non-placeholder credential literals of at least 16 characters in code files. It redacts matched secret bytes in text, JSON and SARIF.
- `agent-supply-chain` detects hidden Unicode format characters (including mid-file `U+FEFF`, `U+200B`–`U+200F`, `U+2060`–`U+2064`, `U+00AD` and `U+061C`) and raw ANSI/C1 terminal controls. It also uses heuristics to flag indirect prompt overrides in docs, skills, criteria and HTML comments, unpinned transient MCP commands such as `npx -y` or `uvx` and shell pipes, and risky GitHub Actions `pull_request_target` and `run:` expressions.

- `re-exposure` detects shipped `.map` files and `sourceMappingURL` markers in scanned files. It uses heuristics to flag client storage used for privileges or license decisions, unsafe Electron `webPreferences` and `window` message listeners without an `.origin` check in the file.
- `runtime-hardening` uses heuristics to detect common dynamic `eval` and `Function` calls, shell-interpolated child processes and unsanitized DOM HTML writes.
- `dependencies` checks npm `package-lock.json` and `npm-shrinkwrap.json` offline, including lockfiles too large for review. It flags entries fetched over `http://` or `git://` (`VYR-DEP-001`), registry tarballs without an integrity hash (`VYR-DEP-002`) and a lockfile root that differs from its `package.json` (`VYR-DEP-003`).

The dependency pack covers npm lockfiles and makes no registry requests. Detection of nonexistent or lookalike package names is outside its scope. Unreadable or invalid lockfiles and other scan limits appear in text, JSON and SARIF. SARIF 2.1.0 reports the limits in `runs[0].invocations` with `executionSuccessful: false` and `toolExecutionNotifications`. Use `--format sarif --out <relative-path>` to write a SARIF report.

Use `--fail-on critical|high|medium|low|none` to set the severity threshold and `--fail-on-limits` to fail on incomplete coverage. Findings under test, QA and fixture paths count in `testFixtureTotal`. To include non-secret fixture findings in active totals, pass `--include-tests`. Secret findings stay active for the severity threshold, with `inTestFixture: true` for fixtures.

`chalko preflight` and `chalko install-hooks` surface bounded static warnings for critical and high findings.

### Domain-scoped defensive review

`AGENT_SECURITY_CHECKLIST` applies when MCP, workflow, hook or skill files are in scope. `FRONTEND_SECURITY_CHECKLIST` applies when a scope includes DOM, storage, messaging or Electron IPC sinks. See `scripts/chalko/prompts.mjs`, `scripts/chalko/review-context.mjs` and `scripts/chalko/review-planner.mjs`.

`securityPromptHashes()` supplies separate review keys for those prompt variants. Unaffected scopes use the ordinary review keys and remain eligible for compatible legacy cache entries.

### Runtime integrity verification

`chalko integrity generate|verify` uses per-file SHA-256 digests and a canonical digest over sorted file entries. Verification checks for unexpected added or missing files and enforces symlink and junction containment. An integrity mismatch returns exit code `3` (Blocked).

Use `--private-key` to sign with Ed25519 and `--public-key` with `--require-signature` to verify using a key pinned outside the verified tree. Signed verification with that key is required to detect forged manifests. Unsigned manifests detect accidental corruption only. See `scripts/chalko/integrity.mjs`.

### Accessibility and check discovery

`scripts/chalko/capture-metrics.mjs` reports duplicate IDs (`a11y.duplicateIds`) and broken ARIA references (`a11y.brokenAriaRefs`) as runtime DOM measurements. These measurements have no threshold.

`scripts/chalko/init.mjs` proposes `ruff`, `gitleaks`, `semgrep` and `cargo-clippy` checks when their explicit configuration files exist. Running a proposed check requires `--trust-checks`.

## Honest Limits of Client-Side Integrity

Client-side integrity checks detect casual tampering, not determined adversaries, and do not raise the cost of static analysis:

- **What local verification achieves:** `chalko integrity verify` detects modified, missing, or added files inside the verified tree (see [Runtime integrity verification](#runtime-integrity-verification) above for signature and out-of-band key limits), and `chalko scan --pack re-exposure` audits target repositories for client-side trust leaks.
- **What client-side JS cannot prevent:** any code executed locally on a machine controlled by an adversary—including obfuscated JS, V8 bytecode, or standalone Node binaries—can still be observed at runtime, traced dynamically, or cleanly re-implemented from observed I/O. In addition, because `scripts/chalko/integrity.mjs` resides inside the distributed tree, a local adversary with write access can patch the verifier itself unless verification runs from a separate trusted environment with an out-of-band pinned public key.
