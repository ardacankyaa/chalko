---
name: chalko-browser-qa
description: Check Chalko's rendered surfaces (the optional local panel, the public guide and the target-app UI check) in a real browser. Use after a change to web/, src/, docs/guide.html, ui-check or capture code, and whenever a claim depends on what a page actually shows.
---

# Chalko browser QA

## Outcome

Fresh evidence that the affected pages work and look right: interaction results, console state and screenshots that were actually looked at, with the views, viewports and languages that were not covered named.

## Tools already in the project

Use these before writing anything new. They launch Chrome through the `playwright` dependency, so Chrome must be installed (`npx playwright install chrome` if it is not).

| Command                          | What it covers                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `npm run build`                  | Rebuilds `dist/`, which the panel scripts serve                                    |
| `node qa/browser.mjs`            | Panel interaction, navigation, mobile layout, localization, exports and downloads  |
| `node qa/snapshot.mjs`           | Read-only imports and fetched snapshots against fixtures                           |
| `node qa/verification-panel.mjs` | Repository evidence in the live panel, including stale and unavailable checkpoints |
| `npm run test:e2e`               | Browser tests for the target-app UI check, journeys and captures                   |
| `npm run dev`                    | Serves the panel on `http://127.0.0.1:4173` for a manual look                      |

## Approach

1. Pick only the scripts that reach the changed code.
2. Run them and read the result, not just the exit code.
3. Open the screenshots they write, or take your own, at a desktop width and at 390 px. Check English, and Turkish when text changed. Look for clipped or overlapping text, low contrast, controls under 24 px, horizontal scrolling and broken focus order.
4. Read the browser console for errors and failed requests.
5. Report what you saw, which views you did not check, and any difference between what a test asserts and what the page shows.

## Writing new browser tests

- A test that starts a browser, directly or through a CLI child process, belongs in `test/e2e/`. The unit suite (`npm run test:unit`) refuses direct browser launches.
- Serve fixtures from a temporary folder on `127.0.0.1` with a random port and clean it up in `t.after`.
- Assert on visible text, roles and measured values. Avoid sleeps; wait for a condition.

## Boundaries

A passing script or the absence of overflow does not prove the design is good; say what was judged by eye. Do not install global browser tools, change the user's browser profile, or point these scripts at sites outside the machine.
