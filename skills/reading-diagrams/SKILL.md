---
name: reading-diagrams
description: How to transcribe an architecture diagram image into precise, checkable text.
---
# Reading diagrams

For each diagram, in diagrams.md:

1. **Source**: file path or page and attachment name; date or version if shown.
2. **Legend and notation**: what shapes, colours, line styles and icons mean, if the diagram says. If it doesn't, describe them neutrally ("dashed line") and don't guess the meaning.
3. **Boundaries and groups**: each box that contains other boxes (a system boundary, a cloud account, a team area), with its label.
4. **Elements**: a table, one row per box/icon: number, exact label text, shape/icon, which group it is in, any technology written on it.
5. **Connections**: a table, one row per arrow or line: number, from element, to element, direction (one-way, both, none), label text, line style.
6. **Text notes** on the diagram, verbatim.
7. **Unreadable or ambiguous**: anything too small or blurred to read for certain, or an arrow whose end you can't trace. Say what you can see; never invent a label.
8. **Count check**: number of elements and connections you transcribed, so a checker can compare.

Then a short **"What this diagram says"** paragraph in plain words, and which C4 level it is closest to (landscape, container, component, deployment).

Work zone by zone (top-left to bottom-right) for big diagrams. If a diagram is too dense to read in one view, say so; a person can provide a larger export.
