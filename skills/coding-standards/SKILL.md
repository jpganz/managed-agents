---
name: coding-standards
description: The team's coding conventions for JavaScript/Node projects.
---
# Coding standards

- Node.js 22, ES modules (`import`/`export`), no build step unless the spec asks for one.
- Prefer the standard library. Add a dependency only when it saves real work, and say why in a comment on the ticket.
- Small functions with clear names. Comments explain why, not what.
- Validate inputs at the boundaries. Errors must say what went wrong and how to fix it.
- Never put secrets, tokens or personal data in code, logs or test fixtures.
- Tests use the built-in `node:test` and `node:assert/strict`; run them with `node --test`.
