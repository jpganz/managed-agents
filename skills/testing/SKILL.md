---
name: testing
description: How to prove acceptance criteria with node:test and report the results.
---
# Testing

- Put tests in `test/*.test.js`, using `node:test` and `node:assert/strict`.
- Name each test after the criterion it proves, e.g. `test('AC2: rejects null input with a clear error', ...)`.
- One behaviour per test. Cover the edge cases and errors in the spec.
- Run with `node --test` from the workspace root and copy the summary into the report.

test-report.md format:

| Criterion | Test(s) | Result |
|---|---|---|
| AC1 ... | `AC1: ...` | pass / fail |

End the report with a one-line verdict: all criteria met, or which ones fail.
