---
name: business-verification
description: How to grade a finished ticket against the business need with a rubric and evidence.
---
# Business verification

## Build the rubric first
From get_ticket and context.md, write a rubric before looking at the work. Use 5-10 criteria, each independently gradeable:
- every acceptance criterion (requester's and refined);
- the success measure in the business context;
- each important constraint (must not break X, must follow policy Y);
- usability for the named users (is it documented in their terms?).

## Grade each criterion with evidence
For each one: **met / partly met / not met / cannot tell**, and the evidence (file and line, test name and result, README section). "Cannot tell" counts as not met; say what evidence is missing.

## verification-report.md format

| # | Criterion | Evidence | Verdict |
|---|---|---|---|

Then a short verdict: approve, or the list of gaps in business terms.

## Decision
- Approve only when every criterion is met.
- Request changes otherwise. Each issue says what is missing, why it matters to the requester, and how the fix will be visible. Severity: blocker if the requester would reject the result; major if it works but misses the stated goal; minor only as a note in an approval.
