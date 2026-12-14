# Validation

## Local checks

| Command                                                         | Evidence                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `npm test`                                                      | Full regression suite, including browser tests.                                            |
| `npm run test:unit`                                             | Top-level regression tests.                                                                |
| `npm run test:e2e`                                              | Browser tests in `test/e2e/`.                                                              |
| `npm run build`                                                 | Builds the allowlisted static panel, public guides and notices.                            |
| `npm run format:check`                                          | Checks the files selected by the Prettier configuration and format globs.                  |
| `node qa/browser.mjs`                                           | Chrome interaction, rendered UI coverage, localization, setup, copy and downloads.         |
| `node qa/snapshot.mjs`                                          | Read-only imports and fetched snapshots against fixtures.                                  |
| `node qa/verification-panel.mjs`                                | Repository evidence in the live panel, including stale and unavailable checkpoints.        |
| `node qa/project-integration.mjs`                               | MCP stdio with a disposable target and scoped repair authorization.                        |
| `node qa/github-local.mjs`                                      | Demo checkpoint behavior against a local bare Git fixture.                                 |
| `node scripts/chalko.mjs scan . --fail-on low --fail-on-limits` | Offline scan that fails for findings at low severity or above or incomplete scan coverage. |

For UI changes, inspect the rendered screenshots alongside the interaction results. Record the views, viewports and languages reviewed.

The unit suite blocks direct browser launches from the test process. Its guard does not reach a browser launched by a CLI or other child process. Put tests that start a browser through a child process in `test/e2e/` too.

### Offline Polish payment comparison

Run `node --import ./test/support/isolate-owner-data.mjs --test test/e2e/chalko-polish.test.mjs` with Chrome installed. Check that the test ran without a browser skip.

The test first pays for tea in Chrome without a gate and captures two reference images at 390 × 900. Both show €5 remaining. Only the corrected fixture marks the tea as paid. The checks-only gate confirms the balance without calling a reviewer or granting full verification. With Polish enabled, a synthetic reviewer matches the captured PNG against the two reference hashes, reports the missing marker and checks the revised capture. An unknown image fails the test.

This checks evidence delivery, Stop decisions and replay. The test supplies the repair. It does not measure a live model's ability to discover or fix the issue, token usage or user benefit.

## From offline checks to a native pilot

1. Reproduce the problem with a focused local check and verify the fix. Use saved-output replay when the evidence can be checked without a new model call.
2. Run `node qa/bench/readiness.mjs`. It runs the core pilot readiness suite: `npm run test:unit`, target-app browser E2E (`npm run test:e2e`), and `node scripts/chalko.mjs scan . --fail-on low --fail-on-limits`. It stops at the first failure, hashes logs and binds the record to the source and Node runtime. Optional local panel checks (`npm run build`, `qa/browser.mjs`, `qa/snapshot.mjs`, `qa/verification-panel.mjs`) run separately in CI's `ui` job.
3. With owner approval for a specific profile, run the corresponding `node qa/bench/smoke.mjs --run-model <profile>`. The smoke requests one tool-less proposal for a fixture expiry defect. The host validates and applies the authorized edit, then checks the expiry behavior and preserved controls.
4. Start a multi-call native pilot only with current readiness and a successful smoke for the requested model, effort, CLI version and adapter protocol. Both records have a 24-hour freshness limit. The pilot requires its own explicit model selection and authorization.

No command escalates from a smoke to a larger pilot. Both `qa/bench/smoke.mjs` and the native pilot `qa/bench/native.mjs` require `--run-model`. The authorization covers the selected account and model and excludes overage purchases or a switch to another account or model.

The smoke allows one provider invocation, a 60-second call deadline and a post-call ceiling of 60,000 processed tokens. Claude also receives a per-call estimated dollar budget. Failed calls, quota stops and unknown usage remain in the record and prevent promotion. The invocation can spend tokens before the ceiling can be checked.

If the readiness record is stale, rerun the offline checks. A model audit cannot refresh that record. Use `node qa/bench/revalidate.mjs PAIR_DIRECTORY NEW_REPORT_PATH` to recheck unchanged saved source with the current evaluator without provider calls.

Compare quality and reported provider usage separately. An offline check establishes local behavior, and a smoke establishes compatibility for one small task and profile. See the [status](STATUS.md) and [product acceptance](PRODUCT-ACCEPTANCE.md).
