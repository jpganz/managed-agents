---
name: document-formats
description: The structure of each written output - full report, short summary, glossary - and how to keep them consistent.
---
# Document formats

Write each requested format to its own file in @output/. Same facts, same terms, same numbers in all of them.

## Full report: @output/report.md
For the reader who will act on it and wants the reasoning.
1. `# <Question or topic>`, then a line: `Prepared for <requester> · <ticket key> · <date>`.
2. **Answer**: 3-6 sentences that answer the refined question directly. No preamble.
3. **Recommendation / what to do next** (when the question asks for a decision), as numbered actions with owners if known.
4. **Findings**: one `##` section per sub-question from discovery. Each finding is a short paragraph or table, followed by its source, e.g. `[2]`.
5. **Options compared** (when there are options): a table with the criteria that matter to the requester.
6. **Confidence and gaps**: what is solid, what is assumed, what nobody could confirm, and what would change the answer.
7. **Sources**: numbered list, the same numbering used in the text (page title + space for Confluence, URL for the web, path for files).
Length: as long as the content needs, usually 3-8 pages. Prefer tables to long paragraphs.

## Short summary: @output/summary.md
For the busy reader: one page, readable in two minutes.
- `# <Topic>: summary`, one line with ticket key and date.
- **The answer** in two or three sentences.
- **Key points**: 3-6 bullets, each one sentence, numbers included.
- **What we recommend** (if a decision is asked): 1-3 bullets.
- **Watch out for**: the one or two biggest risks or gaps.
- A last line pointing to the full report (if written) for evidence.
Under 350 words. No new facts: everything comes from the report or the context.

## Glossary: @output/glossary.md
For readers new to the domain.
- `# Glossary: <topic>`, then a table: `| Term | Meaning | Where it matters |`, sorted A-Z.
- Include acronyms, system names, team names and business terms that appear in the other documents or in context.md, and the ones a newcomer would trip over.
- Define each in one plain sentence; say what it is not if it is often confused (e.g. "Ledger API (not the Ledger database)").
- If an acronym has several meanings in the organisation, list each with its context.

## Consistency check before you submit
- The summary's numbers match the report's.
- Every glossary term is spelled the same way everywhere.
- Each source cited in the summary appears in the report's sources.
- The documents answer the refined question, not a neighbouring one.
