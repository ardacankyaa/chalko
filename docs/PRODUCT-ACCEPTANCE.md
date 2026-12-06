# Product acceptance

CHALKO prioritizes the quality of finished work. It continues routine work within the granted permissions and budgets, then reports current verification evidence or the decision needed to proceed. Human waiting-time measurement is out of scope.

## Completion

- Discover relevant source and executable checks. Record exclusions, unsupported or missing checks, and unreviewed areas.
- Run authorized checks and review all declared scopes in a fresh context. Use the task’s acceptance criteria and cite evidence for each requirement. For UI work, exercise the running app and inspect rendered views. Record what was exercised and what still needs inspection.
- Repair within the task’s permissions and remaining budget. Preserve existing validators and acceptance criteria. Re-run required checks and affected reviews after changes. A regression test added for a repair must show a failure against the baseline and pass on the result.
- Return Verified only when the required checks and declared reviews have current evidence and the gate has no unresolved blocker. Otherwise report the missing evidence, open work or permission decision and how to continue.

## Continuation and recovery

Save the task, selected profile, provider session when available, evidence, outstanding work, budgets and stop reason. Continue authorized work using the appropriate Stop hook or CLI runner. Honor saved quota deadlines and operator pause. Require reconciliation when an interrupted repair may have changed files or process termination is unconfirmed.

Automatic retry depends on the adapter’s quota contract and a running supervisor or foreground runner. Resume must preserve permissions and account limits. Resume never buys credits or switches the account or model. A reboot or host termination needs a separately supported startup. Charge interrupted work to the existing budget and keep unknown usage visible.

## Evidence required for product claims

- **Offline behavior.** Use focused regressions and executable checks. Record the source revision, checks, criteria, reviewed areas and limits. Synthetic provider responses establish the behavior of the integration under those inputs.
- **Native compatibility.** Require owner authorization for an exact client version, model, effort and bounded profile. Run current offline readiness and a small successful native smoke before a multi-call pilot. Verify any claim about subscription recovery using the same provider and recovery path.
- **Output quality.** Use independent acceptance checks and fresh-context review. Keep failed and incomplete outcomes. Limit conclusions to the task types and coverage exercised. Product benefit remains provisional until the owner inspects the outputs.
- **Token usage.** Compare matched tasks at equivalent final quality, with the same starting source, requested profile, permissions and declared budgets. Include failed calls and auxiliary reviewer usage. Report unknown counters as unknown. A per-call token threshold is evaluated from reported usage and an in-flight call can exceed it.

See the [validation guide](VALIDATION.md) for the local and native sequence and the [benchmark method](BENCHMARK-METHOD.md) for matched comparisons. Keep raw provider sessions, private evidence and benchmark workspaces in ignored local storage.
