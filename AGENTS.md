# Project instructions

## Goal and owner decisions

CHALKO makes agent work finish independently and better: the in-harness completion gate checks, reviews and inspects output before completion, then the producing agent repairs within bounded rounds and budgets. Present verified work or a genuine human decision, with discovery, evidence, permissions and resumable progress visible. Support Claude Code, Codex and Antigravity first, then harnesses with a blocking stop hook.

Owner decisions: human waiting-time measurement is out of scope (2026-11-07); output quality comes before token savings (2026-11-14); the primary workflow runs via CLI and the Stop hook (`chalko preflight`, `chalko init` when needed, `chalko install-hooks`, `chalko gate`, in-session human decisions and `chalko status --json`), while CHALKO's local panel remains optional for diagnostics and demo and target-app browser/screenshot checks remain independent of the panel (2026-12-01). Do not build or run human-time studies.

## Load context selectively

- Start with `docs/STATUS.md`, then the relevant route in `docs/CONTEXT-MAP.md`. Read source and fresh evidence before making claims. Native run records, limits, and validation status are summarized in `docs/EVIDENCE.md`.
- Local temporary run artifacts (when generated) live in the ignored `artifacts/` folder of the main checkout. Remaining deferred work and 1.0 scope boundaries are listed in `docs/ROADMAP.md`.
- A summary is an index, never completion proof or execution permission.
- The deferred matched-trial protocol is preserved in `docs/BENCHMARK-METHOD.md` ("Deferred matched-trial protocol"). Reload that protocol before any owner-authorized reactivation; preserve its exact task/profile/permission/acceptance and real-participant requirements.

## Boundaries and authority

- Work only in this repository. Other applications need separate authorization. Use isolated worktrees; preserve unknown edits and existing ownership.
- Default UI is English; Turkish is optional. Exported instructions/configuration stay English. Keep the panel honest about demo fixtures, native-client qualification and external-runner requirements.
- Skills grant no tool permissions. MCP cannot browse, switch the host model or wake a stopped host.
- Preserve checkpoint compatibility, quota deadlines, user pause and explicit repair opt-in. Keep ambiguous writes and unconfirmed process termination blocked until supported reconciliation.
- Keep credentials/private records/local artifacts out of Git and static builds. Do not bypass trust hooks, change global settings, exhaust quota deliberately or purchase overage.
- The license is Apache-2.0 (owner decision, 2026-11-28; see `LICENSE` and `NOTICE`). The owner made the GitHub repository public and authorized distribution through GitHub Releases on 2026-12-07 (`"private": true` removed; the package is installed from the release `.tgz`). Publishing to the npm registry is not set up: it needs an owner-created npm account and a separate owner decision. Preserve dependency LICENSE/NOTICE/third-party notices. Research references stay in the owner's research plan.
- Local development/subagents/offline validation are authorized; new account-backed native smoke/product trials require the owner's go-ahead and a bounded registered profile.

## Development and validation

Project skills are in `.agents/skills/`; consult `docs/SKILLS.md` and only relevant instructions/references. They are separate from portable `skills/harness-review/SKILL.md`.

- Prefer local reproduction, focused regressions and saved-output replay; reuse unchanged scope evidence. Never launch a repository-wide model audit to validate a local fix.
- Run `node qa/bench/readiness.mjs` before account-backed evaluation. Then a current successful, owner-authorized small `qa/bench/smoke.mjs` proposal for the exact model/effort/native version is required before a multi-call pilot.
- Never lower criteria or remove/weaken checks to fit a budget. Retain failed and unknown outcomes. Unknown usage is not zero; include reviewer/auxiliary usage. A per-call token threshold is not an exact pre-spend cap.
- Run appropriate checks after changes: `npm test` and `npm run build` for shared code/exports, with `npm run test:unit` and `npm run test:e2e` for the respective suites; `node qa/browser.mjs` for affected UI; `node qa/project-integration.mjs` for MCP changes. Inspect rendered UI for presentation changes. Report fresh results and limits.

## Quality and independent review

Quality includes behavior/structure, edge/error cases, frontend/backend interactions, usability, accessibility, visual/design/UI/UX and grounded improvement opportunities. Tests are one source. Inspect rendered screenshots as well as DOM/commands; no overflow or a passing UI command does not prove overall design quality.

Record each reviewed dimension, source/criteria version, method and coverage limits. Leave unreviewed areas explicit. Review in fresh context separate from the producer; a different model at the same provider is sufficient, not another subscription. Record the reviewer model.

Derive review criteria from recurring real baseline feedback; do not tune them to pass a run. Benefits remain provisional until the owner inspects outputs. Prove one narrow task type before generalizing and report quality and token dimensions separately; human waiting time is out of scope (owner decision, 2026-11-07). Synthetic QA is never participant evidence; never claim universal zero defects.
