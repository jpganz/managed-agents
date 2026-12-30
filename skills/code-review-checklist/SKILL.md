---
name: code-review-checklist
description: A checklist for reviewing a change and deciding what blocks it.
---
# Code review checklist

Go through these in order and note file:line for every finding.

1. **Does it do what the spec says?** Check each acceptance criterion against the code path that implements it.
2. **Errors and edge cases**: empty, null, very large and malformed inputs; failures of files, network or dependencies.
3. **Security**: injection (shell, SQL, paths), secrets in code, unsafe deserialization, missing input validation at trust boundaries.
4. **Readability**: could a new team member change this safely?
5. **Tests**: is the behaviour testable as written?

Severity:
- **blocker**: wrong behaviour against a criterion, data loss, or a security hole.
- **major**: likely bug or missing error handling the spec requires.
- **minor**: readability or small improvements. Minor issues alone never justify request_changes; mention them in an approval instead.
