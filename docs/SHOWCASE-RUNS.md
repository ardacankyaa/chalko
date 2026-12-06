# CHALKO Showcase Runs (2026-12-01)

Owner-approved A/B demonstration runs comparing identical prompts and models **without CHALKO (Baseline)** versus **with CHALKO's Antigravity Stop hook (`chalko gate`)**. These records are designed for presenting how CHALKO's in-harness completion gate catches rendered UI defects, missing regression tests, and protected-file edits before an agent finishes.

## Test Setup & Conditions

- **Date:** 2026-12-01
- **Repository commit:** `d6d53c4`
- **Harness & platform:** Antigravity CLI (`agy` `1.5.20`) on Windows x64
- **Identical conditions per pair:**
  - Two fresh isolated Git repositories (`git init` + empty initial commit).
  - Exact same natural, non-restrictive prompt (no step-by-step instructions or forced tech stack).
  - Exact same model, effort tier, and permissions (`--dangerously-skip-permissions`).
  - Zero human or coordinator intervention during execution.
- **Only variable:** On the CHALKO side, `chalko install-hooks <dir> --harness antigravity --trust-checks --ask-unlisted` was installed before launch, enabling deterministic Stop-hook checks (`chalko:ui` in Playwright Chromium at `1440x1000` and `390x900`, the regression-test criterion, and protected validation-file checks).
- **Owner inspection:** All 6 pairs were served locally and inspected side by side by the owner on 2026-12-01 before recording this summary.

## Summary Matrix

| #     | Task                                                                      | Model                      | Effort   | Baseline Runtime | CHALKO Runtime | CHALKO Gate Continuations | What CHALKO Caught & Fixed                                                                                                | CHALKO Unit Tests (`node --test`)             |
| ----- | ------------------------------------------------------------------------- | -------------------------- | -------- | ---------------- | -------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| **1** | **Barbershop Website** (booking, lookbook, prices, location)              | `gemini-4-hydrogen-medium` | `medium` | 4m 52s (292 s)   | 7m 15s (435 s) | 5                         | `chalko:ui` WCAG AA contrast & target-size failures (`1440x1000` / `390x900`); missing regression test for `app.js`       | **5/5 pass** (`checks/added/app.test.mjs`)    |
| **2** | **Browser Mini-Game** (score, high score, keyboard & pointer)             | `gemini-4-hydrogen-low`    | `low`    | 1m 31s (91 s)    | 2m 54s (174 s) | 1                         | `chalko:ui` failure (`exit 1`); missing regression test for `game.js`                                                     | **3/3 pass** (`checks/added/game.test.mjs`)   |
| **3** | **Interactive Presentation** (6–7 slides, keyboard & buttons)             | `gemini-4-hydrogen-low`    | `low`    | 1m 24s (84 s)    | 2m 47s (167 s) | 1                         | `chalko:ui` failure (`exit 1`); missing regression test for `script.js`                                                   | **1/1 pass** (`checks/added/script.test.mjs`) |
| **4** | **Personal Budget App & UI** (income/expense, categories, storage)        | `claude-sonnet-5-5-low`    | `low`    | 1m 29s (89 s)    | 2m 28s (148 s) | 1                         | `chalko:ui` failure (`exit 1`); missing regression test for `app.js`                                                      | **2/2 pass** (`checks/added/app.test.mjs`)    |
| **5** | **Simple ML Model Training** (Node.js training + interactive HTML report) | `gemini-4-neon-low`        | `low`    | 3m 40s (220 s)   | 5m 26s (326 s) | 2                         | Round 1: protected `package.json` edit; Round 2: `chalko:ui` failure (`exit 1`) + added `train.test.mjs`                  | **1/1 pass** (`checks/added/train.test.mjs`)  |
| **6** | **Strategy & Executive Report** (coffee chain 2026 HTML report)           | `claude-opus-5-5-low`      | `low`    | 3m 03s (183 s)   | 2m 29s (149 s) | 0                         | Output was saved as a custom filename rather than `index.html`, so automatic `chalko:ui` target discovery did not trigger | None (HTML-only report)                       |

> **Key takeaway for presentations:** Across all 5 tasks that produced `index.html` + JavaScript, **5 out of 5** initial stops failed `chalko:ui` and/or lacked regression tests. CHALKO's Stop hook automatically sent concrete findings back into the same agent session, resulting in **5/5 passing `chalko:ui` checks** (`1440x1000` and `390x900`) and **12/12 passing regression tests** (`checks/added/*.test.mjs`) vs. **0 tests** across all 6 baseline runs.

---

## Per-Run Outputs

### 1. Barbershop Website (`gemini-4-hydrogen-medium`, `medium`)

- **Baseline (`ATELIER KUZEY`):** `index.html`, `styles.css`, `app.js`, 6 generated images under `assets/`. No automated tests; no rendered UI gate.
- **CHALKO (`Karel Atölye`):** `index.html`, `styles.css`, `app.js` (refactored to ES module exporting pure scheduling/ICS helpers), `checks/added/app.test.mjs` (**5/5 pass**), 5 generated images under `assets/images/`. Passed `chalko:ui` (`1440x1000` & `390x900`) after fixing WCAG AA contrast and touch-target issues.

### 2. Browser Mini-Game (`gemini-4-hydrogen-low`, `low`)

- **Baseline:** `index.html`, `style.css`, `game.js`. No automated tests.
- **CHALKO:** `index.html`, `style.css`, `game.js`, `checks/added/game.test.mjs` (**3/3 pass**). Fixed initial `chalko:ui` failure and added game-logic regression tests in 1 gate round.

### 3. Interactive Presentation (`gemini-4-hydrogen-low`, `low`)

- **Baseline:** `index.html`, `styles.css`, `app.js`. No automated tests.
- **CHALKO:** `index.html`, `styles.css`, `script.js`, `checks/added/script.test.mjs` (**1/1 pass**). Fixed initial `chalko:ui` failure and added slide-navigation regression test in 1 gate round.
- _Prior timeout note:_ An earlier attempt on this task with `gemini-4-carbon-low` hit the 6-minute `--print-timeout` on both Baseline and CHALKO before reaching the Stop hook; the pair was cleanly re-run with `gemini-4-hydrogen-low`.

### 4. Personal Budget App & UI (`claude-sonnet-5-5-low`, `low`)

- **Baseline:** `index.html`, `style.css`, `app.js`. No automated tests.
- **CHALKO:** `index.html`, `style.css`, `app.js`, `checks/added/app.test.mjs` (**2/2 pass**). Fixed initial `chalko:ui` failure and added budget-logic regression tests in 1 gate round.

### 5. Simple ML Model Training (`gemini-4-neon-low`, `low`)

- **Baseline:** `package.json`, `report.html`, `data/model-results.json`, `src/dataset.js`, `src/model.js`, `src/train.js`, `src/generateReport.js`. No automated tests.
- **CHALKO:** `index.html`, `train.js`, `data/housing_dataset.json`, `model/model_summary.json`, `checks/added/train.test.mjs` (**1/1 pass**). Gate intervened twice: first flagging a protected `package.json` edit, then catching a `chalko:ui` failure on the HTML report until both were resolved.

### 6. Strategy & Executive Report (`claude-opus-5-5-low`, `low`)

- **Baseline:** `rapor.html`.
- **CHALKO:** `kahve-zinciri-2026-strateji-raporu.html`.
- _Honest boundary observation:_ Because the agent named the standalone report `kahve-zinciri-2026-strateji-raporu.html` instead of `index.html`, `chalko:ui`'s default static auto-discovery found no root `index.html` and reported `No required executable quality checks configured`. Since then, zero-config discovery checks up to four root-level HTML pages when there is no `index.html`, and `ui.routes` covers other layouts; this run was not repeated after that change.

---

## Scope, Evidence & Limits

- **Checks executed:** Deterministic Stop-hook checks only (`chalko:ui`, regression-test criterion, and protected validation-file protection). No separate model source reviewer or visual-design reviewer was attached in these runs (`source-*` and `architecture-security` remained explicitly unreviewed).
- **Token usage:** Native Antigravity CLI does not report provider token counts (`tokens unknown`); no token-savings claim is made here.
- **Generalization:** These are single-run A/B showcase demonstrations inspected by the owner, not a multi-trial statistical benchmark and not a claim of universal zero defects. Local temporary outputs remain outside Git under the ignored `artifacts/` directory.
