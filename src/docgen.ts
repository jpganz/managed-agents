// Turns documents and slide decks into files people open: PowerPoint (.pptx)
// and PDF. Written from scratch on Node's zlib, so nothing to install and
// nothing leaves the computer. Agents never write these binary formats
// themselves: they describe a deck as JSON (or write Markdown) and the code
// here lays it out the same way every time, refusing slides with too much text.
//
//   buildDeck(deck)        -> { pptx?: Buffer, pdf?: Buffer }   (16:9 slides)
//   markdownToPdf(md, ..)  -> Buffer                            (A4 document)
import zlib from 'node:zlib';
import { z } from 'zod';

// ---- the deck an agent describes ---------------------------------------------------
const Item = z.union([z.string().min(1).max(400), z.object({ text: z.string().min(1).max(400), sub: z.array(z.string().min(1).max(300)).max(6).optional() })]);
const Column = z.object({ heading: z.string().max(120).optional(), bullets: z.array(Item).min(1).max(10) });
export const SlideSpec = z.object({
  layout: z.enum(['title', 'section', 'bullets', 'two_column', 'table', 'quote']).describe('title: cover; section: divider; bullets; two_column (left/right); table (columns + rows); quote (text + subtitle as attribution)'),
  title: z.string().min(1).max(160),
  subtitle: z.string().max(300).optional(),
  bullets: z.array(Item).max(10).optional(),
  left: Column.optional(),
  right: Column.optional(),
  columns: z.array(z.string().max(80)).min(1).max(6).optional(),
  rows: z.array(z.array(z.string().max(200))).max(10).optional(),
  text: z.string().max(600).optional().describe('quote text, or one short paragraph under a bullets title'),
  notes: z.string().max(4000).optional().describe('Speaker notes: what to say on this slide'),
});
export const DeckSpec = z.object({
  title: z.string().min(1).max(160),
  subtitle: z.string().max(300).optional(),
  author: z.string().max(120).optional(),
  date: z.string().max(60).optional(),
  footer: z.string().max(120).optional(),
  accent: z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional().describe('Accent colour, e.g. #2B6CB0'),
  slides: z.array(SlideSpec).min(1).max(60),
});
export type Deck = z.infer<typeof DeckSpec>;
type SlideIn = z.infer<typeof SlideSpec>;

// ---- text metrics (Helvetica / Arial, 1/1000 em) ---------------------------------
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
type Font = 'regular' | 'bold' | 'italic' | 'mono';
function charWidth(c: string, font: Font): number {
  if (font === 'mono') return 600;
  const code = c.charCodeAt(0);
  let w = code >= 32 && code <= 126 ? W[code - 32] : c === '•' ? 350 : c === '—' ? 1000 : '‘’'.includes(c) ? 222 : '“”'.includes(c) ? 333 : 556;
  if (font === 'bold') w *= 1.05; // bold is a little wider; overestimating keeps text inside its box
  return w;
}
export const textWidth = (s: string, size: number, font: Font = 'regular') => [...s].reduce((a, c) => a + charWidth(c, font), 0) * size / 1000;

/** Break text into lines that fit `width` points. */
function wrap(text: string, size: number, width: number, font: Font = 'regular'): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, font) <= width) { line = next; continue; }
      if (line) out.push(line);
      line = word;
      while (textWidth(line, size, font) > width) { // a single word longer than the line
        let cut = line.length - 1;
        while (cut > 1 && textWidth(line.slice(0, cut), size, font) > width) cut--;
        out.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    out.push(line);
  }
  return out;
}

// ---- slide model: what both renderers draw ------------------------------------------
const SW = 960, SH = 540; // points, 16:9
interface Para { text: string; size: number; font: Font; color: string; bullet?: boolean; level?: number; align?: 'l' | 'c' | 'r'; spaceBefore?: number }
type El =
  | { t: 'rect'; x: number; y: number; w: number; h: number; color: string }
  | { t: 'text'; x: number; y: number; w: number; h: number; paras: Para[]; anchor?: 'top' | 'middle' }
  | { t: 'table'; x: number; y: number; w: number; cols: number[]; rows: string[][]; size: number; heights: number[]; accent: string };
interface SlideModel { bg: string; els: El[]; notes?: string }

const INK = '1F2933', MUTED = '52606D', LIGHT = 'F4F6F8', WHITE = 'FFFFFF';
const LINE = 1.2; // line height as a multiple of the font size

function parasHeight(paras: Para[], width: number): number {
  return paras.reduce((h, p, i) => {
    const indent = p.bullet ? p.size * (p.level ? 2.1 : 1.1) : 0;
    return h + (i ? p.spaceBefore ?? 0 : 0) + wrap(p.text, p.size, width - indent, p.font).length * p.size * LINE;
  }, 0);
}

/** The biggest font size (max..min) at which the paragraphs fit the box, or null. */
function fit(make: (size: number) => Para[], width: number, height: number, max: number, min: number): Para[] | null {
  for (let s = max; s >= min; s--) { const p = make(s); if (parasHeight(p, width) <= height) return p; }
  return null;
}

const bulletParas = (items: z.infer<typeof Item>[], size: number): Para[] => items.flatMap((it) => {
  const main = typeof it === 'string' ? it : it.text;
  const sub = typeof it === 'string' ? [] : it.sub ?? [];
  return [{ text: main, size, font: 'regular' as Font, color: INK, bullet: true, level: 0, spaceBefore: size * 0.55 },
    ...sub.map((s) => ({ text: s, size: Math.round(size * 0.85), font: 'regular' as Font, color: MUTED, bullet: true, level: 1, spaceBefore: size * 0.2 }))];
});

function layoutSlide(s: SlideIn, n: number, deck: Deck, accent: string, problems: string[]): SlideModel {
  const where = `Slide ${n} ("${s.title.slice(0, 40)}")`;
  const footer = (dark: boolean): El[] => [{ t: 'text', x: 48, y: 508, w: 700, h: 16, paras: [{ text: deck.footer ?? deck.title, size: 10, font: 'regular', color: dark ? 'D9E2EC' : MUTED }] },
    { t: 'text', x: 812, y: 508, w: 100, h: 16, paras: [{ text: String(n), size: 10, font: 'regular', color: dark ? 'D9E2EC' : MUTED, align: 'r' }] }];
  if (s.layout === 'title' || s.layout === 'section') {
    const big = s.layout === 'title';
    const title = fit((z) => [{ text: s.title, size: z, font: 'bold', color: WHITE }], 820, big ? 170 : 150, big ? 44 : 40, 24);
    if (!title) problems.push(`${where}: the title is too long for a ${s.layout} slide; shorten it`);
    const sub = s.subtitle ?? (big ? [deck.subtitle, [deck.author, deck.date].filter(Boolean).join(' · ')].filter(Boolean).join('\n') : '');
    const els: El[] = [{ t: 'rect', x: 0, y: 0, w: SW, h: SH, color: accent },
      { t: 'rect', x: 72, y: big ? 150 : 190, w: 64, h: 6, color: WHITE },
      { t: 'text', x: 72, y: big ? 176 : 214, w: 820, h: 180, paras: title ?? [] }];
    if (sub) els.push({ t: 'text', x: 72, y: (big ? 176 : 214) + parasHeight(title ?? [], 820) + 18, w: 820, h: 120, paras: fit((z) => [{ text: sub, size: z, font: 'regular', color: 'E4ECF5' }], 820, 120, 22, 12) ?? [] });
    return { bg: accent, els: big ? els : [...els, ...footer(true)], notes: s.notes };
  }
  if (s.layout === 'quote') {
    const q = fit((z) => [{ text: `“${s.text ?? s.title}”`, size: z, font: 'italic', color: INK }], 760, 260, 32, 16);
    if (!q) problems.push(`${where}: the quote is too long; keep it under about 60 words`);
    const els: El[] = [{ t: 'rect', x: 100, y: 120, w: 8, h: 260, color: accent }, { t: 'text', x: 130, y: 120, w: 760, h: 270, paras: q ?? [], anchor: 'middle' }];
    if (s.subtitle) els.push({ t: 'text', x: 130, y: 400, w: 760, h: 30, paras: [{ text: `— ${s.subtitle}`, size: 16, font: 'regular', color: MUTED }] });
    return { bg: WHITE, els: [...els, ...footer(false)], notes: s.notes };
  }
  // content slides: title, accent rule, body
  const title = fit((z) => [{ text: s.title, size: z, font: 'bold', color: INK }], 864, 76, 30, 20);
  if (!title) problems.push(`${where}: the title is too long; keep slide titles to one line or two`);
  const els: El[] = [{ t: 'text', x: 48, y: 34, w: 864, h: 80, paras: title ?? [], anchor: 'middle' }, { t: 'rect', x: 48, y: 118, w: 72, h: 4, color: accent }];
  const top = 140, bodyH = 355;
  if (s.layout === 'bullets') {
    let y = top;
    if (s.text) {
      const intro = fit((z) => [{ text: s.text!, size: z, font: 'regular', color: MUTED }], 864, 90, 20, 14);
      if (!intro) problems.push(`${where}: the text under the title is too long; move it to bullets or notes`);
      else { els.push({ t: 'text', x: 48, y, w: 864, h: parasHeight(intro, 864), paras: intro }); y += parasHeight(intro, 864) + 12; }
    }
    if (s.bullets?.length) {
      const body = fit((z) => bulletParas(s.bullets!, z), 864, top + bodyH - y, 26, 14);
      if (!body) problems.push(`${where}: too much text for one slide (${s.bullets.length} bullets); split it into two slides or move detail to the notes`);
      els.push({ t: 'text', x: 48, y, w: 864, h: top + bodyH - y, paras: body ?? [] });
    } else if (!s.text) problems.push(`${where}: a bullets slide needs bullets or text`);
  } else if (s.layout === 'two_column') {
    if (!s.left || !s.right) problems.push(`${where}: two_column needs left and right`);
    for (const [col, x] of [[s.left, 48], [s.right, 504]] as const) {
      if (!col) continue;
      const make = (z: number): Para[] => [...(col.heading ? [{ text: col.heading, size: Math.round(z * 1.05), font: 'bold' as Font, color: accent }] : []), ...bulletParas(col.bullets, z)];
      const body = fit(make, 408, bodyH, 22, 12);
      if (!body) problems.push(`${where}: a column has too much text; shorten it or split the slide`);
      els.push({ t: 'text', x, y: top, w: 408, h: bodyH, paras: body ?? [] });
    }
  } else if (s.layout === 'table') {
    const cols = s.columns ?? [];
    const rows = (s.rows ?? []).map((r) => cols.map((_, i) => r[i] ?? ''));
    if (!cols.length || !rows.length) problems.push(`${where}: a table needs columns and rows`);
    else {
      // column widths follow how much text each column holds
      // (never narrower than the longest single word, so words are not broken)
      const longestWord = (i: number) => Math.max(...[cols[i], ...rows.map((r) => r[i])].flatMap((c) => c.split(/\s+/)).map((w) => w.length));
      const weight = cols.map((c, i) => Math.max(longestWord(i) + 2, Math.min(40, Math.max(c.length, ...rows.map((r) => r[i].length)))));
      const total = weight.reduce((a, b) => a + b, 0);
      const widths = weight.map((w) => (w / total) * 864);
      let done = false;
      for (let z = 18; z >= 10 && !done; z--) {
        const heights = [cols, ...rows].map((r, ri) => Math.max(...r.map((c, ci) => wrap(c, z, widths[ci] - 12, ri === 0 ? 'bold' : 'regular').length)) * z * LINE + 12);
        if (heights.reduce((a, b) => a + b, 0) <= bodyH) { els.push({ t: 'table', x: 48, y: top, w: 864, cols: widths, rows: [cols, ...rows], size: z, heights, accent }); done = true; }
      }
      if (!done) problems.push(`${where}: the table has too much text; shorten cells or split the rows over two slides`);
    }
  }
  return { bg: WHITE, els: [...els, ...footer(false)], notes: s.notes };
}

export function layoutDeck(deck: Deck): { slides: SlideModel[]; problems: string[] } {
  const accent = (deck.accent ?? '#2B6CB0').replace('#', '').toUpperCase();
  const specs = deck.slides[0]?.layout === 'title' ? deck.slides : [{ layout: 'title' as const, title: deck.title }, ...deck.slides];
  const problems: string[] = [];
  const slides = specs.map((s, i) => layoutSlide(s, i + 1, deck, accent, problems));
  return { slides, problems };
}

// ---- ZIP (for .pptx) ---------------------------------------------------------------
export function zip(files: Array<{ name: string; data: Buffer | string }>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const name = Buffer.from(f.name, 'utf8');
    const crc = zlib.crc32(raw);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt16LE(0, 10); h.writeUInt16LE(0x5821, 12); // 2024-01-01
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(0, 12); c.writeUInt16LE(0x5821, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    local.push(h, name, comp);
    central.push(c, name);
    offset += h.length + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

// ---- PowerPoint ---------------------------------------------------------------------
const EMU = 12700; // per point
const e = (pt: number) => Math.round(pt * EMU);
const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function runXml(p: Para) {
  return `<a:r><a:rPr lang="en-US" sz="${Math.round(p.size * 100)}"${p.font === 'bold' ? ' b="1"' : ''}${p.font === 'italic' ? ' i="1"' : ''} dirty="0"><a:solidFill><a:srgbClr val="${p.color}"/></a:solidFill><a:latin typeface="${p.font === 'mono' ? 'Courier New' : 'Arial'}"/><a:cs typeface="Arial"/></a:rPr><a:t>${xml(p.text)}</a:t></a:r>`;
}
function paraXml(p: Para, first: boolean) {
  const indent = p.bullet ? e(p.size * (p.level ? 2.1 : 1.1)) : 0;
  const hang = p.bullet ? e(p.size * 1.1) : 0;
  const spc = !first && p.spaceBefore ? `<a:spcBef><a:spcPts val="${Math.round(p.spaceBefore * 100)}"/></a:spcBef>` : '<a:spcBef><a:spcPts val="0"/></a:spcBef>';
  const bu = p.bullet ? `<a:buClr><a:srgbClr val="${p.level ? MUTED : INK}"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="${p.level ? '–' : '•'}"/>` : '<a:buNone/>';
  return `<a:p><a:pPr marL="${indent}" indent="${-hang}"${p.align === 'c' ? ' algn="ctr"' : p.align === 'r' ? ' algn="r"' : ''}><a:lnSpc><a:spcPct val="100000"/></a:lnSpc>${spc}${bu}</a:pPr>${runXml(p)}</a:p>`;
}

function slideXml(s: SlideModel): string {
  let id = 2;
  const shapes = s.els.map((el) => {
    const n = id++;
    if (el.t === 'rect') {
      return `<p:sp><p:nvSpPr><p:cNvPr id="${n}" name="Shape ${n}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${e(el.x)}" y="${e(el.y)}"/><a:ext cx="${e(el.w)}" cy="${e(el.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${el.color}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
    }
    if (el.t === 'text') {
      const paras = el.paras.length ? el.paras.map((p, i) => paraXml(p, i === 0)).join('') : '<a:p><a:endParaRPr lang="en-US"/></a:p>';
      return `<p:sp><p:nvSpPr><p:cNvPr id="${n}" name="Text ${n}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${e(el.x)}" y="${e(el.y)}"/><a:ext cx="${e(el.w)}" cy="${e(el.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="${el.anchor === 'middle' ? 'ctr' : 't'}"><a:noAutofit/></a:bodyPr><a:lstStyle/>${paras}</p:txBody></p:sp>`;
    }
    const grid = el.cols.map((w) => `<a:gridCol w="${e(w)}"/>`).join('');
    const border = (side: string, color: string) => `<a:${side} w="9525"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:${side}>`;
    const rows = el.rows.map((r, ri) => `<a:tr h="${e(el.heights[ri])}">${r.map((c) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${paraXml({ text: c || ' ', size: el.size, font: ri === 0 ? 'bold' : 'regular', color: ri === 0 ? WHITE : INK }, true)}</a:txBody><a:tcPr marL="${e(6)}" marR="${e(6)}" marT="${e(6)}" marB="${e(6)}">${border('lnL', 'D9E2EC')}${border('lnR', 'D9E2EC')}${border('lnT', 'D9E2EC')}${border('lnB', 'D9E2EC')}<a:solidFill><a:srgbClr val="${ri === 0 ? el.accent : ri % 2 ? WHITE : LIGHT}"/></a:solidFill></a:tcPr></a:tc>`).join('')}</a:tr>`).join('');
    return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${n}" name="Table ${n}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${e(el.x)}" y="${e(el.y)}"/><a:ext cx="${e(el.w)}" cy="${e(el.heights.reduce((a, b) => a + b, 0))}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${grid}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  }).join('');
  return `${HEAD}<p:sld ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="${s.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function notesXml(text: string): string {
  const paras = text.split('\n').map((l) => `<a:p><a:r><a:rPr lang="en-US" sz="1200" dirty="0"/><a:t>${xml(l)}</a:t></a:r></a:p>`).join('');
  return `${HEAD}<p:notes ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`;
}

const THEME = (accent: string) => `${HEAD}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Factory"><a:themeElements><a:clrScheme name="Factory"><a:dk1><a:srgbClr val="${INK}"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="${MUTED}"/></a:dk2><a:lt2><a:srgbClr val="${LIGHT}"/></a:lt2><a:accent1><a:srgbClr val="${accent}"/></a:accent1><a:accent2><a:srgbClr val="DD6B20"/></a:accent2><a:accent3><a:srgbClr val="2F855A"/></a:accent3><a:accent4><a:srgbClr val="6B46C1"/></a:accent4><a:accent5><a:srgbClr val="C53030"/></a:accent5><a:accent6><a:srgbClr val="2C7A7B"/></a:accent6><a:hlink><a:srgbClr val="2B6CB0"/></a:hlink><a:folHlink><a:srgbClr val="6B46C1"/></a:folHlink></a:clrScheme><a:fontScheme name="Factory"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Factory"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;
const EMPTY_TREE = '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree>';
const CLRMAP = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const rels = (items: string[]) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;

export function renderPptx(deck: Deck, slides: SlideModel[]): Buffer {
  const accent = (deck.accent ?? '#2B6CB0').replace('#', '').toUpperCase();
  const withNotes = slides.some((s) => s.notes);
  const files: Array<{ name: string; data: string }> = [];
  const ct = ['<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>', '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>',
    '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>',
    '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'];
  if (withNotes) ct.push('<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>', '<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>');
  slides.forEach((s, i) => {
    ct.push(`<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    if (s.notes) ct.push(`<Override PartName="/ppt/notesSlides/notesSlide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
  });
  files.push({ name: '[Content_Types].xml', data: `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${ct.join('')}</Types>` });
  files.push({ name: '_rels/.rels', data: rels([rel('rId1', 'officeDocument', 'ppt/presentation.xml'),
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>', rel('rId3', 'extended-properties', 'docProps/app.xml')]) });
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  files.push({ name: 'docProps/core.xml', data: `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xml(deck.title)}</dc:title><dc:creator>${xml(deck.author ?? 'Agent factory')}</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created></cp:coreProperties>` });
  files.push({ name: 'docProps/app.xml', data: `${HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Agent factory</Application><Slides>${slides.length}</Slides></Properties>` });
  const sldIds = slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${10 + i}"/>`).join('');
  files.push({ name: 'ppt/presentation.xml', data: `${HEAD}<p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>${withNotes ? '<p:notesMasterIdLst><p:notesMasterId r:id="rId6"/></p:notesMasterIdLst>' : ''}<p:sldIdLst>${sldIds}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>` });
  files.push({ name: 'ppt/_rels/presentation.xml.rels', data: rels([rel('rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'), rel('rId2', 'theme', 'theme/theme1.xml'),
    rel('rId3', 'presProps', 'presProps.xml'), rel('rId4', 'viewProps', 'viewProps.xml'), rel('rId5', 'tableStyles', 'tableStyles.xml'),
    ...(withNotes ? [rel('rId6', 'notesMaster', 'notesMasters/notesMaster1.xml')] : []),
    ...slides.map((_, i) => rel(`rId${10 + i}`, 'slide', `slides/slide${i + 1}.xml`))]) });
  files.push({ name: 'ppt/presProps.xml', data: `${HEAD}<p:presentationPr ${NS}/>` });
  files.push({ name: 'ppt/viewProps.xml', data: `${HEAD}<p:viewPr ${NS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>` });
  files.push({ name: 'ppt/tableStyles.xml', data: `${HEAD}<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>` });
  files.push({ name: 'ppt/theme/theme1.xml', data: THEME(accent) });
  files.push({ name: 'ppt/slideMasters/slideMaster1.xml', data: `${HEAD}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>${EMPTY_TREE}</p:cSld>${CLRMAP}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>` });
  files.push({ name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: rels([rel('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'), rel('rId2', 'theme', '../theme/theme1.xml')]) });
  files.push({ name: 'ppt/slideLayouts/slideLayout1.xml', data: `${HEAD}<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank">${EMPTY_TREE}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>` });
  files.push({ name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: rels([rel('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml')]) });
  if (withNotes) {
    files.push({ name: 'ppt/theme/theme2.xml', data: THEME(accent) });
    files.push({ name: 'ppt/notesMasters/notesMaster1.xml', data: `${HEAD}<p:notesMaster ${NS}><p:cSld>${EMPTY_TREE}</p:cSld>${CLRMAP}<p:notesStyle/></p:notesMaster>` });
    files.push({ name: 'ppt/notesMasters/_rels/notesMaster1.xml.rels', data: rels([rel('rId1', 'theme', '../theme/theme2.xml')]) });
  }
  slides.forEach((s, i) => {
    files.push({ name: `ppt/slides/slide${i + 1}.xml`, data: slideXml(s) });
    files.push({ name: `ppt/slides/_rels/slide${i + 1}.xml.rels`, data: rels([rel('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'), ...(s.notes ? [rel('rId2', 'notesSlide', `../notesSlides/notesSlide${i + 1}.xml`)] : [])]) });
    if (s.notes) {
      files.push({ name: `ppt/notesSlides/notesSlide${i + 1}.xml`, data: notesXml(s.notes) });
      files.push({ name: `ppt/notesSlides/_rels/notesSlide${i + 1}.xml.rels`, data: rels([rel('rId1', 'notesMaster', '../notesMasters/notesMaster1.xml'), rel('rId2', 'slide', `../slides/slide${i + 1}.xml`)]) });
    }
  });
  return zip(files);
}

// ---- PDF ---------------------------------------------------------------------------
// Standard 14 fonts (no embedding), WinAnsi encoding: Latin letters incl. æ ø å é ü.
const WINANSI: Record<string, number> = { '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e,
  '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f };
const FALLBACK: Record<string, string> = { '→': '->', '←': '<-', '↔': '<->', '≤': '<=', '≥': '>=', '≠': '!=', '✓': 'v', '✗': 'x', '…': '...', ' ': ' ', '\t': '    ' };
function pdfString(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = FALLBACK[ch] && !WINANSI[ch] ? FALLBACK[ch] : ch;
    for (const x of c) {
      const code = x.charCodeAt(0);
      let b: number;
      if (WINANSI[x]) b = WINANSI[x];
      else if (code >= 32 && code <= 126) b = code;
      else if (code >= 0xa0 && code <= 0xff) b = code;
      else b = 63; // '?'
      if (b === 40 || b === 41 || b === 92) out += '\\' + String.fromCharCode(b);
      else if (b < 32 || b > 126) out += '\\' + b.toString(8).padStart(3, '0');
      else out += String.fromCharCode(b);
    }
  }
  return `(${out})`;
}
const FONT_KEY: Record<Font, string> = { regular: 'F1', bold: 'F2', italic: 'F3', mono: 'F4' };
const rgb = (hex: string) => [0, 2, 4].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3)).join(' ');

/** A page being drawn, in top-left coordinates. */
class Page {
  ops: string[] = [];
  readonly h: number;
  constructor(h: number) { this.h = h; }
  rect(x: number, y: number, w: number, hh: number, color: string) { this.ops.push(`${rgb(color)} rg ${x.toFixed(2)} ${(this.h - y - hh).toFixed(2)} ${w.toFixed(2)} ${hh.toFixed(2)} re f`); }
  line(x1: number, y1: number, x2: number, y2: number, color: string, w = 0.75) { this.ops.push(`${rgb(color)} RG ${w} w ${x1.toFixed(2)} ${(this.h - y1).toFixed(2)} m ${x2.toFixed(2)} ${(this.h - y2).toFixed(2)} l S`); }
  /** Text with its top at y. */
  text(x: number, y: number, s: string, size: number, font: Font, color: string) {
    if (!s) return;
    this.ops.push(`BT /${FONT_KEY[font]} ${size.toFixed(2)} Tf ${rgb(color)} rg ${x.toFixed(2)} ${(this.h - y - size * 0.82).toFixed(2)} Td ${pdfString(s)} Tj ET`);
  }
}

function pdfFile(pages: Page[], w: number, h: number, title: string): Buffer {
  const objs: Array<string | Buffer> = [];
  const add = (o: string | Buffer) => { objs.push(o); return objs.length; };
  const catalog = add(''); const pagesObj = add('');
  const fonts = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Courier'].map((n) => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${n} /Encoding /WinAnsiEncoding >>`));
  const res = `<< /Font << /F1 ${fonts[0]} 0 R /F2 ${fonts[1]} 0 R /F3 ${fonts[2]} 0 R /F4 ${fonts[3]} 0 R >> >>`;
  const kids: number[] = [];
  for (const p of pages) {
    const data = zlib.deflateSync(Buffer.from(p.ops.join('\n'), 'latin1'));
    const content = add(Buffer.concat([Buffer.from(`<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]));
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${w} ${h}] /Resources ${res} /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const info = add(`<< /Title ${pdfString(title)} /Producer (Agent factory) >>`);
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = parts[0].length;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pos);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1'), Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(b);
    pos += b.length;
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

function drawParas(pg: Page, x: number, y: number, w: number, h: number, paras: Para[], anchor: 'top' | 'middle' = 'top') {
  let cy = anchor === 'middle' ? y + Math.max(0, (h - parasHeight(paras, w)) / 2) : y;
  paras.forEach((p, i) => {
    if (i) cy += p.spaceBefore ?? 0;
    const indent = p.bullet ? p.size * (p.level ? 2.1 : 1.1) : 0;
    const lines = wrap(p.text, p.size, w - indent, p.font);
    if (p.bullet) pg.text(x + indent - p.size * 1.1, cy, p.level ? '–' : '•', p.size, 'regular', p.level ? MUTED : INK);
    for (const l of lines) { pg.text(x + indent + (p.align === 'c' ? (w - indent - textWidth(l, p.size, p.font)) / 2 : p.align === 'r' ? w - indent - textWidth(l, p.size, p.font) : 0), cy, l, p.size, p.font, p.color); cy += p.size * LINE; }
  });
}

export function renderSlidesPdf(deck: Deck, slides: SlideModel[]): Buffer {
  const pages = slides.map((s) => {
    const pg = new Page(SH);
    pg.rect(0, 0, SW, SH, s.bg);
    for (const el of s.els) {
      if (el.t === 'rect') pg.rect(el.x, el.y, el.w, el.h, el.color);
      else if (el.t === 'text') drawParas(pg, el.x, el.y, el.w, el.h, el.paras, el.anchor);
      else {
        let cy = el.y;
        el.rows.forEach((r, ri) => {
          let cx = el.x;
          pg.rect(el.x, cy, el.w, el.heights[ri], ri === 0 ? el.accent : ri % 2 ? WHITE : LIGHT);
          r.forEach((c, ci) => {
            let ly = cy + 6;
            for (const l of wrap(c, el.size, el.cols[ci] - 12, ri === 0 ? 'bold' : 'regular')) { pg.text(cx + 6, ly, l, el.size, ri === 0 ? 'bold' : 'regular', ri === 0 ? WHITE : INK); ly += el.size * LINE; }
            cx += el.cols[ci];
          });
          pg.line(el.x, cy + el.heights[ri], el.x + el.w, cy + el.heights[ri], 'D9E2EC');
          cy += el.heights[ri];
        });
      }
    }
    return pg;
  });
  return pdfFile(pages, SW, SH, deck.title);
}

/** Build a deck. Returns problems instead of files when a slide does not fit, so the agent can fix it. */
export function buildDeck(deck: Deck, formats: Array<'pptx' | 'pdf'>): { problems: string[]; pptx?: Buffer; pdf?: Buffer; slides: number } {
  const { slides, problems } = layoutDeck(deck);
  if (problems.length) return { problems, slides: slides.length };
  return { problems, slides: slides.length, ...(formats.includes('pptx') ? { pptx: renderPptx(deck, slides) } : {}), ...(formats.includes('pdf') ? { pdf: renderSlidesPdf(deck, slides) } : {}) };
}

// ---- Markdown -> PDF document (A4) ------------------------------------------------------
interface Run { text: string; font: Font; color?: string }
type Block =
  | { k: 'h'; level: number; runs: Run[] }
  | { k: 'p'; runs: Run[] }
  | { k: 'li'; level: number; marker: string; runs: Run[] }
  | { k: 'code'; lines: string[] }
  | { k: 'quote'; runs: Run[] }
  | { k: 'table'; rows: Run[][][] }
  | { k: 'hr' };

/** **bold**, *italic*, `code`, [text](url). */
function inline(s: string, base: Font = 'regular'): Run[] {
  const runs: Run[] = [];
  const rx = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*\s][^*]*\*|_[^_\s][^_]*_|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  for (const m of s.matchAll(rx)) {
    if (m.index! > last) runs.push({ text: s.slice(last, m.index), font: base });
    const t = m[0];
    if (t.startsWith('**') || t.startsWith('__')) runs.push({ text: t.slice(2, -2), font: 'bold' });
    else if (t.startsWith('`')) runs.push({ text: t.slice(1, -1), font: 'mono' });
    else if (t.startsWith('[')) { const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!; runs.push({ text: mm[1], font: base, color: '2B6CB0' }, { text: ` (${mm[2]})`, font: base, color: MUTED }); }
    else runs.push({ text: t.slice(1, -1), font: 'italic' });
    last = m.index! + t.length;
  }
  if (last < s.length) runs.push({ text: s.slice(last), font: base });
  return runs;
}

export function parseMarkdown(md: string): Block[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) { out.push({ k: 'p', runs: inline(para.join(' ')) }); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^```/.test(l)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
      out.push({ k: 'code', lines: code });
      continue;
    }
    if (!l.trim()) { flush(); continue; }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) { flush(); out.push({ k: 'h', level: m[1].length, runs: inline(m[2].replace(/\s+#+\s*$/, ''), 'bold') }); continue; }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(l)) { flush(); out.push({ k: 'hr' }); continue; }
    if ((m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l))) {
      flush();
      const marker = /\d/.test(m[2]) ? m[2].replace(')', '.') : '•';
      out.push({ k: 'li', level: Math.min(3, Math.floor(m[1].replace(/\t/g, '  ').length / 2)), marker, runs: inline(m[3].replace(/^\[([ xX])\]\s+/, (_, x) => (x.trim() ? '[x] ' : '[ ] '))) });
      continue;
    }
    if (/^\s*>/.test(l)) { flush(); out.push({ k: 'quote', runs: inline(l.replace(/^\s*>\s?/, '')) }); continue; }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      flush();
      const rows: Run[][][] = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) {
        if (/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) continue; // the |---| line
        rows.push(lines[i].trim().slice(1, -1).split('|').map((c, ci) => inline(c.trim(), rows.length === 0 ? 'bold' : 'regular').map((r) => ({ ...r, font: rows.length === 0 && r.font === 'regular' ? 'bold' : r.font }))).filter((_, ci, a) => ci < a.length));
      }
      i--;
      out.push({ k: 'table', rows });
      continue;
    }
    para.push(l.trim());
  }
  flush();
  return out;
}

/** Lay out runs of mixed fonts into lines. */
function wrapRuns(runs: Run[], size: number, width: number): Array<Array<Run & { x: number }>> {
  const words: Array<Run & { space: boolean }> = [];
  let space = false; // carries across runs: "see **this**" keeps its space
  for (const r of runs) {
    for (const p of r.text.split(/(\s+)/)) { if (!p) continue; if (/^\s+$/.test(p)) { space = true; continue; } words.push({ ...r, text: p, space }); space = false; }
  }
  const lines: Array<Array<Run & { x: number }>> = [[]];
  let x = 0;
  for (const w of words) {
    const sp = lines[lines.length - 1].length && w.space ? textWidth(' ', size) : 0;
    const ww = textWidth(w.text, w.font === 'mono' ? size * 0.92 : size, w.font);
    if (x + sp + ww > width && lines[lines.length - 1].length) { lines.push([]); x = 0; lines[lines.length - 1].push({ ...w, x }); x = ww; continue; }
    lines[lines.length - 1].push({ ...w, x: x + sp });
    x += sp + ww;
  }
  return lines;
}

export function markdownToPdf(md: string, opts: { title: string; subtitle?: string }): Buffer {
  const PW = 595.28, PH = 841.89, M = 60, CW = PW - 2 * M, TOP = 64, BOTTOM = PH - 64;
  const pages: Page[] = [];
  let pg = new Page(PH);
  let y = TOP;
  const newPage = () => { pages.push(pg); pg = new Page(PH); y = TOP; };
  const room = (h: number) => { if (y + h > BOTTOM && y > TOP) newPage(); };
  const drawRunLines = (runs: Run[], x: number, size: number, width: number, color = INK, lh = 1.4) => {
    for (const line of wrapRuns(runs, size, width)) {
      room(size * lh);
      for (const w of line) pg.text(x + w.x, y, w.text, w.font === 'mono' ? size * 0.92 : size, w.font, w.color ?? color);
      y += size * lh;
    }
  };
  // cover block
  pg.rect(0, 0, PW, 6, '2B6CB0');
  for (const l of wrap(opts.title, 24, CW, 'bold')) { pg.text(M, y, l, 24, 'bold', INK); y += 30; }
  if (opts.subtitle) { for (const l of wrap(opts.subtitle, 12, CW)) { pg.text(M, y, l, 12, 'regular', MUTED); y += 16; } }
  y += 10;
  pg.line(M, y, PW - M, y, 'D9E2EC');
  y += 18;
  let firstH1 = true;
  for (const b of parseMarkdown(md)) {
    if (b.k === 'h') {
      // the document's own first H1 repeats the title: skip it
      if (b.level === 1 && firstH1 && b.runs.map((r) => r.text).join('').trim() === opts.title.trim()) { firstH1 = false; continue; }
      firstH1 = false;
      const size = [0, 20, 16, 13, 12, 11, 11][b.level];
      y += b.level <= 2 ? 12 : 8;
      room(size * 1.3 + 30); // keep a heading with the text after it
      drawRunLines(b.runs, M, size, CW, b.level <= 2 ? INK : MUTED, 1.3);
      if (b.level <= 2) { pg.line(M, y + 1, M + 40, y + 1, '2B6CB0', 1.5); y += 6; }
      y += 4;
    } else if (b.k === 'p') { drawRunLines(b.runs, M, 10.5, CW); y += 6; }
    else if (b.k === 'li') {
      const ind = 16 + b.level * 16;
      room(15);
      pg.text(M + ind - 12, y, b.marker === '•' ? (b.level ? '–' : '•') : b.marker, 10.5, 'regular', MUTED);
      drawRunLines(b.runs, M + ind + (b.marker.length > 2 ? 6 : 0), 10.5, CW - ind);
      y += 2;
    } else if (b.k === 'quote') {
      const y0 = y;
      drawRunLines(b.runs, M + 14, 10.5, CW - 14, MUTED);
      pg.rect(M, y0, 3, y - y0, 'BCCCDC');
      y += 6;
    } else if (b.k === 'code') {
      for (const l of b.lines.length ? b.lines : ['']) {
        const parts = wrap(l || ' ', 9, CW - 16, 'mono');
        for (const p of parts) { room(12); pg.rect(M, y - 2, CW, 12.5, LIGHT); pg.text(M + 8, y, p, 9, 'mono', INK); y += 12.5; }
      }
      y += 8;
    } else if (b.k === 'hr') { y += 6; room(10); pg.line(M, y, PW - M, y, 'D9E2EC'); y += 12; }
    else if (b.k === 'table') {
      const n = Math.max(...b.rows.map((r) => r.length));
      const rows = b.rows.map((r) => Array.from({ length: n }, (_, i) => r[i] ?? []));
      const len = (cell: Run[]) => cell.map((x) => x.text).join('').length;
      const weight = Array.from({ length: n }, (_, i) => Math.max(4, Math.min(45, ...[Math.max(...rows.map((r) => len(r[i])))])));
      const tot = weight.reduce((a, c) => a + c, 0);
      const widths = weight.map((w) => (w / tot) * CW);
      const size = n > 4 ? 8.5 : 9.5;
      const drawRow = (r: Run[][], header: boolean) => {
        const cellLines = r.map((c, ci) => wrapRuns(c, size, widths[ci] - 10));
        const h = Math.max(...cellLines.map((l) => l.length)) * size * 1.35 + 8;
        if (y + h > BOTTOM) { newPage(); if (!header) drawRow(rows[0], true); }
        pg.rect(M, y, CW, h, header ? 'E3ECF6' : WHITE);
        let cx = M;
        cellLines.forEach((ls, ci) => {
          let ly = y + 4;
          for (const line of ls) { for (const w of line) pg.text(cx + 5 + w.x, ly, w.text, size, w.font, w.color ?? INK); ly += size * 1.35; }
          cx += widths[ci];
        });
        pg.line(M, y + h, M + CW, y + h, 'D9E2EC');
        y += h;
      };
      rows.forEach((r, i) => drawRow(r, i === 0));
      y += 10;
    }
  }
  pages.push(pg);
  pages.forEach((p, i) => {
    p.text(M, PH - 40, opts.title.length > 80 ? opts.title.slice(0, 77) + '...' : opts.title, 8, 'regular', MUTED);
    const label = `Page ${i + 1} of ${pages.length}`;
    p.text(PW - M - textWidth(label, 8), PH - 40, label, 8, 'regular', MUTED);
  });
  return pdfFile(pages, PW, PH, opts.title);
}

/** Speaker notes as Markdown, for people who prefer to read them next to the deck. */
export function notesMarkdown(deck: Deck): string {
  const specs = deck.slides[0]?.layout === 'title' ? deck.slides : [{ layout: 'title' as const, title: deck.title }, ...deck.slides];
  return `# Speaker notes: ${deck.title}\n\n${specs.map((s, i) => `## ${i + 1}. ${s.title}\n\n${(s as SlideIn).notes ?? '_(no notes)_'}\n`).join('\n')}`;
}
