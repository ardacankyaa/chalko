# CHALKO privacy policy

Effective 14 December 2026

CHALKO runs on your machine or in the environment where you install it. You can run local checks without creating a CHALKO account. The project does not operate a hosted service that collects your review sessions.

## What stays on your machine

The CLI and hooks inspect files in the selected project and process information supplied by your coding agent. A run can record paths, source excerpts, instructions, check output, review findings, screenshots, session identifiers, usage and quota information. CHALKO uses these records to explain decisions, verify changes and resume interrupted work.

Look in the project's `.chalko/` directory for checkpoints and reports, including `task.json` and `gate-report.md`. The MCP review queue defaults to `.chalko/mcp-review.json`. A custom state path, an exported report or a QA run can put files elsewhere. The optional panel uses browser storage for local state and preferences.

## When data can leave your machine

- **Coding agents and MCP clients.** A hook can return findings to the active session. The review bridge exchanges job context, evidence and state with the connected client over standard input and output. The client may forward that information to its model provider.
- **Review and repair.** Configured agents and APIs can receive prompts, project content, check results and, for visual review, screenshots. The provider's settings and retention terms apply. Review the selected adapter and permissions before using private material.
- **Project checks and browsers.** Commands you authorize can read project data and contact external services. Playwright opens the target application for rendered checks. That application can make network requests, and captures can include everything visible on the page. Use test data and avoid signed-in personal sessions.
- **Sharing.** Inspect reports, screenshots and logs before posting them. Keep local run data out of version control. Never include credentials or private evidence in public issues.

## Retention and controls

Local records can persist between sessions. After all work has stopped and pending writes have been reconciled, remove the specific records and exports you no longer need. Deleting checkpoints can prevent recovery. Keep configuration and active locks intact. Clear site data for the local panel to remove its browser state. Local deletion does not remove copies in backups, shared reports, host transcripts or provider systems.

## Website and contact

The product page uses local assets and has no analytics scripts. If you visit a copy hosted on GitHub Pages, [GitHub records visitor IP addresses for security](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages). External links take you to services with their own privacy practices.

For general questions, [open a public issue](https://github.com/ardacankyaa/chalko/issues) with no private details. For suspected exposure of sensitive information, follow the [private reporting instructions](https://github.com/ardacankyaa/chalko/blob/main/SECURITY.md).
