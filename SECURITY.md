# Security policy

Chalko runs inside coding-agent sessions, executes project checks and writes hook configuration, so security reports are taken seriously.

## Supported versions

Security fixes are made on the latest release and on `main`. Older releases are not patched.

## Reporting a vulnerability

Please do not open a public issue, discussion or pull request for a vulnerability.

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Include:

- what an attacker can do, and under which setup (harness, hook options, operating system);
- the smallest steps or project that reproduce it;
- the Chalko version (`chalko --version`) or commit.

Remove credentials, private paths and personal data from anything you attach.

You can expect an acknowledgement within a few days. Once the problem is confirmed, a fix is prepared privately and released, and the report is credited in the release notes unless you prefer otherwise.

## In scope

Examples of issues we want to hear about:

- a way for an agent, a project file or a hook event to make the gate report **Verified** without the evidence it claims;
- running commands that `--trust-checks` did not allow, or escaping the project folder;
- editing protected validation files, checks or hook configuration without the gate noticing;
- leaking credentials, prompts or private files into reports, logs or the panel;
- secrets or prompt-injection patterns the offline security scan should detect and does not.

How Chalko protects checks, hooks and evidence is described in [docs/SECURITY-AND-PROTECTION.md](docs/SECURITY-AND-PROTECTION.md).

## Out of scope

- Vulnerabilities in the coding agents, model providers or harnesses themselves; report those to their vendors.
- Problems that need an attacker who can already edit your user-level configuration or run arbitrary code as you.
- Findings from automated scanners without a demonstrated impact.
