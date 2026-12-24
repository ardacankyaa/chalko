# Configuration

`chalko.config.json` in the project root is optional: without it the gate uses what it discovers. `chalko init --write`
creates one from the discovered checks. An existing file is never changed.

`install-hooks` records the file's hash. If the file changes afterwards, the gate reports Blocked until you review the
change and run `install-hooks` again, so an agent cannot loosen the config it is gated by. Unknown keys are refused, so a
typo or a key from Chalko 1.x does not look like a setting that took effect.

Point `$schema` at the published schema for completion and validation in your editor. The schema also ships in the
package as `chalko.schema.json`.

```json
{
  "$schema": "https://raw.githubusercontent.com/ardacankyaa/chalko/main/chalko.schema.json"
}
```

## Keys

| Key               | Value                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------- |
| `checks`          | up to 30 required checks: `{ "id", "command": [argv], "cwd" }`                               |
| `criteriaFiles`   | up to 20 more files that state what the work must do                                         |
| `regressionTests` | `{ "exempt": [globs] }`: paths the regression rule does not apply to                         |
| `security`        | `true` (default), `false`, or `{ "exempt": [globs] }`: paths the security scan does not read |
| `ui`              | `false` to turn the rendered check off, or an object (below)                                 |

### checks

```json
{
  "checks": [
    { "id": "test", "command": ["npm", "--ignore-scripts", "run", "test"] },
    { "id": "api:test", "command": ["go", "test", "./..."], "cwd": "api" }
  ]
}
```

`command` is an argv, never run through a shell. `cwd` is a relative folder inside the project with no links on the way.
A check with the `id` of a discovered one replaces it.

### regressionTests

```json
{ "regressionTests": { "exempt": ["scripts/**", "src/generated/*.ts"] } }
```

`**/` matches any folders, `**` anything, `*` within one path segment and `?` one character.

## ui

| Key                   | Value                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------- |
| `url`                 | a loopback address the app answers at                                                 |
| `start`               | argv that starts the server at `url` (optional if it already runs)                    |
| `readyPath`           | the path polled until the server is up (default: the path of `url`)                   |
| `startTimeoutMs`      | 1000–120000 (default 30000)                                                           |
| `static`              | a project folder to serve instead (default: the project root); exclusive with `url`   |
| `routes`              | 1–20 paths to render (default `/`)                                                    |
| `viewports`           | 1–6 `[width, height]` pairs (default `[1440, 1000]`, `[390, 900]`)                    |
| `allowedLocalOrigins` | up to 8 other loopback origins the page may call                                      |
| `services`            | up to 3 other local servers to start: `{ id, url, start, readyPath, startTimeoutMs }` |
| `thresholds`          | per-metric maximums, a number or `{ "mobile", "desktop" }`; `null` reports only       |
| `minFontSize`         | the smallest rendered text in CSS px, or `{ "mobile", "desktop" }`                    |
| `assertions`          | up to 16 rendered values bound to project data                                        |
| `journeys`            | up to 8 interactions and their expected results                                       |

A viewport under 768 px wide is mobile. Every threshold above its default is listed under the UI check in the gate and
check reports, `chalko check --json` and MCP `run_check`, even when the check passes, so a loosened check is never
silent. Coverage limits, such as a page longer than its screenshot, are listed the same way. A part of a page that was
not measured, though a threshold needed it, is more than a note: the result is at most Needs review (see
[Rendered UI](COMPLETION-GATE.md#rendered-ui)).

### Thresholds

| Metric                | Default max                    |
| --------------------- | ------------------------------ |
| `pageErrors`          | 0                              |
| `consoleErrors`       | 0                              |
| `failedRequests`      | 0                              |
| `blank`               | 0                              |
| `overflow.horizontal` | 0 (px)                         |
| `overlap.area`        | 0 (px²)                        |
| `controls.unnamed`    | 0                              |
| `images.missingAlt`   | 0                              |
| `contrast.belowAA`    | 0                              |
| `focus.noIndicator`   | 0                              |
| `targets.below24`     | mobile 0, desktop not enforced |
| `targets.below44`     | not enforced                   |

### Assertions

A value on a page must equal what a JSON file in the project says. The file becomes a validator input, so an agent
cannot make a wrong total pass by editing the data.

```json
{
  "id": "cart-total",
  "route": "/cart",
  "selector": "#total",
  "source": "data/cart.json",
  "at": "/items",
  "aggregate": "sum",
  "field": "price",
  "locale": "en-US"
}
```

`aggregate` is `sum`, `min` or `max` over `field`, `count` of the array at `at` (a JSON pointer), or `value` at `at`.
Numbers are compared exactly as decimals. The page must show the number in the locale's format; a currency sign or unit
around it is allowed.

### Journeys

Steps played in the running app, on its own origin only:

```json
{
  "id": "add-to-cart",
  "route": "/",
  "steps": [
    { "action": "click", "target": { "role": "button", "name": "Add to cart" } },
    { "action": "assertText", "target": { "selector": "#count" }, "expected": "1" },
    { "action": "reload" },
    { "action": "assertText", "target": { "selector": "#count" }, "expected": "1" }
  ]
}
```

Actions: `fill`, `type`, `select`, `click`, `press`, `reload`, `assertText`, `assertContains`, `assertCount`,
`assertVisible`, `assertValue`. A target is `{ "selector" }` or `{ "role", "name" }` with role `button`, `textbox`,
`combobox`, `checkbox` or `link`. `allowStatus` lists HTTP error codes the app is expected to answer, such as the 401 of
a wrong password. A journey has at most 20 steps.
