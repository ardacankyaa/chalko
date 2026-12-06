## What changes and why

<!-- What was wrong or missing, how you found it, and how this change addresses it. Link the issue if there is one. -->

## How it was checked

<!-- Commands you ran and their results. Behavior changes need a regression test that fails without the change. -->

- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npm run format:check`
- [ ] UI changes: `node qa/browser.mjs` and the rendered screenshots were inspected
- [ ] MCP or setup-export changes: `node qa/project-integration.mjs`

## Checklist

- [ ] No check, threshold or test was weakened, skipped or removed to make this pass.
- [ ] Docs and the CLI help are updated where behavior or options changed.
- [ ] No credentials, personal data, local artifacts or machine-specific paths are included.
