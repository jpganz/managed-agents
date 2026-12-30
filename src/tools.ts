// The tools agents can call, and how the harness runs them.
// Every tool has a zod schema (validated before running: with eager input
// streaming the API does not validate inputs for us) and a permission:
//   allow - runs immediately      ask - waits for a person in the web board
//   deny  - refused
// File tools are confined to the ticket's workspace folder.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { z } from 'zod';
import type Anthropic from '@anthropic-ai/sdk';
import { ROOT, type AgentSpec, type Factory, type Permission, type PipelineSpec } from './config.ts';
import { type DB, type Ticket, one, all, run } from './db.ts';
import { buildC4 } from './c4.ts';
import { DeckSpec, buildDeck, markdownToPdf, notesMarkdown } from './docgen.ts';
import type { OutputOption } from './config.ts';

export type RunKind = 'work' | 'review';

export interface ToolContext {
  db: DB;
  factory: Factory;
  ticket: Ticket;
  runId: string;
  agent: AgentSpec;
  kind: RunKind;
  phase: string;
  workspace: string;
  emit: (type: string, data: unknown) => void;
  requestApproval: (tool: string, input: unknown) => Promise<{ approved: boolean; note?: string }>;
}

/** What a finishing tool reports back to the dispatcher. */
export interface Outcome {
  kind: 'submitted' | 'approved' | 'changes_requested' | 'blocked' | 'needs_clarification';
  summary: string;
  details?: unknown;
}

export interface ToolResult {
  content: string;
  is_error?: boolean;
  outcome?: Outcome;
  /** Images to show the model with the result (view_image). */
  images?: Array<{ media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }>;
}

interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  defaultPermission: Permission;
  /** Finishing tools end the run; the loop stops after their result. */
  finishes?: boolean;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<ToolResult> | ToolResult;
}

const def = <S extends z.ZodType>(d: ToolDef<S>) => d as unknown as ToolDef;

// ---- workspace helpers --------------------------------------------------------
const MAX_READ = 60_000;

/** Resolve a model-supplied path inside the workspace; reject anything that escapes it. */
export function safePath(workspace: string, p: string): string {
  const root = fs.realpathSync(workspace);
  const target = path.resolve(root, p || '.');
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error(`Path "${p}" is outside the workspace`);
  // follow symlinks of the part that exists, so a link can't point outside
  let existing = target;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  const rel2 = path.relative(root, real);
  if (rel2.startsWith('..') || path.isAbsolute(rel2)) throw new Error(`Path "${p}" resolves outside the workspace`);
  return target;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'vendor', 'dist', 'build', 'target', '.venv', '__pycache__', '.terraform']);

function walk(dir: string, base: string, out: string[], limit = 500, prefix = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    const rel = prefix + path.relative(base, full);
    if (e.isDirectory()) { out.push(rel + '/'); walk(full, base, out, limit, prefix); } else out.push(rel);
  }
}

/**
 * Where a read-only path points. Agents read:
 *   plain/path         the ticket workspace (read and write)
 *   @<source>/path     a read-only folder from config.sources the role may use (e.g. @repos/payments-api/k8s)
 *   @parent/path       the parent ticket's workspace (for sub-tickets)
 *   @sub/<KEY>/path    a sub-ticket's workspace (for the parent ticket)
 *   @output/path       the ticket's output folder: documents for people (also writable)
 */
export function resolveRead(ctx: ToolContext, p: string): { full: string; base: string; prefix: string } {
  const m = /^@([a-z0-9][a-z0-9_-]*)(?:\/(.*))?$/.exec(p.trim());
  if (!m) return { full: safePath(ctx.workspace, p), base: ctx.workspace, prefix: '' };
  const [, name, restRaw] = m;
  let rest = restRaw ?? '';
  let base: string;
  let prefix = `@${name}/`;
  const ws = (key: string) => path.join(ctx.factory.config.data_dir, 'workspaces', key);
  if (name === 'output') {
    base = outputDir(ctx.factory, ctx.ticket.key);
  } else if (name === 'parent') {
    const parent = ctx.ticket.parent_id ? one<Ticket>(ctx.db, 'SELECT key FROM tickets WHERE id = ?', ctx.ticket.parent_id) : null;
    if (!parent) throw new Error('This ticket has no parent');
    base = ws(parent.key);
  } else if (name === 'sub') {
    const [key, ...more] = rest.split('/');
    const child = one<Ticket>(ctx.db, 'SELECT key FROM tickets WHERE key = ? AND parent_id = ?', key, ctx.ticket.id);
    if (!child) throw new Error(`"${key}" is not a sub-ticket of this ticket (use list_subtasks)`);
    base = ws(child.key);
    rest = more.join('/');
    prefix = `@sub/${child.key}/`;
  } else {
    if (!ctx.agent.sources.includes(name)) throw new Error(`Your role may not read @${name}. Your sources: ${ctx.agent.sources.map((x) => '@' + x).join(', ') || 'none'}`);
    const root = ctx.factory.config.sources[name];
    if (!root) throw new Error(`Source @${name} is not set up in factory.config.json "sources"`);
    base = root;
  }
  if (!fs.existsSync(base)) throw new Error(`${prefix} does not exist on this computer (${base})`);
  return { full: safePath(base, rest || '.'), base: fs.realpathSync(base), prefix };
}

const IMAGE_TYPES: Record<string, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_IMAGE_BYTES = 3_500_000; // keeps the base64 under the API's 5 MB per-image limit

/** Read an image; large ones are shrunk with macOS `sips` when available. */
function loadImage(file: string): { media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string; note: string } {
  const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!type) throw new Error('Only PNG, JPEG, GIF and WebP images can be viewed. For SVG or draw.io files, read them as text with read_file.');
  let buf = fs.readFileSync(file);
  let note = '';
  if (buf.length > MAX_IMAGE_BYTES) {
    const tmp = path.join(os.tmpdir(), `factory-img-${crypto.randomBytes(4).toString('hex')}.jpg`);
    const r = spawnSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', '2400', file, '--out', tmp]);
    if (r.status === 0 && fs.existsSync(tmp)) { buf = fs.readFileSync(tmp); fs.unlinkSync(tmp); note = ' (shrunk to fit)'; }
    if (buf.length > MAX_IMAGE_BYTES) throw new Error(`The image is too large to view (${Math.round(buf.length / 1e6)} MB). Ask a person for a smaller export.`);
    return { media_type: 'image/jpeg', data: buf.toString('base64'), note };
  }
  return { media_type: type, data: buf.toString('base64'), note };
}

function recordArtifact(ctx: ToolContext, rel: string, content: string | Buffer) {
  run(ctx.db, 'INSERT INTO artifacts (ticket_id, path, sha256, bytes, run_id, role, phase) VALUES (?,?,?,?,?,?,?)',
    ctx.ticket.id, rel, crypto.createHash('sha256').update(content).digest('hex'), Buffer.byteLength(content), ctx.runId, ctx.agent.role, ctx.phase);
}

// ---- the output folder: documents for people ------------------------------------------
// Every ticket gets <output_dir>/<KEY>/ (output/AF-12/ by default). Agents write there as
// @output/<file>. Nothing in it is lost: a role may not overwrite another role's file (it
// writes a new one, e.g. slides made from the writer's report), and when a role rewrites
// its own file the previous version moves to @output/_history/. MANIFEST.md lists who
// wrote what, in which phase.
export function outputDir(f: Factory, key: string) {
  const dir = path.join(f.config.output_dir, key);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The outputs the requester ticked on this ticket, with their labels. */
export function ticketOutputs(f: Factory, t: Ticket): OutputOption[] {
  let ids: string[] = [];
  try { ids = t.outputs ? JSON.parse(t.outputs) : []; } catch { /* none */ }
  const offered = ticketPipeline(f, t)?.outputs ?? [];
  return ids.map((id) => offered.find((o) => o.id === id) ?? { id, label: id });
}

interface WriteTarget { full: string; rel: string; output: boolean }

/** Where a write goes: the workspace, or @output/... . Other @ folders are read-only. */
function resolveWrite(ctx: ToolContext, p: string): WriteTarget {
  const t = p.trim();
  const m = /^@output\/(.+)$/.exec(t);
  if (m) {
    if (/^_history(\/|$)/.test(m[1]) || m[1] === 'MANIFEST.md') throw new Error('@output/_history/ and @output/MANIFEST.md are kept by the factory; write another file name');
    const dir = fs.realpathSync(outputDir(ctx.factory, ctx.ticket.key));
    const full = safePath(dir, m[1]);
    return { full, rel: '@output/' + path.relative(dir, full), output: true };
  }
  if (t.startsWith('@')) throw new Error('Folders starting with @ are read-only, except @output/. Write in the workspace, or documents for people in @output/.');
  const full = safePath(ctx.workspace, t);
  return { full, rel: path.relative(ctx.workspace, full), output: false };
}

/** Before changing an output file: refuse another role's file; keep the previous version of your own. */
function keepOutput(ctx: ToolContext, target: WriteTarget): string | null {
  if (!target.output || !fs.existsSync(target.full)) return null;
  const owner = one<{ role: string; phase: string }>(ctx.db, 'SELECT role, phase FROM artifacts WHERE ticket_id = ? AND path = ? ORDER BY id LIMIT 1', ctx.ticket.id, target.rel);
  if (owner && owner.role !== ctx.agent.role) {
    const ext = path.extname(target.rel);
    throw new Error(`${target.rel} was written by ${owner.role} (${owner.phase} phase) and is kept as it is. Write your version as a new file, e.g. ${target.rel.slice(0, target.rel.length - ext.length)}-${ctx.agent.role}${ext}`);
  }
  const dir = fs.realpathSync(outputDir(ctx.factory, ctx.ticket.key));
  const rel = path.relative(dir, target.full);
  const ext = path.extname(rel);
  const hist = path.join(dir, '_history');
  fs.mkdirSync(path.join(hist, path.dirname(rel)), { recursive: true });
  let n = 1;
  while (fs.existsSync(path.join(hist, `${rel.slice(0, rel.length - ext.length)}.v${n}${ext}`))) n++;
  const kept = path.join(hist, `${rel.slice(0, rel.length - ext.length)}.v${n}${ext}`);
  fs.copyFileSync(target.full, kept);
  return `@output/${path.relative(dir, kept)}`;
}

function writeManifest(ctx: ToolContext) {
  const dir = outputDir(ctx.factory, ctx.ticket.key);
  const rows = all<{ path: string; role: string; phase: string; bytes: number; created_at: string; n: number }>(ctx.db,
    `SELECT a.path, a.role, a.phase, a.bytes, a.created_at, (SELECT COUNT(*) FROM artifacts b WHERE b.ticket_id = a.ticket_id AND b.path = a.path) n
     FROM artifacts a WHERE a.ticket_id = ? AND a.path LIKE '@output/%' AND a.id = (SELECT MAX(id) FROM artifacts c WHERE c.ticket_id = a.ticket_id AND c.path = a.path) ORDER BY a.id`, ctx.ticket.id);
  const md = `# Outputs for ${ctx.ticket.key}: ${ctx.ticket.title}

Written by the agent factory. Earlier versions of rewritten files are in _history/.

| File | Written by | Phase | Versions | Size | Last written (UTC) |
|---|---|---|---|---|---|
${rows.map((r) => `| ${r.path.slice('@output/'.length)} | ${r.role} | ${r.phase} | ${r.n} | ${r.bytes < 10240 ? `${r.bytes} B` : `${Math.round(r.bytes / 1024)} KB`} | ${r.created_at} |`).join('\n')}
`;
  fs.writeFileSync(path.join(dir, 'MANIFEST.md'), md);
}

/** Write a file (text or binary) to the workspace or @output, keeping earlier output versions. */
function writeTarget(ctx: ToolContext, p: string, content: string | Buffer): { rel: string; kept: string | null } {
  const target = resolveWrite(ctx, p);
  const kept = keepOutput(ctx, target);
  fs.mkdirSync(path.dirname(target.full), { recursive: true });
  fs.writeFileSync(target.full, content);
  recordArtifact(ctx, target.rel, content);
  if (target.output) writeManifest(ctx);
  return { rel: target.rel, kept };
}

function comment(ctx: ToolContext, kind: string, body: string) {
  run(ctx.db, 'INSERT INTO comments (ticket_id, author, run_id, phase, kind, body) VALUES (?,?,?,?,?,?)', ctx.ticket.id, ctx.agent.role, ctx.runId, ctx.phase, kind, body);
}

/** The pipeline a ticket follows: the version it started with, so edits don't move tickets in flight. */
export function ticketPipeline(f: Factory, t: Ticket): PipelineSpec | undefined {
  if (t.pipeline_snapshot) { try { return JSON.parse(t.pipeline_snapshot) as PipelineSpec; } catch { /* fall through */ } }
  return f.pipelines.get(t.pipeline);
}

export function ticketThread(db: DB, ticketId: number): string {
  const rows = all<{ author: string; phase: string | null; kind: string; body: string; created_at: string }>(db,
    'SELECT author, phase, kind, body, created_at FROM comments WHERE ticket_id = ? ORDER BY id', ticketId);
  if (!rows.length) return '(no comments yet)';
  const text = (c: { kind: string; body: string }) => { if (c.kind !== 'questions') return c.body; try { return JSON.parse(c.body).text; } catch { return c.body; } };
  return rows.map((c) => `[${c.created_at} · ${c.author}${c.phase ? ' · ' + c.phase : ''} · ${c.kind}]\n${text(c)}`).join('\n\n');
}

// ---- tool definitions ---------------------------------------------------------
export const TOOLS: ToolDef[] = [
  def({
    name: 'get_ticket',
    description: 'Read the ticket: title, description, acceptance criteria, current phase, and the full comment thread (submissions, reviews, questions, human decisions). Call this first.',
    schema: z.object({}),
    defaultPermission: 'allow',
    run: (_i, ctx) => {
      const t = one<Ticket>(ctx.db, 'SELECT * FROM tickets WHERE id = ?', ctx.ticket.id)!;
      const p = ticketPipeline(ctx.factory, t)!;
      const phases = p.phases.map((ph, i) => `${i === t.phase_index ? '→' : i < t.phase_index ? '✓' : ' '} ${ph.id}: ${ph.title} (${ph.kind === 'check' ? `checked by ${ph.role}` : ph.role}${ph.review ? `, reviewed by ${ph.review.role}` : ''})`).join('\n');
      const ctxPart = t.refined_request || t.context
        ? `\n\n## Refined request (agreed in discovery)\n${t.refined_request ?? '(not written)'}\n\n## Business context\n${t.context ?? '(not written)'}${t.refined_acceptance ? `\n\n## Refined acceptance criteria\n${t.refined_acceptance}` : ''}`
        : '';
      const outs = ticketOutputs(ctx.factory, t);
      const outPart = outs.length || t.output_notes
        ? `\n\n## Outputs requested\n${outs.map((o) => `- ${o.label} (${o.id})${o.description ? `: ${o.description}` : ''}`).join('\n') || '(none ticked)'}${t.output_notes ? `\n\nNotes for the outputs (audience, tone, length): ${t.output_notes}` : ''}\nOutput folder: @output/ (${path.relative(ROOT, outputDir(ctx.factory, t.key)) || outputDir(ctx.factory, t.key)})`
        : '';
      return { content: `# ${t.key}: ${t.title}\n\n## Original request\n${t.description}\n\n## Acceptance criteria from the requester\n${t.acceptance || '(none given)'}${ctxPart}${outPart}\n\n## Pipeline: ${p.title}\n${phases}\n\nCurrent phase: ${p.phases[t.phase_index]?.id}, round ${t.round}, status ${t.status}\n\n## Comment thread\n${ticketThread(ctx.db, t.id)}` };
    },
  }),
  def({
    name: 'post_comment',
    description: 'Add a comment to the ticket thread. Other roles read the thread in later phases, so use it for decisions, assumptions and questions for a specific role (start with @role).',
    schema: z.object({ body: z.string().min(1).max(8000) }),
    defaultPermission: 'allow',
    run: (i, ctx) => { comment(ctx, 'comment', i.body); return { content: 'Comment posted.' }; },
  }),
  def({
    name: 'list_files',
    description: 'List files in the ticket workspace (shared by every phase of this ticket), or in a read-only folder: @<source>/... (your sources), @parent/... (the parent ticket), @sub/<KEY>/... (a sub-ticket).',
    schema: z.object({ path: z.string().optional().describe('Folder, default the workspace root'), limit: z.number().int().min(10).max(5000).optional() }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const { full, base, prefix } = resolveRead(ctx, i.path ?? '.');
      if (!fs.existsSync(full)) return { content: '(folder does not exist)' };
      const out: string[] = [];
      const limit = i.limit ?? 500;
      walk(full, base, out, limit, prefix);
      return { content: out.length ? out.join('\n') + (out.length >= limit ? `\n… stopped at ${limit} entries; list a subfolder or raise limit` : '') : '(empty)' };
    },
  }),
  def({
    name: 'read_file',
    description: 'Read a text file from the workspace or a read-only folder (@<source>/..., @parent/..., @sub/<KEY>/...). Long files are returned in parts; use offset/limit (in lines) to read more. For images use view_image.',
    schema: z.object({ path: z.string(), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(5000).optional() }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const f = resolveRead(ctx, i.path).full;
      if (IMAGE_TYPES[path.extname(f).toLowerCase()]) return { content: `${i.path} is an image: use view_image to look at it.`, is_error: true };
      if (/\.(pptx|pdf)$/i.test(f)) {
        const stem = path.basename(f).replace(/\.[^.]+$/, '');
        return { content: `${i.path} is a binary file. Its content comes from text you can read: for slides, the deck description ${stem}.deck.json in the workspace (and @output/${stem}-speaker-notes.md); for a document PDF, the Markdown it was built from (e.g. @output/${stem}.md).`, is_error: true };
      }
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return { content: `No file at ${i.path}`, is_error: true };
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      const start = (i.offset ?? 1) - 1;
      const slice = lines.slice(start, start + (i.limit ?? 2000));
      let text = slice.map((l, n) => `${String(start + n + 1).padStart(5)}  ${l}`).join('\n');
      if (text.length > MAX_READ) text = text.slice(0, MAX_READ) + '\n… (truncated; read a smaller range)';
      const more = start + slice.length < lines.length ? `\n… ${lines.length - start - slice.length} more lines (use offset=${start + slice.length + 1})` : '';
      return { content: text + more };
    },
  }),
  def({
    name: 'write_file',
    description: 'Create or overwrite a text file with the full content: in the workspace (working files, code), or in the ticket\'s output folder as @output/<file> (documents for people: reports, summaries, glossaries). Output files of other roles cannot be overwritten; your own earlier versions are kept in @output/_history/.',
    schema: z.object({ path: z.string().min(1), content: z.string() }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const w = writeTarget(ctx, i.path, i.content);
      return { content: `Wrote ${w.rel} (${Buffer.byteLength(i.content)} bytes).${w.kept ? ` The previous version is kept as ${w.kept}.` : ''}` };
    },
  }),
  def({
    name: 'edit_file',
    description: 'Replace one exact piece of text in a workspace file or one of your own @output/ files. old_text must appear exactly once; include enough surrounding lines to make it unique.',
    schema: z.object({ path: z.string().min(1), old_text: z.string().min(1), new_text: z.string() }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const target = resolveWrite(ctx, i.path);
      if (!fs.existsSync(target.full)) return { content: `No file at ${i.path}`, is_error: true };
      const text = fs.readFileSync(target.full, 'utf8');
      const n = text.split(i.old_text).length - 1;
      if (n !== 1) return { content: `old_text appears ${n} times in ${i.path}; it must appear exactly once`, is_error: true };
      const w = writeTarget(ctx, i.path, text.replace(i.old_text, () => i.new_text));
      return { content: `Edited ${w.rel}.${w.kept ? ` The previous version is kept as ${w.kept}.` : ''}` };
    },
  }),
  def({
    name: 'search_files',
    description: 'Search text files for a regular expression, in the workspace or a read-only folder (@<source>/..., @parent/..., @sub/<KEY>/...). file_pattern narrows which files (regex on the path, e.g. "\\.(ya?ml|tf|json)$"). Returns path:line: text.',
    schema: z.object({ pattern: z.string().min(1), path: z.string().optional(), file_pattern: z.string().optional(), max_results: z.number().int().min(1).max(1000).optional() }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      let rx: RegExp;
      let frx: RegExp | null = null;
      try { rx = new RegExp(i.pattern); if (i.file_pattern) frx = new RegExp(i.file_pattern); } catch { return { content: 'Invalid regular expression', is_error: true }; }
      const { full: start, base, prefix } = resolveRead(ctx, i.path ?? '.');
      const files: string[] = [];
      walk(start, base, files, 20000);
      const max = i.max_results ?? 200;
      const hits: string[] = [];
      for (const rel of files.filter((x) => !x.endsWith('/') && (!frx || frx.test(x)))) {
        if (hits.length >= max) break;
        const full = path.join(base, rel);
        const st = fs.statSync(full);
        if (st.size > 2_000_000 || IMAGE_TYPES[path.extname(rel).toLowerCase()]) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('\u0000')) continue; // binary
        text.split('\n').forEach((l, n) => { if (hits.length < max && rx.test(l)) hits.push(`${prefix}${rel}:${n + 1}: ${l.slice(0, 300)}`); });
      }
      return { content: hits.length ? hits.join('\n') + (hits.length >= max ? `\n… stopped at ${max} matches` : '') : 'No matches.' };
    },
  }),
  def({
    name: 'run_command',
    description: 'Run a shell command in the workspace folder (for example running tests). Times out after 120 seconds. Output is truncated to the last 20,000 characters. A person may need to approve it.',
    schema: z.object({ command: z.string().min(1).max(2000) }),
    defaultPermission: 'ask',
    run: (i, ctx) => new Promise<ToolResult>((resolve) => {
      const child = spawn('/bin/sh', ['-c', i.command], { cwd: ctx.workspace, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: ctx.workspace, LANG: 'C.UTF-8' } });
      let out = '';
      const add = (d: Buffer) => { out = (out + d.toString()).slice(-20_000); };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ content: `exit ${code ?? signal}\n${out || '(no output)'}`, is_error: code !== 0 });
      });
    }),
  }),
  def({
    name: 'view_image',
    description: 'Look at an image (PNG, JPEG, GIF, WebP): an architecture diagram, a screenshot, a whiteboard photo. From the workspace or a read-only folder (@<source>/..., @parent/..., @sub/<KEY>/...). Large images are shrunk to fit.',
    schema: z.object({ path: z.string().min(1) }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const f = resolveRead(ctx, i.path).full;
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return { content: `No image at ${i.path}`, is_error: true };
      const img = loadImage(f);
      return { content: `Image ${i.path}${img.note}:`, images: [{ media_type: img.media_type, data: img.data }] };
    },
  }),
  def({
    name: 'create_subtasks',
    description: 'Split this ticket into sub-tickets that other agents work on in parallel, each through its own pipeline (for example one per system). The parent ticket waits until every sub-ticket is done, then continues. Each sub-ticket gets this ticket\'s business context. Give each item everything it needs: its own agent starts with a fresh context.',
    schema: z.object({
      pipeline: z.string().describe('Pipeline id for the sub-tickets, e.g. system-dossier'),
      items: z.array(z.object({
        title: z.string().min(3).max(120),
        description: z.string().min(10).max(6000).describe('What this sub-ticket must find or do, with names, page titles, repo paths and anything known'),
        acceptance: z.string().max(3000).optional(),
      })).min(1).max(100),
    }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const pl = ctx.factory.pipelines.get(i.pipeline);
      if (!pl) return { content: `Unknown pipeline "${i.pipeline}". Pipelines: ${[...ctx.factory.pipelines.keys()].join(', ')}`, is_error: true };
      const parent = one<Ticket>(ctx.db, 'SELECT * FROM tickets WHERE id = ?', ctx.ticket.id)!;
      const keys: string[] = [];
      for (const it of i.items) {
        const id = Number(run(ctx.db, `INSERT INTO tickets (title, description, acceptance, pipeline, priority, pipeline_snapshot, status, parent_id, refined_request, context, refined_acceptance)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, it.title, it.description, it.acceptance ?? null, pl.id, parent.priority, JSON.stringify(pl),
          pl.phases[0].kind === 'check' ? 'in_review' : 'queued', parent.id, parent.refined_request, parent.context, parent.refined_acceptance).lastInsertRowid);
        run(ctx.db, 'UPDATE tickets SET key = ? WHERE id = ?', `AF-${id}`, id);
        run(ctx.db, "INSERT INTO comments (ticket_id, author, kind, body) VALUES (?, 'factory', 'system', ?)", id, `Created by ${ctx.agent.role} as part of ${parent.key}.`);
        keys.push(`AF-${id}`);
      }
      comment(ctx, 'comment', `Split into ${keys.length} sub-tickets (${pl.title}): ${keys.join(', ')}`);
      return { content: `Created ${keys.length} sub-tickets: ${keys.join(', ')}. They run in parallel; this ticket continues when all are done. Their files will be readable as @sub/<KEY>/...` };
    },
  }),
  def({
    name: 'list_subtasks',
    description: 'List this ticket\'s sub-tickets: status, phase, the last submission summary, open issues and their files (read them as @sub/<KEY>/<file>).',
    schema: z.object({}),
    defaultPermission: 'allow',
    run: (_i, ctx) => {
      const kids = all<Ticket>(ctx.db, 'SELECT * FROM tickets WHERE parent_id = ? ORDER BY id', ctx.ticket.id);
      if (!kids.length) return { content: 'This ticket has no sub-tickets.' };
      return {
        content: kids.map((k) => {
          const sub = one<{ body: string }>(ctx.db, "SELECT body FROM comments WHERE ticket_id = ? AND kind = 'submission' ORDER BY id DESC LIMIT 1", k.id);
          const files: string[] = [];
          const dir = path.join(ctx.factory.config.data_dir, 'workspaces', k.key);
          if (fs.existsSync(dir)) walk(dir, dir, files, 100);
          return `## ${k.key}: ${k.title}\nStatus: ${k.status}${k.human_reason ? ` (${k.human_reason})` : ''}\nLast submission: ${sub?.body.split('\n')[0].slice(0, 400) ?? '—'}\nFiles: ${files.filter((f) => !f.endsWith('/')).join(', ') || '—'}`;
        }).join('\n\n'),
      };
    },
  }),
  def({
    name: 'c4_build',
    description: 'Check the C4 model in the workspace (model.json by default) and generate the diagrams from it: c4/context.mmd (landscape), c4/containers/<system>.mmd, c4/workspace.dsl (Structurizr) and c4/index.md. It refuses a model with duplicate ids, relationships to unknown ids, or elements without evidence, and lists every problem so you can fix model.json and run it again.',
    schema: z.object({
      model_path: z.string().optional(),
      fragment: z.boolean().optional().describe('true to only check one system\'s part (system.json): links to systems described elsewhere are allowed and nothing is drawn'),
    }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const r = buildC4(ctx.workspace, i.model_path ?? (i.fragment ? 'system.json' : 'model.json'), { fragment: i.fragment });
      for (const f of r.files) recordArtifact(ctx, f, fs.readFileSync(path.join(ctx.workspace, f), 'utf8'));
      const stats = Object.entries(r.stats).map(([k, v]) => `${k}: ${v}`).join(', ');
      if (r.ok && i.fragment) return { content: `${i.model_path ?? 'system.json'} is valid. ${stats}${r.warnings.length ? `\n\nWarnings:\n${r.warnings.map((w) => `- ${w}`).join('\n')}` : ''}` };
      if (!r.ok) return { content: `The model was not built. Fix these in ${i.model_path ?? 'model.json'} and run c4_build again:\n${r.errors.map((e) => `- ${e}`).join('\n')}${r.warnings.length ? `\n\nWarnings:\n${r.warnings.map((w) => `- ${w}`).join('\n')}` : ''}`, is_error: true };
      return { content: `Built: ${r.files.join(', ')}\n${stats}${r.warnings.length ? `\n\nWarnings (resolve or explain them in your submission):\n${r.warnings.map((w) => `- ${w}`).join('\n')}` : ''}` };
    },
  }),
  def({
    name: 'build_presentation',
    description: 'Make a slide deck from a description of its slides: PowerPoint (.pptx) and/or PDF, written to @output/<file_name>.pptx / .pdf, with speaker notes in @output/<file_name>-speaker-notes.md. The factory lays the slides out (16:9, consistent style) and refuses slides with too much text, listing which to shorten or split. The deck description is also saved as <file_name>.deck.json in the workspace, so you can change it and build again. Layouts: title, section, bullets, two_column, table, quote.',
    schema: z.object({
      deck: DeckSpec,
      formats: z.array(z.enum(['pptx', 'pdf'])).min(1).describe('pptx for PowerPoint/Keynote/Google Slides, pdf for reading and sharing'),
      file_name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}$/).optional().describe('Without extension; default "slides"'),
    }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const name = i.file_name ?? 'slides';
      const r = buildDeck(i.deck, i.formats);
      if (r.problems.length) return { content: `Nothing was written. Fix these slides and call build_presentation again:\n${r.problems.map((x) => `- ${x}`).join('\n')}`, is_error: true };
      const done: string[] = [];
      const kept: string[] = [];
      const put = (file: string, data: string | Buffer) => { const w = writeTarget(ctx, file, data); done.push(w.rel); if (w.kept) kept.push(w.kept); };
      if (r.pptx) put(`@output/${name}.pptx`, r.pptx);
      if (r.pdf) put(`@output/${name}.pdf`, r.pdf);
      if (i.deck.slides.some((x) => x.notes)) put(`@output/${name}-speaker-notes.md`, notesMarkdown(i.deck));
      const json = JSON.stringify(i.deck, null, 2);
      writeTarget(ctx, `${name}.deck.json`, json);
      return { content: `Built ${r.slides} slides: ${done.join(', ')}. Deck description saved as ${name}.deck.json.${kept.length ? ` Previous versions kept: ${kept.join(', ')}.` : ''}` };
    },
  }),
  def({
    name: 'build_pdf',
    description: 'Turn a Markdown document into a print-ready A4 PDF in @output/ (headings, paragraphs, lists, tables, quotes, code, **bold**, *italic*, links). The source can be any readable file, e.g. @output/report.md or context.md. Write the Markdown first, then build.',
    schema: z.object({
      source: z.string().min(1).describe('Markdown file to convert, e.g. @output/report.md'),
      file_name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}$/).optional().describe('Without extension; default: the source file name'),
      title: z.string().max(160).optional().describe('Default: the document\'s first heading'),
      subtitle: z.string().max(300).optional(),
    }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      const src = resolveRead(ctx, i.source).full;
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return { content: `No file at ${i.source}`, is_error: true };
      const md = fs.readFileSync(src, 'utf8');
      const title = i.title ?? /^#\s+(.+)$/m.exec(md)?.[1]?.trim() ?? ctx.ticket.title;
      const name = i.file_name ?? path.basename(src).replace(/\.[^.]+$/, '');
      const w = writeTarget(ctx, `@output/${name}.pdf`, markdownToPdf(md, { title, subtitle: i.subtitle ?? `${ctx.ticket.key} · ${ctx.ticket.title}` }));
      return { content: `Built ${w.rel} from ${i.source}.${w.kept ? ` The previous version is kept as ${w.kept}.` : ''}` };
    },
  }),
  def({
    name: 'update_context',
    description: 'Save the business context for this ticket, so every later phase (and the business verification) works from it. Write the refined request in the requester\'s terms, the context (goal, users, constraints, definitions, decisions, sources), and refined acceptance criteria. Calling it again replaces what you saved. Also saved as context.md in the workspace.',
    schema: z.object({
      refined_request: z.string().min(20).max(6000).describe('What is really being asked and why, as the requester would say it'),
      context_markdown: z.string().min(50).max(40000).describe('Business context with citations: goal, who it is for, constraints, definitions, related work, decisions, confidence and gaps'),
      acceptance_criteria: z.string().max(8000).optional().describe('Numbered, testable criteria, including business outcomes'),
    }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      run(ctx.db, "UPDATE tickets SET refined_request = ?, context = ?, refined_acceptance = COALESCE(?, refined_acceptance), updated_at = datetime('now') WHERE id = ?",
        i.refined_request, i.context_markdown, i.acceptance_criteria ?? null, ctx.ticket.id);
      const md = `# Context for ${ctx.ticket.key}: ${ctx.ticket.title}\n\n## Refined request\n${i.refined_request}\n\n${i.context_markdown}${i.acceptance_criteria ? `\n\n## Acceptance criteria\n${i.acceptance_criteria}` : ''}\n`;
      fs.writeFileSync(path.join(ctx.workspace, 'context.md'), md);
      recordArtifact(ctx, 'context.md', md);
      return { content: 'Context saved on the ticket and in context.md.' };
    },
  }),
  def({
    name: 'load_skill',
    description: 'Load the full instructions of one of your skills (listed in your system prompt). Load a skill when the task calls for it.',
    schema: z.object({ name: z.string() }),
    defaultPermission: 'allow',
    run: (i, ctx) => {
      if (!ctx.agent.skills.includes(i.name)) return { content: `You don't have a skill named "${i.name}". Your skills: ${ctx.agent.skills.join(', ') || 'none'}`, is_error: true };
      const s = ctx.factory.skills.get(i.name);
      if (!s) return { content: `Skill "${i.name}" is not installed`, is_error: true };
      const extra = fs.readdirSync(s.dir).filter((f) => f !== 'SKILL.md');
      return { content: `# Skill: ${s.name}\n\n${s.body}${extra.length ? `\n\n(Extra files in this skill: ${extra.join(', ')}. They are reference material; ask a person if you need them copied into the workspace.)` : ''}` };
    },
  }),

  // ---- finishing tools: each run must end with exactly one of these -----------
  def({
    name: 'submit_work',
    description: 'Finish this phase: hand your work to the next step (a reviewer, or the next phase). Summarize what you did, where it is, and anything the reviewer should check.',
    schema: z.object({ summary: z.string().min(10).max(8000), files: z.array(z.string()).optional().describe('Workspace files you produced or changed') }),
    defaultPermission: 'allow',
    finishes: true,
    run: (i, ctx) => {
      const body = i.summary + (i.files?.length ? `\n\nFiles: ${i.files.join(', ')}` : '');
      comment(ctx, 'submission', body);
      return { content: 'Submitted. Your run is finished.', outcome: { kind: 'submitted', summary: i.summary, details: { files: i.files ?? [] } } };
    },
  }),
  def({
    name: 'approve',
    description: 'Finish your review: the work meets the phase goal and the acceptance criteria. Say briefly what you checked.',
    schema: z.object({ summary: z.string().min(10).max(8000) }),
    defaultPermission: 'allow',
    finishes: true,
    run: (i, ctx) => { comment(ctx, 'approval', i.summary); return { content: 'Approved. Your run is finished.', outcome: { kind: 'approved', summary: i.summary } }; },
  }),
  def({
    name: 'request_changes',
    description: 'Finish your review: send the work back. List each issue so the worker can fix it without guessing. Only block on real problems against the goal or acceptance criteria; put optional suggestions in the summary.',
    schema: z.object({
      summary: z.string().min(10).max(8000),
      issues: z.array(z.object({
        severity: z.enum(['blocker', 'major', 'minor']),
        description: z.string().min(5),
        file: z.string().optional(),
      })).min(1),
    }),
    defaultPermission: 'allow',
    finishes: true,
    run: (i, ctx) => {
      const body = `${i.summary}\n\n${i.issues.map((x, n) => `${n + 1}. [${x.severity}] ${x.description}${x.file ? ` (${x.file})` : ''}`).join('\n')}`;
      comment(ctx, 'changes', body);
      return { content: 'Changes requested. Your run is finished.', outcome: { kind: 'changes_requested', summary: i.summary, details: { issues: i.issues } } };
    },
  }),
  def({
    name: 'ask_requester',
    description: 'Finish this run by asking the person who made the request a few questions you need answered to understand what they really want. The ticket waits for their answers, then a new run of your role continues with them. Ask only what changes the work; group them; say why each matters and offer likely options.',
    schema: z.object({
      understanding: z.string().min(20).max(4000).describe('Your current understanding of the request, in a few sentences, so they can correct it'),
      questions: z.array(z.object({
        question: z.string().min(5).max(600),
        why: z.string().min(5).max(600).describe('What depends on the answer'),
        options: z.array(z.string().max(200)).max(6).optional().describe('Likely answers to pick from'),
      })).min(1).max(8),
    }),
    defaultPermission: 'allow',
    finishes: true,
    run: (i, ctx) => {
      const body = `My understanding: ${i.understanding}\n\n${i.questions.map((q, n) => `Q${n + 1}. ${q.question}\n   Why: ${q.why}${q.options?.length ? `\n   Options: ${q.options.join(' / ')}` : ''}`).join('\n\n')}`;
      run(ctx.db, 'INSERT INTO comments (ticket_id, author, run_id, phase, kind, body) VALUES (?,?,?,?,?,?)', ctx.ticket.id, ctx.agent.role, ctx.runId, ctx.phase, 'questions', JSON.stringify({ understanding: i.understanding, questions: i.questions, text: body }));
      return { content: 'Questions sent to the requester. Your run is finished.', outcome: { kind: 'needs_clarification', summary: `${i.questions.length} question(s) for the requester`, details: i } };
    },
  }),
  def({
    name: 'raise_blocker',
    description: 'Stop and ask a person: use when you cannot continue without a decision or information only a human has (missing requirements, conflicting instructions, access). Ask one clear question.',
    schema: z.object({ reason: z.string().min(5).max(4000), question: z.string().min(5).max(2000) }),
    defaultPermission: 'allow',
    finishes: true,
    run: (i, ctx) => {
      comment(ctx, 'blocker', `${i.reason}\n\nQuestion: ${i.question}`);
      return { content: 'Blocker raised. A person will answer on the ticket. Your run is finished.', outcome: { kind: 'blocked', summary: i.question, details: { reason: i.reason } } };
    },
  }),
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

const BOARD_TOOLS = ['get_ticket', 'post_comment'];
const FINISH: Record<RunKind, string[]> = { work: ['submit_work', 'raise_blocker'], review: ['approve', 'request_changes', 'raise_blocker'] };
/** Finishing tools a role gets only when its agent.md lists them. */
const OPTIONAL_FINISH: Record<RunKind, string[]> = { work: ['ask_requester'], review: [] };

/** The tools one run gets: its role's tools, the board tools, and the finishing tools for its kind. */
export function toolsFor(agent: AgentSpec, kind: RunKind): ToolDef[] {
  const names = new Set([...BOARD_TOOLS, ...agent.tools, ...(agent.skills.length ? ['load_skill'] : []), ...FINISH[kind]]);
  for (const n of names) if (!BY_NAME.has(n)) throw new Error(`Agent ${agent.role}: unknown tool "${n}"`);
  // Reviewers never get the other kind's finishing tools, whatever agent.md says.
  for (const n of FINISH[kind === 'work' ? 'review' : 'work']) if (!FINISH[kind].includes(n)) names.delete(n);
  for (const n of OPTIONAL_FINISH[kind === 'work' ? 'review' : 'work']) names.delete(n);
  return [...names].map((n) => BY_NAME.get(n)!);
}

/** Tool definitions in the shape the Messages API expects. Kept in a fixed order so the prompt cache holds. */
export function apiTools(defs: ToolDef[], eager: boolean): Anthropic.Beta.BetaTool[] {
  return defs.map((t) => {
    const schema = z.toJSONSchema(t.schema, { target: 'draft-2020-12' }) as Record<string, unknown>;
    delete schema.$schema;
    return {
      name: t.name,
      description: t.description,
      input_schema: { type: 'object', ...schema } as Anthropic.Beta.BetaTool.InputSchema,
      ...(eager ? { eager_input_streaming: true } : {}),
    };
  });
}

function permissionFor(ctx: ToolContext, tool: ToolDef, input: unknown): Permission {
  const p = ctx.agent.permissions[tool.name] ?? tool.defaultPermission;
  if (tool.name === 'run_command' && p === 'ask') {
    const cmd = String((input as { command?: string }).command ?? '').trim();
    if (ctx.factory.config.allowed_commands.some((prefix) => cmd === prefix || cmd.startsWith(prefix + ' '))) return 'allow';
  }
  return p;
}

/** Validate, check permission, run. Never throws: errors become error results the model can react to. */
export async function executeTool(name: string, input: unknown, defs: ToolDef[], ctx: ToolContext): Promise<ToolResult> {
  const tool = defs.find((t) => t.name === name);
  if (!tool) return { content: `Tool "${name}" is not available to you.`, is_error: true };
  const parsed = tool.schema.safeParse(input);
  if (!parsed.success) {
    return { content: JSON.stringify({ INVALID_JSON: JSON.stringify(input), problems: parsed.error.issues.map((x) => `${x.path.join('.') || '(input)'}: ${x.message}`) }), is_error: true };
  }
  const perm = permissionFor(ctx, tool, parsed.data);
  if (perm === 'deny') return { content: `Tool "${name}" is not permitted for your role.`, is_error: true };
  if (perm === 'ask') {
    const d = await ctx.requestApproval(name, parsed.data);
    if (!d.approved) return { content: `A person declined this ${name} call${d.note ? `: ${d.note}` : ''}. Continue without it or raise a blocker.`, is_error: true };
  }
  try {
    const r = await tool.run(parsed.data, ctx);
    // The outcome is stored with the run, so the dispatcher sees it whichever engine ran the agent.
    if (r.outcome) run(ctx.db, 'UPDATE runs SET outcome_json = ? WHERE id = ? AND outcome_json IS NULL', JSON.stringify(r.outcome), ctx.runId);
    return r;
  } catch (e) {
    return { content: `Tool error: ${(e as Error).message}`, is_error: true };
  }
}

/**
 * A tool with permission "ask": record a pending approval and wait until a
 * person decides on the board (or the run is stopped).
 */
export async function waitForApproval(
  db: DB, opts: { runId: string; ticketId: number; role: string; tool: string; input: unknown },
  emit: (type: string, data: unknown) => void, onChange: () => void, isStopped: () => boolean,
): Promise<{ approved: boolean; note?: string }> {
  const id = Number(run(db, 'INSERT INTO approvals (run_id, ticket_id, role, tool, input) VALUES (?,?,?,?,?)', opts.runId, opts.ticketId, opts.role, opts.tool, JSON.stringify(opts.input)).lastInsertRowid);
  run(db, "UPDATE runs SET status = 'waiting_approval' WHERE id = ?", opts.runId);
  emit('approval', { id, tool: opts.tool, input: opts.input, status: 'pending' });
  onChange();
  while (!isStopped()) {
    const a = one<{ status: string; note: string | null }>(db, 'SELECT status, note FROM approvals WHERE id = ?', id)!;
    if (a.status !== 'pending') {
      run(db, "UPDATE runs SET status = 'running' WHERE id = ? AND status = 'waiting_approval'", opts.runId);
      emit('approval', { id, tool: opts.tool, status: a.status, note: a.note });
      return { approved: a.status === 'approved', note: a.note ?? undefined };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { approved: false, note: 'run stopped' };
}

/** Plain descriptions of the tools for engines that receive them over MCP. */
export function mcpTools(defs: ToolDef[]) {
  return defs.map((t) => {
    const schema = z.toJSONSchema(t.schema, { target: 'draft-2020-12' }) as Record<string, unknown>;
    delete schema.$schema;
    return { name: t.name, description: t.description, inputSchema: { type: 'object', ...schema } };
  });
}

export const isFinishing = (name: string) => !!BY_NAME.get(name)?.finishes;
