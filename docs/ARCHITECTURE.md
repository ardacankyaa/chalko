# Architecture

## Execution environments

- **Static panel:** HTML, CSS and module JavaScript suitable for Pages. The browser demo progresses while its tab is open and checkpoints locally.
- **Live local controller:** a loopback-only API manages one disk-backed queue shared by the panel, browser worker and stdio MCP proxy. See [LIVE-CONNECTION.md](LIVE-CONNECTION.md).
- **Persistent runner:** a Node process / Actions job using the same state machine. Saves before and after external work.
- **MCP stdio bridge:** a connected harness claims work and reports evidence. The host performs inspection through its own tools.
- **Repository CLI and Stop hook:** the CLI tracks required checks, scoped source review, rendered evidence and budgeted repairs against the current source revision. The Stop hook uses the repository gate and can return actionable work to the running host. [CLI and evidence](CHALKO.md) · [Stop-hook lifecycle](COMPLETION-GATE.md)
- **Portable skill:** the reusable review procedure, including the MCP tool loop.

## Review lifecycle

scan → confirm → repair → verify → scan

Discovery must finish before confirmation or repair. Inaccessible coverage stays blocked. A change does not resolve a finding until verification passes. New findings or failed verification prevent a clean pass.

The panel queue completes when its declared scope and clean-pass policy are met. The repository CLI has its own Verified gate, based on current source review, required checks and remaining findings or mutations.

## Browser snapshots

The demo stays in localStorage. Imported and fetched checkpoint views use a separate, validated sessionStorage envelope and remain read-only across reload. The snapshot source, target and goal are shown explicitly. Viewing a checkpoint never calls recovery on its in-flight jobs. Returning to the demo clears the snapshot view and restores saved demo state without automatically running it. Storage errors produce an explicit temporary-view notice.

## Project context

The state includes the configured target root and app URL. Claimed work carries the goal, area, route, role, viewport, acceptance criteria, policy and relevant finding. Startup rejects a target / goal / area mismatch against the checkpoint.

One checkpoint belongs to one scope and one writer. The local controller, standalone MCP process and standalone runner acquire the same ownership lock. Live clients share the controller rather than opening another file writer. In-flight jobs have an inspector owner; another client cannot claim or report them.

## Pause, quota and recovery

- Quota stores a retry time or bounded exponential backoff.
- Retry means checking access again, not assuming quota has reset.
- User pause prevents automatic continuation.
- Budget / pass limits end as partial; they are not silently increased.
- Interrupted reads can be retried. Interrupted mutations need reconciliation before replay.
- An external worker can wait and retry without a new prompt. A stopped client cannot be awakened by a skill or this MCP bridge.

## Authorization

Generated connections begin with repair disabled. Every repair dispatch checks permission, including already queued work.

The MCP launch flag --allow-repair is an explicit operator opt-in. Startup updates permission for new and recovered runs. Only an authorization wait is automatically resumed when that flag is added; other blockers remain separate. Native host permissions still apply.

## Routing

The initial router is deterministic. It considers task type, risk and quality failures, selecting configured capacity and supported effort. A command adapter must acknowledge and apply the route. In MCP mode the route is advisory because the bridge cannot change the host model.

The panel controller has one active queue owner per work unit. The repository CLI can run one to three read-only review processes concurrently and repairs run serially.

## Decisions and localization

Decisions preserve source, scope and revision history. They provide guidance, not tool permission.

English is the UI default; Turkish is explicit and persistent. UI text, demo fixtures and structured engine events localize without resetting state. Authored findings / decisions stay in their original language. Skill and setup-file content stays in English.

## GitHub

Pages hosts the panel; Actions or a trusted external worker executes work. The reference controller is demo-only and runs only by manual dispatch. It checkpoints to a separate branch. Runtime local records are excluded from the Pages build.

Project setup is pure text generation. A Pages origin cannot inspect local files or launch a local stdio server. OAuth / GitHub App direct control remains future work.
