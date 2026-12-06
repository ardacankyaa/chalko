# CHALKO Roadmap & 1.0 Scope

This roadmap tracks what is complete in CHALKO 1.0, active owner scope decisions kept for 1.0, and deferred work intentionally excluded from 1.0.

## Completed in 1.0 (do not reimplement)

- **VYRUN -> CHALKO transition & legacy compatibility:** unified branding, `.chalko/` checkpoints and owner records, `VYRUN_*` env fallback, legacy `.vyrun` / VYRUN hook detection and replacement, Apache-2.0 `LICENSE` and `NOTICE`.
- **Panel-free CLI & Stop-hook workflow:** `preflight`, `init`, `install-hooks` (including `--verify` synthetic Stop self-check and `--guard-destructive` opt-in `PreToolUse` safety tripwire), `gate`, `status` (including `--statusline`, `--card` / `--markdown`), `doctor --hooks-only`, `archive`, and `accept`.
- **Completion quality & visual/UX upgrades:** shareable Evidence Card bound strictly to current sealed capture packets and verified PNGs, non-blocking `observe` rules, opt-in targeted Stop-hook finding verification with task accounting, section/rubric visual pipeline (`DESIGN.md` / `BRIEF.md` / `ui.sections` / offline visual calibration), standalone HTML discovery and covered test-script preflight reporting.
- **Safety, containment & accounting:** removal of the human-time/attention study layer (retaining scope disclaimers under `qa/`), manual-dispatch-only `.github/workflows/control.yml` (cron removed), modularized runtime helpers (`harness.mjs` split), packaged README link validation, and Apache-2.0 third-party notice checks.
- **Fixed 1.0 owner scope choices (kept as shipped):** `src/memory.mjs` retained as panel-only decision memory; `.github/workflows/control.yml` retained for manual demo dispatch; Windows Store app aliases (`python`, `winget`) remain refused; package distributed through GitHub Releases (`"private": true` removed on 2026-12-07); npm registry publication is deferred until the owner sets up an npm account.

## Not in 1.0 (deferred work)

- **Non-Node gate execution & monorepo routing:** running `chalko init`-detected non-Node checks (`pytest`, Go, Cargo) inside the gate, monorepo changed-package selection, and workspace duplicate deduplication.
- **Backend contract checks (`api` config):** configuring a runtime API target block analogous to `ui` (start command, health check, request capture, optional OpenAPI checks).
- **Multi-harness & handoff polish:** additional harness Stop-hook contracts once verified from provider docs and one live trial each, Codex desktop/interactive `/hooks` trust guidance, and single-block non-Verified human handoff simplification across CLI and Antigravity.
- **Review & statusline extensions:** third-model conflict arbiter (counted in call budget), changing `--review-agent` on `resume`, live matched-project recall measurement (backend checklists and `--second-review`), `--statusline` reported-window quota pace/caching and Codex status bar wiring, and `chalko scan --pack dependencies` online registry lookups / non-npm lockfiles.
- **Live validation & token optimization (requires owner authorization and registered profiles):** Rev 3 single-fix account-service pilot, Plan A natural non-Claude quota->wait->resume observation, live native agent runs on Linux and macOS (`detachedAfterLauncherExit`), and A/B token-efficiency tuning after quality gates.
- **Conditional improvements (trigger only if observed in real failures):** adding an explicit allowed-files interface list to repair prompts (if a repair escape is traced to missing scope) or masking dynamic clock/random UI regions during capture (if dynamic values cause false visual findings).
