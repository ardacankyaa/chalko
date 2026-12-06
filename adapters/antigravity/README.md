# Optional Antigravity integration

The project Stop hook works with any Antigravity CLI and runs deterministic checks by default. Native model work through the CLI adapter is qualified only for the pinned Google CLI 1.5.3 build on Windows x64 with `--model gemini-3.8-flash-low`, as serial read-only inline proposals (no native writes, no visual review, no image input). Other CLI versions keep the checks-only gate. `chalko preflight --agent antigravity` and `chalko doctor --agent antigravity` print the exact qualification. CHALKO does not alter global Antigravity settings.

The upstream request for a configurable isolated CLI profile is tracked at [google-antigravity/antigravity-cli#155](https://github.com/google-antigravity/antigravity-cli/issues/155). The [official headless contract](https://www.antigravity.google/docs/cli/headless/) supports conversation resume and cumulative usage; generic ERROR messages do not establish a typed quota-reset deadline.

## Separate SDK bridge

The optional bridge uses the official Python SDK, **not the Antigravity native subscription client**. It requires Python 3.10+, the platform wheel `google-antigravity==0.1.22`, and separately configured Gemini API or Vertex credentials. It does not reuse a native Opus subscription. API access may be billed separately. Nothing installs or signs in automatically.

Dependencies are pinned in `requirements.txt`. Install them only in a dedicated environment when enabling this adapter, then configure its absolute Python executable through the host integration. The Node entry point is `runAntigravitySdk` in `scripts/chalko/antigravity-sdk.mjs`; it sends one bounded JSON request on stdin to `bridge.py` and decodes NDJSON events.

The bridge disables every built-in tool, agent spawning, inherited skills, MCP servers and external hooks. It provides only custom file tools backed by a host-derived source manifest. Source reads are bounded; repairs can replace existing permitted files with a matching SHA-256. Private paths, linked files and protected validation sources are excluded. It does not execute shell commands, create arbitrary files, weaken validators or deploy. These controls are application-level file-tool restrictions, not a universal OS sandbox against an already compromised local process.

SDK sessions persist privately under `.chalko/antigravity-sdk/`, using exact conversation IDs and resume-only semantics. `StopReason.QUOTA_EXHAUSTED` becomes a quota result; it supplies no reset deadline, so the host must apply its persistent bounded backoff policy. Local SDK budgets are distinct from provider quota. Transient/model-output retries are disabled inside the SDK so the outer harness controls retries and checkpoints.

SDK usage is turn-scoped. Prompt tokens include cached content; output comprises candidate plus thinking tokens. Missing usage stays unknown. The host must normalize the adapter as cache-inclusive input and count reasoning exactly once.

Validation: the repository has Node subprocess contracts plus 11 offline Python permission/configuration/session/quota contracts. These tests use explicit SDK doubles and never call a model. An installed SDK other than the pinned 0.1.22 is rejected before SDK startup. The pinned bridge runtime has not been run in validation. Live API execution, quota renewal and native subscription recovery have not been verified.

Primary implementation contracts: [SDK package/runtime requirements](https://github.com/google-antigravity/antigravity-sdk-python/blob/main/pyproject.toml), [explicit tools and policies](https://www.antigravity.google/docs/sdk/policies/), [session, quota and usage types](https://github.com/google-antigravity/antigravity-sdk-python/blob/main/google/antigravity/types.py), [local agent configuration](https://github.com/google-antigravity/antigravity-sdk-python/blob/main/google/antigravity/connections/local/local_connection_config.py).
