// Shows how the factory turns content into files, using the same code the
// presenter's tools use (src/docgen.ts). Rebuilds examples/sample-output/AF-12/:
//   node --experimental-strip-types examples/build-sample-output.ts
// Agents don't run this: they call build_presentation and build_pdf, which do the same.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeckSpec, buildDeck, markdownToPdf, notesMarkdown } from '../src/docgen.ts';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sample-output', 'AF-12');

// 1. The deck, described the way the presenter describes it (validated by the same schema).
const deck = DeckSpec.parse({
  title: 'Should we move card payments to the new ledger this year?',
  subtitle: 'AF-12 · Steering group · Example Bank (fictional)',
  footer: 'AF-12 · Card payments on the new ledger',
  slides: [
    { layout: 'title', title: 'Should we move card payments to the new ledger this year?', subtitle: 'AF-12 · Steering group · sample output' },
    { layout: 'bullets', title: 'Yes: move in two steps', bullets: ['Step 1: card payments in Q2', 'Step 2: SEPA after the bank certifies ISO 20022 (Q3)', 'Staying is not an option: support ends in 2028', 'Cost: about 3 people for 2 quarters'],
      notes: 'Open with the answer. Sources: report.md, Answer; Payments overview [1].' },
    { layout: 'bullets', title: 'Card payments first deliver most of the benefit', bullets: ['Card payments are 70% of volume', { text: 'Reconciliation becomes automatic', sub: ['Saves a day at every month-end close'] }],
      notes: 'Sources: report.md, Findings: Volume and benefit [1][4].' },
    { layout: 'table', title: 'Options compared', columns: ['Option', 'Cost', 'Risk', 'Time'], rows: [
      ['Big bang', 'Low', 'High: one cut-over, no fallback', '1 quarter'],
      ['Two steps (recommended)', 'Medium', 'Low', '2 quarters'],
      ['Stay', 'Rising', 'Medium: out of support 2028', 'none']] },
    { layout: 'two_column', title: 'What changes for whom', left: { heading: 'Finance', bullets: ['Automatic reconciliation', 'Faster month-end close'] }, right: { heading: 'Engineering', bullets: ['One ledger API instead of three', 'Retire the nightly batch job'] } },
    { layout: 'quote', title: 'Finance', text: 'If reconciliation is automatic we save a full day every month.', subtitle: 'Head of Finance, interview 12 December (fictional)' },
    { layout: 'bullets', title: 'Decision needed today', bullets: ['Approve step one (card payments, Q2)', 'Decide step two when the bank confirms its date', 'Fallback: one month of dual booking'] },
  ],
});
const built = buildDeck(deck, ['pptx', 'pdf']);
if (built.problems.length) { console.error(built.problems.join('\n')); process.exit(1); }
fs.writeFileSync(path.join(dir, 'slides.pptx'), built.pptx!);
fs.writeFileSync(path.join(dir, 'slides.pdf'), built.pdf!);
fs.writeFileSync(path.join(dir, 'slides-speaker-notes.md'), notesMarkdown(deck));
fs.writeFileSync(path.join(dir, 'slides.deck.json'), JSON.stringify(deck, null, 2) + '\n');

// 2. PDFs of the written documents (what build_pdf does).
for (const name of ['report', 'summary', 'glossary']) {
  const md = fs.readFileSync(path.join(dir, `${name}.md`), 'utf8');
  const title = /^#\s+(.+)$/m.exec(md)![1];
  fs.writeFileSync(path.join(dir, `${name}.pdf`), markdownToPdf(md, { title, subtitle: 'AF-12 · sample output' }));
}
console.log(`Built ${built.slides} slides and 3 PDFs in ${path.relative(process.cwd(), dir)}/`);
