---
name: writing-specs
description: How to write and judge a specification with testable acceptance criteria.
---
# Writing specs

A good spec has these sections, in this order:

1. **Problem**: one paragraph. Who needs what, and why.
2. **Behaviour**: what the result does, from the user's point of view.
3. **Acceptance criteria**: a numbered list (AC1, AC2, ...). Each one:
   - describes one observable behaviour,
   - can be checked by a test or a person without asking the author,
   - uses concrete values ("returns an error 'input is required' for null"), not adjectives ("handles errors well").
4. **Edge cases and errors**: inputs at the limits, empty or missing input, failures of things it depends on.
5. **Out of scope**: what it deliberately does not do.
6. **Assumptions**: decisions the author made that the requester did not specify.

When judging a spec, the most common problems are: criteria that cannot be tested, two criteria that contradict each other, error behaviour left undefined, and scope that silently grew beyond the ticket.
