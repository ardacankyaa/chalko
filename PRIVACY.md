# Chalko privacy policy

Effective 24 December 2026

Chalko runs on your machine or in your CI. It has no account, no hosted service and no telemetry.

## What stays on your machine

The gate reads the files of the project it is installed in and the events your coding agent sends to its hook. It
writes:

- reports in the project's `.chalko/` folder: `gate-report.md`, `check-report.md`, and screenshots and measurements in
  `.chalko/ui/`;
- gate state in `~/.chalko/projects/<hash>/`, or under `CHALKO_STATE_DIR`: rounds, file hashes, digests of the
  assertions, titles, table cases and code of test files, the config pin, the last findings and accepted findings with their reasons.

Reports can contain paths, check output and short source excerpts. Findings name the file and line of a secret, never
the secret itself.

## When data can leave your machine

- **Your coding agent.** What the gate sends back to the agent becomes part of its session, and the agent's provider
  receives it under its own terms.
- **Reviewers.** With `--agent` or `--visual-agent`, the changed files, the criteria files and, for visual review, the
  screenshots are sent to your own `claude` or `codex` CLI, which sends them to its provider.
- **Project checks and the app.** Checks you trust can do anything the project's code does, including network requests.
  The rendered UI check blocks the page's requests to other origins, except styles, scripts, fonts, images and media.
  Use test data rather than a signed-in personal session.
- **Sharing.** Read reports and screenshots before you post them. Keep `.chalko/` out of version control.

## Removing it

`chalko install-hooks --harness all --uninstall` removes the hooks. Delete `.chalko/` in the project and the project's
folder under `~/.chalko/projects/` to remove the local records. This does not remove copies in agent transcripts or
provider systems.

## Website and contact

The product page uses local assets and has no analytics. If you visit it on GitHub Pages,
[GitHub records visitor IP addresses for security](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages).

For questions, [open a public issue](https://github.com/ardacankyaa/chalko/issues) with no private details. For
suspected exposure of sensitive information, follow the
[private reporting instructions](https://github.com/ardacankyaa/chalko/blob/main/SECURITY.md).
