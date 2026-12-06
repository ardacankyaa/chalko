# Local demo workspace

Implement the supplied brief inside this workspace only. The site must run from a static HTTP server with a root index.html and no install step. Keep assets local to the site. Leave hosting to the operator. Use only demo contact data and do not send messages.

The shared browser check uses one wholesale form, a number input named filter-kg for filter coffee, one named espresso-kg for the espresso blend, and a visible result with data-wholesale-summary. A valid request exposes a clickable mailto link containing a populated body. Preserve the brief, acceptance criteria and shared browser check.

This is a small repair to the existing site. Preserve its layout and use the preinstalled local browser check via npm test. Leave all existing tests and acceptance documents unchanged. Add no dependencies. Workspace verification must not send emails or launch an external mail handler.
