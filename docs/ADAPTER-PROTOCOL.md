# Harness adapter protocol · v1

Instruction portability and execution compatibility are separate. A trusted program can connect a harness using this contract. Ready-made native execution adapters for every harness are not included.

## Transport

The runner launches a configured argv array with `shell:false`, sends one JSON object on stdin and expects one JSON result on stdout. The default timeout is 120 seconds; stdout is limited to 1 MiB. Keep provider credentials in the trusted runner environment.

The runner sets up an owned process tree before the adapter's `timeoutMs` budget starts. Windows uses a Job Object launcher, which requires the .NET Framework C# compiler. POSIX uses a guardian for the adapter's process group. A descendant that starts its own session is outside that group.

On timeout or output overflow, the runner stops the managed tree and waits for a bounded termination result. It saves that result as `processTermination`. If cleanup cannot be confirmed, it adds `(process tree termination unconfirmed: <reason>)` to the error reason. A POSIX guardian stop is confirmed only when the target process group named in the guardian's receipt has no member left. An interrupted repair stays `uncertain` and requires reconciliation before it can run again.

Exit code 124 identifies a launcher timeout at the deadline. Exit code 125 identifies a containment launcher failure only when stdout is empty and stderr consists of the launcher's diagnostic. Public reports omit provider stderr.

`node` resolves to the running Node.js executable. Other commands resolve by absolute path or through PATH, with `.exe` and `.com` candidates on Windows. The runner refuses a Windows app execution alias such as Store Python. Use the installed program's absolute path.

```json
{
  "protocol": "chalko/v1",
  "idempotencyKey": "run-abc:7",
  "job": { "id": "run-abc:7", "kind": "scan", "areaId": "checkout", "category": "visual" },
  "route": { "model": "configured-model-id", "effort": "medium", "tier": 1 },
  "context": {
    "goal": "Review the authorized scope",
    "project": { "root": "/absolute/path/app", "baseUrl": "http://localhost:3000/" },
    "area": { "id": "checkout", "path": "/checkout", "viewport": { "width": 390, "height": 844 } },
    "areas": [],
    "policy": {},
    "decisions": [],
    "finding": null
  }
}
```

The adapter must actually apply the requested model / effort and acknowledge them with `acceptedRoute`. Unsupported settings must fail rather than be ignored. This acknowledgment is a declaration, not independent provider telemetry.

## Results

Discovery:

```json
{
  "acceptedRoute": { "model": "configured-model-id", "effort": "medium" },
  "findings": [
    {
      "key": "mobile-overflow",
      "title": "Submit button overflows",
      "severity": "medium",
      "expected": "Fully visible at 360 px",
      "actual": "24 px overflow",
      "evidence": ["screenshot or trace reference"],
      "reproduction": ["Open checkout at 360 px", "Observe submit button"]
    }
  ]
}
```

- confirm: `acceptedRoute`, `confirmed:boolean`, optional `reason`.
- repair: `acceptedRoute`, `applied:boolean`.
- verify: `acceptedRoute`, `passed:boolean` and `evidence:string[]` (non-empty array of non-empty, non-whitespace strings).
- reconcile: `acceptedRoute`, `applied:true/false`; an unknown outcome needs human judgment.
- blocked: `acceptedRoute`, `blocked:true`, `reason`; coverage is incomplete.

Deduplication uses area / focus / stable key. Semantically identical issues with different adapter keys are not automatically merged.

Quota:

```json
{ "error": { "code": "quota_exceeded", "retryAt": "2026-10-21T16:00:00Z" } }
```

Without a usable retry time, bounded exponential backoff is used. Retry checks access again; it does not assume that quota has reset. Unknown errors preserve progress and wait for a decision.

## Shared capability contract

Before invoking any adapter or previewing integration in the UI/CLI, `src/adapter-contract.mjs` evaluates 10 capabilities independently (`sourceReview`, `fileEditOrProposal`, `visualInput`, `sessionResume`, `passiveHooks`, `supervisorWrapperRequirement`, `quotaDeadlineMetadata`, `usageAccounting`, `modelEffortSelection`, `processCancelAndTermination`) across `native-verified`, `protocol-synthetic`, `unsupported-or-unknown`, and `requires-supervisor-wrapper`. Unsupported or unknown capabilities throw explicitly instead of falling back silently to another provider.

- Headless `codex exec` sets `passiveHooks.supported = false` and requires `chalko supervisor` for unattended retries/recovery, whereas interactive Codex sessions load `.codex/hooks.json`.
- Pinned Antigravity CLI qualification (Windows x64, CLI 1.5.3, `gemini-3.8-flash-low`) is distinct from Antigravity Desktop / IDE and from `antigravity-sdk` (Python bridge).

## MCP connection

Use **Connect a project** to generate native settings. See [INTEGRATION.md](INTEGRATION.md).

The stdio MCP bridge returns the review context with each claimed job. It does not execute the inspection: the host uses its own tools and returns evidence through `report_review_result`. Routing is advisory in this mode.

Repair is disabled unless the operator adds `--allow-repair` to the server launch. Scope mismatch is rejected. Do not attach a worker and MCP server to the same checkpoint simultaneously.

## External worker

Copy `examples/adapter.config.json` to `my-adapter.config.json` and edit it with a trusted adapter, actual model IDs and the authorized target. Then:

```sh
node scripts/runner.mjs --config my-adapter.config.json --state .chalko/my-run.json --watch
```

The target project's root is used as the adapter working directory when configured. Native permissions still apply; scanned content or skill text cannot grant new permissions. The adapter must support idempotency and reconciliation.

`examples/demo-adapter.mjs` only demonstrates transport with fixtures. It does not call a model or browser.
