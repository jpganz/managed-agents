---
name: investigation
description: How to research the context behind a request, when to ask the requester, and what the context must contain.
---
# Investigation

## Order of work
1. **Decompose** the request into 3-5 sub-questions that, answered together, explain what is really needed. Typical ones: Who uses it and when? What problem does it remove? What does success look like, measurably? What must it not break (systems, policies, regulations)? What has been tried before?
2. **Internal sources first** (Confluence): search by product name, team, feature words, and synonyms. Open the 3-8 most relevant pages. Check page dates and owners; an old page may be outdated.
3. **External sources** (web) only for outside facts: standards, laws, vendor docs, APIs. Prefer the official source.
4. **Ask the requester** only what the sources could not answer and what changes the work. 2-5 questions is typical. Give options when you can. Wait for the answers before writing the context.
5. **Write the context** with update_context, then submit.

## What context.md must contain
- **Refined request**: one paragraph in the requester's words.
- **Goal and success measure**: how the requester will judge it, ideally a number or an observable change.
- **Users and situations**: who, how often, on what.
- **Constraints**: systems, data, policies, deadlines, budget.
- **Definitions**: terms that mean something specific here.
- **Related work and decisions**: with links.
- **Acceptance criteria**: numbered and testable, including at least one business outcome.
- **Sources**: every non-obvious fact cited inline as [n], with the list at the end (title, link, date if known).
- **Confidence and gaps**: what is uncertain, where sources disagreed, what was assumed and should be confirmed.

## Citations
Before you save, check each citation: replace a summary or a blog with the primary source behind it, and mark any claim where no stronger source exists.
