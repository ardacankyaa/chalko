# Skills in this repository

## Portable product workflow

`skills/harness-review/SKILL.md` is the review workflow copied by the panel and setup generator. Codex, Claude Code and Cursor receive the same core instructions in their native format. Its concise Outcome / Context / Approach / Boundaries / Done structure follows a short goal / boundaries / done pattern.

The portable skill explicitly separates measured rendering checks from visual/design judgment: code structure, integrations, failures and rendered desktop/mobile/empty/error states are relevant where applicable. Passing tests or capturing a screenshot alone does not establish visual quality. The static export remains byte-identical to the portable source; the local development skill copy is a separate tool, not silently overwritten.

The portable skill is self-contained. Installing it in another application does not install this repository's development tools.

## Development tools

Three project skills help coding agents that work on this repository. They were written for Chalko and contain no third-party material.

| Skill                  | Project location                         | Use                                                                                                  |
| ---------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Chalko command design  | `.agents/skills/chalko-command-design/`  | Add, change or review a `chalko` command, option, exit code or JSON output, and the hook commands.   |
| Chalko browser QA      | `.agents/skills/chalko-browser-qa/`      | Check the panel, the public guide and the target-app UI check in a real browser with the QA scripts. |
| Chalko security review | `.agents/skills/chalko-security-review/` | Keep hook, permit, server, process, path and report boundaries intact, or review one of them.        |

Codex reads this repository's `.agents/skills/`. Claude Code does not read that folder; open the relevant `SKILL.md` directly. No global skills or application settings are changed.

## Applying them

Use the skill that matches the change. Do not invoke every skill for every task. The static Pages build excludes `.agents/`.
