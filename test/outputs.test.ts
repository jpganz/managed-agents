// Research outputs: the requester ticks which documents and presentations they want,
// phases run only for what was ticked, everything lands in output/<KEY>/ and nothing is lost.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-outputs-'));
process.env.FACTORY_PROVIDER = 'mock';
process.env.FACTORY_DATA_DIR = path.join(dir, 'data');
process.env.FACTORY_OUTPUT_DIR = path.join(dir, 'output');
process.env.MOCK_DELAY_MS = '5';

const { createFactoryServer } = await import('../src/server.ts');
const { all, one } = await import('../src/db.ts');
const { executeTool, toolsFor } = await import('../src/tools.ts');
const { buildDeck, DeckSpec, markdownToPdf } = await import('../src/docgen.ts');

const f = createFactoryServer();
before(() => f.dispatcher.start(10));
after(async () => { await f.dispatcher.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

async function waitFor(fn: () => boolean, ms = 30000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
}
const st = (id: number) => one<{ status: string; human_kind: string | null; phase_index: number }>(f.db, 'SELECT status, human_kind, phase_index FROM tickets WHERE id = ?', id)!;
const waitHuman = (id: number, kind: string) => waitFor(() => st(id).status === 'awaiting_human' && st(id).human_kind === kind);
const phasesRun = (id: number) => [...new Set(all<{ phase: string }>(f.db, 'SELECT phase FROM runs WHERE ticket_id = ? ORDER BY started_at, rowid', id).map((r) => r.phase))];
const out = (key: string, file = '') => path.join(dir, 'output', key, file);

/** Through discovery: answer the questions and sign off the context. */
async function discover(id: number) {
  await waitHuman(id, 'clarification');
  f.dispatcher.answerQuestions(id, ['The steering group', 'A decision this month']);
  await waitHuman(id, 'gate');
  f.dispatcher.humanDecision(id, 'approve');
}

test('documents and presentations: only what was ticked, all in output/<KEY>/', async () => {
  const t = f.dispatcher.createTicket({ title: 'Should we move payments to the new ledger', description: 'We need to decide this quarter.', pipeline: 'research',
    outputs: ['short', 'glossary', 'doc_pdf', 'slides_pptx', 'slides_pdf'], output_notes: 'For the steering group; no jargon.' });
  await discover(t.id);
  await waitFor(() => st(t.id).status === 'awaiting_human' && st(t.id).phase_index === 3);
  assert.equal(st(t.id).human_kind, 'gate');
  assert.deepEqual(phasesRun(t.id), ['discovery', 'write', 'present', 'verify']);

  const files = fs.readdirSync(out(t.key)).sort();
  assert.deepEqual(files, ['MANIFEST.md', 'glossary.md', 'glossary.pdf', 'slides-speaker-notes.md', 'slides.pdf', 'slides.pptx', 'summary.md', 'summary.pdf', 'verification-report.md']);
  assert.ok(!files.includes('report.md'), 'the full report was not ticked');
  const pptx = fs.readFileSync(out(t.key, 'slides.pptx'));
  assert.equal(pptx.subarray(0, 2).toString(), 'PK');
  assert.equal(spawnSync('unzip', ['-tq', out(t.key, 'slides.pptx')]).status, 0, 'the .pptx is a valid zip');
  assert.match(spawnSync('unzip', ['-l', out(t.key, 'slides.pptx')]).stdout.toString(), /ppt\/slides\/slide3\.xml/);
  for (const pdf of ['slides.pdf', 'summary.pdf', 'glossary.pdf']) {
    const b = fs.readFileSync(out(t.key, pdf)).toString('latin1');
    assert.ok(b.startsWith('%PDF-1.4') && b.trimEnd().endsWith('%%EOF'), pdf);
  }
  assert.equal((fs.readFileSync(out(t.key, 'slides.pdf')).toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 3);
  // who wrote what
  const manifest = fs.readFileSync(out(t.key, 'MANIFEST.md'), 'utf8');
  assert.match(manifest, /\| summary\.md \| tech_writer \| write \|/);
  assert.match(manifest, /\| slides\.pptx \| presenter \| present \|/);
  // the brief told the agents what to make and where
  const present = one<{ id: string }>(f.db, "SELECT id FROM runs WHERE ticket_id = ? AND phase = 'present' AND kind = 'work'", t.id)!;
  const brief = JSON.parse(one<{ data: string }>(f.db, "SELECT data FROM events WHERE run_id = ? AND type = 'brief'", present.id)!.data).text;
  assert.match(brief, /Outputs requested on this ticket: Short summary \(short\)/);
  assert.match(brief, /For the steering group; no jargon\./);
  assert.match(brief, /This phase is responsible for: doc_pdf, slides_pptx, slides_pdf/);
  f.dispatcher.humanDecision(t.id, 'approve');
  assert.equal(st(t.id).status, 'done');
});

test('phases for outputs nobody asked for are skipped', async () => {
  const docsOnly = f.dispatcher.createTicket({ title: 'Docs only', description: 'Just the report.', pipeline: 'research', outputs: ['long'] });
  const slidesOnly = f.dispatcher.createTicket({ title: 'Slides only', description: 'Just a deck.', pipeline: 'research', outputs: ['slides_pdf'] });
  await Promise.all([discover(docsOnly.id), discover(slidesOnly.id)]);
  await Promise.all([docsOnly, slidesOnly].map((t) => waitFor(() => st(t.id).status === 'awaiting_human' && st(t.id).phase_index === 3)));
  assert.deepEqual(phasesRun(docsOnly.id), ['discovery', 'write', 'verify']);
  assert.deepEqual(phasesRun(slidesOnly.id), ['discovery', 'present', 'verify']);
  assert.ok(fs.existsSync(out(docsOnly.key, 'report.md')) && !fs.existsSync(out(docsOnly.key, 'slides.pdf')));
  assert.ok(fs.existsSync(out(slidesOnly.key, 'slides.pdf')) && !fs.existsSync(out(slidesOnly.key, 'slides.pptx')) && !fs.existsSync(out(slidesOnly.key, 'report.md')));
  const skipped = all<{ body: string }>(f.db, "SELECT body FROM comments WHERE ticket_id = ? AND body LIKE 'Skipping%'", slidesOnly.id);
  assert.match(skipped[0].body, /"Write the documents"/);
  // defaults when nothing is ticked; unknown outputs are refused
  const d = f.dispatcher.createTicket({ title: 'Defaults', description: 'x', pipeline: 'research' });
  assert.deepEqual(JSON.parse(one<{ outputs: string }>(f.db, 'SELECT outputs FROM tickets WHERE id = ?', d.id)!.outputs), ['long', 'short']);
  f.dispatcher.humanDecision(d.id, 'cancel');
  assert.throws(() => f.dispatcher.createTicket({ title: 'Bad', description: 'x', pipeline: 'research', outputs: ['video'] }), /does not offer these outputs: video/);
});

test('nothing in the output folder is lost: no overwriting another role, own rewrites kept in _history', async () => {
  const t = f.dispatcher.createTicket({ title: 'Keep everything', description: 'x', pipeline: 'research', outputs: ['short'] });
  f.dispatcher.humanDecision(t.id, 'cancel');
  const ticket = one<never>(f.db, 'SELECT * FROM tickets WHERE id = ?', t.id)!;
  const ws = f.dispatcher.workspaceFor(ticket);
  const ctx = (role: string, runId: string) => {
    const agent = f.factory.agents.get(role)!;
    f.db.prepare("INSERT INTO runs (id, ticket_id, phase, round, role, kind, agent_version, model, status) VALUES (?, ?, 'x', 1, ?, 'work', 'v', 'm', 'running')").run(runId, t.id, role);
    return { defs: toolsFor(agent, 'work'), c: { db: f.db, factory: f.factory, ticket, runId, agent, kind: 'work' as const, phase: role === 'tech_writer' ? 'write' : 'present', workspace: ws, emit: () => {}, requestApproval: async () => ({ approved: true }) } };
  };
  const w = ctx('tech_writer', 'run_w');
  const p = ctx('presenter', 'run_p');
  assert.ok(!(await executeTool('write_file', { path: '@output/summary.md', content: 'v1' }, w.defs, w.c)).is_error);
  const r2 = await executeTool('write_file', { path: '@output/summary.md', content: 'v2' }, w.defs, w.c);
  assert.match(r2.content, /previous version is kept as @output\/_history\/summary\.v1\.md/);
  assert.equal(fs.readFileSync(out(t.key, '_history/summary.v1.md'), 'utf8'), 'v1');
  assert.equal(fs.readFileSync(out(t.key, 'summary.md'), 'utf8'), 'v2');
  const r3 = await executeTool('write_file', { path: '@output/summary.md', content: 'changed by presenter' }, p.defs, p.c);
  assert.ok(r3.is_error);
  assert.match(r3.content, /written by tech_writer .* kept as it is.*summary-presenter\.md/);
  const r4 = await executeTool('edit_file', { path: '@output/summary.md', old_text: 'v2', new_text: 'x' }, p.defs, p.c);
  assert.ok(r4.is_error);
  assert.equal(fs.readFileSync(out(t.key, 'summary.md'), 'utf8'), 'v2');
  // the presenter reads the writer's document and builds from it
  assert.equal((await executeTool('read_file', { path: '@output/summary.md' }, p.defs, p.c)).is_error, undefined);
  assert.ok((await executeTool('write_file', { path: '@output/_history/x.md', content: 'x' }, w.defs, w.c)).is_error);
  assert.ok((await executeTool('write_file', { path: '@repos/x.md', content: 'x' }, w.defs, w.c)).is_error);
  const pdf = await executeTool('build_pdf', { source: '@output/summary.md' }, p.defs, p.c);
  assert.match(pdf.content, /Built @output\/summary\.pdf/);
  assert.match((await executeTool('read_file', { path: '@output/summary.pdf' }, p.defs, p.c)).content, /binary file/);
  // too much text on a slide: refused with the slide named, nothing written
  const crowded = await executeTool('build_presentation', { formats: ['pptx'], file_name: 'crowded', deck: { title: 'X', slides: [{ layout: 'bullets', title: 'Everything', bullets: Array.from({ length: 10 }, () => 'A very long bullet that goes on and on about many details nobody can read from the back of the room, '.repeat(2).slice(0, 380)) }] } }, p.defs, p.c);
  assert.ok(crowded.is_error);
  assert.match(crowded.content, /Slide 2 \("Everything"\): too much text/);
  assert.ok(!fs.existsSync(out(t.key, 'crowded.pptx')));
});

test('the deck and PDF builders make well-formed files, including Danish letters', () => {
  const deck = DeckSpec.parse({ title: 'Flytning af betalinger: æ ø å', slides: [
    { layout: 'bullets', title: 'Svaret', bullets: ['Ja — i to trin', { text: 'Kort først', sub: ['70 % af volumen'] }], notes: 'Kilde: rapport.' },
    { layout: 'two_column', title: 'Før og efter', left: { heading: 'Før', bullets: ['Manuel afstemning'] }, right: { heading: 'Efter', bullets: ['Automatisk'] } },
    { layout: 'quote', title: 'Økonomi', text: 'Vi sparer en dag hver måned.', subtitle: 'Økonomichef' },
  ] });
  const r = buildDeck(deck, ['pptx', 'pdf']);
  assert.deepEqual(r.problems, []);
  assert.equal(r.slides, 4); // a title slide is added
  const xml = (name: string) => spawnSync('unzip', ['-p', '/dev/stdin', name], { input: r.pptx }).stdout?.toString() ?? '';
  const tmp = path.join(dir, 'deck.pptx');
  fs.writeFileSync(tmp, r.pptx!);
  const slide2 = spawnSync('unzip', ['-p', tmp, 'ppt/slides/slide2.xml']).stdout.toString();
  assert.match(slide2, /Ja — i to trin/);
  assert.match(spawnSync('unzip', ['-p', tmp, 'ppt/notesSlides/notesSlide2.xml']).stdout.toString(), /Kilde: rapport\./);
  void xml;
  const pdf = r.pdf!.toString('latin1');
  assert.match(pdf, /\/Count 4/);
  const doc = markdownToPdf('# Rapport\n\nSvar: **ja**.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n', { title: 'Rapport' }).toString('latin1');
  assert.match(doc, /^%PDF-1\.4/);
});
