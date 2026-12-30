---
name: presentation-design
description: How to turn a report into a short, clear deck with build_presentation - storyline, slide types, text limits, speaker notes.
---
# Presentation design

## Storyline (answer first)
1. Title slide: the question as the title, the ticket key and date as subtitle.
2. The answer: a bullets slide whose title IS the answer ("Yes: move in two steps"), 3-4 bullets of support.
3. One slide per key finding (3-6 slides). The title states the finding as a sentence; the body proves it.
4. Options compared (when there are options): a table slide.
5. Risks and gaps: what could change the answer.
6. Next steps / decision needed: who does what, by when.
7. Optional: a section slide "Appendix" followed by glossary or source slides.
Aim for 6-12 slides. A deck for executives: fewer, plainer. A deck for a working team: may add detail slides.

## Slide types (layout)
- `title`: the cover. `section`: a divider between parts.
- `bullets`: up to 6 bullets, each under ~15 words; `sub` for at most 2-3 short sub-points. `text` adds one short line under the title.
- `two_column`: before/after, pros/cons, team A/team B. Give each column a heading.
- `table`: up to 6 columns and 8 rows; short cells (a few words).
- `quote`: a striking line from an interview or page, with the source as subtitle.

## Rules
- Titles are messages, not labels: "Card payments are 70% of volume" beats "Volume".
- One idea per slide. If build_presentation says a slide is too full, split it.
- Numbers and names exactly as in the documents. No new facts.
- Put the detail and the source citations in `notes` (speaker notes): what to say, and where each claim comes from (e.g. "Source: report.md §2, Confluence 'Ledger overview'").
- Use `footer` for the ticket key and topic; `accent` only if the requester asked for a colour (e.g. company colour).
- Formats: ask build_presentation for exactly the formats requested (pptx, pdf, or both) in one call.
- Leave file_name at its default (slides): the output folder is already per ticket. Use another name only for a second deck (e.g. slides-appendix).
