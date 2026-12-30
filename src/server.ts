// Starts the factory: loads the config files, opens the database, runs the
// dispatcher, and serves the web board + JSON API on localhost only.
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFactory, ROOT, validatePipeline, savePipeline, deletePipelineFile } from './config.ts';
import { openDb, one, all, run, type Ticket } from './db.ts';
import { makeProvider } from './provider.ts';
import { Dispatcher } from './dispatcher.ts';
import { bus } from './runner.ts';
import { safePath, ticketPipeline, ticketOutputs, outputDir } from './tools.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, '..', 'web');

export function createFactoryServer() {
  const factory = loadFactory();
  const db = openDb(factory.config.data_dir);
  const provider = makeProvider(factory.config);
  const dispatcher = new Dispatcher(db, factory, provider);

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  };
  const body = (req: http.IncomingMessage) => new Promise<Record<string, unknown>>((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 2_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('Body must be JSON')); } });
  });
  const ticketView = (t: Ticket) => {
    const p = ticketPipeline(factory, t);
    const phase = p?.phases[t.phase_index];
    const reviewing = t.status === 'in_review' || t.status === 'reviewing';
    const role = reviewing && phase?.kind !== 'check' ? phase?.review?.role : phase?.role;
    const { pipeline_snapshot, ...rest } = t;
    const kids = one<{ n: number; done: number; human: number }>(db, "SELECT COUNT(*) n, SUM(status IN ('done','cancelled')) done, SUM(status = 'awaiting_human') human FROM tickets WHERE parent_id = ?", t.id)!;
    const parent = t.parent_id ? one<{ key: string }>(db, 'SELECT key FROM tickets WHERE id = ?', t.parent_id) : null;
    return { ...rest, outputs: ticketOutputs(factory, t), skipped_phases: p?.phases.filter((x) => !dispatcher.phaseRuns(t, x)).map((x) => x.id) ?? [],
      parent_key: parent?.key ?? null, children: kids.n ? { total: kids.n, done: kids.done ?? 0, need_you: kids.human ?? 0 } : null, phase: phase?.id ?? null, phase_title: phase?.title ?? null, phase_kind: phase?.kind ?? 'work', role,
      phases_total: p?.phases.length ?? 0, max_rounds: phase?.review?.max_rounds ?? phase?.max_rounds ?? null,
      pipeline_changed: !!(pipeline_snapshot && factory.pipelines.get(t.pipeline) && JSON.stringify(factory.pipelines.get(t.pipeline)) !== pipeline_snapshot) };
  };
  const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
  /** A ticket file: workspace path, or @output/<path> for the output folder. */
  const ticketFile = (t: Ticket, p: string) => p.startsWith('@output/') ? safePath(outputDir(factory, t.key), p.slice('@output/'.length)) : safePath(dispatcher.workspaceFor(t), p);
  const outputFiles = (t: Ticket) => {
    const dir = outputDir(factory, t.key);
    const owners = new Map(all<{ path: string; role: string; phase: string; n: number; last: string }>(db,
      "SELECT path, (SELECT role FROM artifacts b WHERE b.ticket_id = a.ticket_id AND b.path = a.path ORDER BY id LIMIT 1) role, (SELECT phase FROM artifacts b WHERE b.ticket_id = a.ticket_id AND b.path = a.path ORDER BY id LIMIT 1) phase, COUNT(*) n, MAX(created_at) last FROM artifacts a WHERE ticket_id = ? AND path LIKE '@output/%' GROUP BY path", t.id).map((r) => [r.path, r]));
    const files: Array<{ path: string; bytes: number; role: string | null; phase: string | null; versions: number; history: boolean }> = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { walk(f); continue; }
      const rel = '@output/' + path.relative(dir, f);
      const o = owners.get(rel);
      files.push({ path: rel, bytes: fs.statSync(f).size, role: o?.role ?? null, phase: o?.phase ?? null, versions: o?.n ?? 0, history: rel.startsWith('@output/_history/') });
    } };
    walk(dir);
    return { dir: path.relative(ROOT, dir) || dir, files };
  };

  const routes: Array<[string, RegExp, (m: RegExpExecArray, req: http.IncomingMessage, url: URL) => Promise<unknown> | unknown]> = [
    ['GET', /^\/api\/factory$/, () => ({
      provider: provider.name,
      config: { ...factory.config, data_dir: path.relative(ROOT, factory.config.data_dir) },
      pipelines: [...factory.pipelines.values()],
      agents: [...factory.agents.values()].map(({ system, ...a }) => ({ ...a, system_preview: system.slice(0, 600) })),
      skills: [...factory.skills.values()].map(({ body: b, dir, ...s }) => ({ ...s, size: b.length })),
      mcp_servers: [...factory.mcpServers.keys()],
      dispatcher: dispatcher.status(),
    })],
    ['GET', /^\/api\/board$/, () => ({
      tickets: all<Ticket>(db, "SELECT * FROM tickets WHERE status != 'cancelled' OR updated_at > datetime('now','-1 day') ORDER BY priority, id").map(ticketView),
      approvals: all(db, "SELECT a.*, t.key FROM approvals a JOIN tickets t ON t.id = a.ticket_id WHERE a.status = 'pending' ORDER BY a.id"),
      dispatcher: dispatcher.status(),
      totals: one(db, 'SELECT COUNT(*) runs, COALESCE(SUM(cost_usd),0) cost_usd, COALESCE(SUM(input_tokens),0) input_tokens, COALESCE(SUM(output_tokens),0) output_tokens, COALESCE(SUM(cache_read_tokens),0) cache_read_tokens FROM runs'),
    })],
    ['POST', /^\/api\/tickets$/, async (_m, req) => {
      const b = await body(req);
      if (!b.title || !b.description) throw Object.assign(new Error('title and description are required'), { status: 400 });
      return dispatcher.createTicket({ title: String(b.title), description: String(b.description), acceptance: b.acceptance ? String(b.acceptance) : undefined,
        pipeline: String(b.pipeline || [...factory.pipelines.keys()][0]), priority: Number(b.priority ?? 2),
        outputs: Array.isArray(b.outputs) ? b.outputs.map(String) : undefined, output_notes: b.output_notes ? String(b.output_notes).slice(0, 2000) : undefined });
    }],
    ['GET', /^\/api\/tickets\/(\d+)$/, (m) => {
      const t = one<Ticket>(db, 'SELECT * FROM tickets WHERE id = ?', Number(m[1]));
      if (!t) throw Object.assign(new Error('Ticket not found'), { status: 404 });
      const ws = dispatcher.workspaceFor(t);
      const files: string[] = [];
      const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else files.push(path.relative(ws, f)); } };
      walk(ws);
      const q = t.human_kind === 'clarification'
        ? one<{ body: string }>(db, "SELECT body FROM comments WHERE ticket_id = ? AND kind = 'questions' ORDER BY id DESC LIMIT 1", t.id) : null;
      let questions = null;
      try { questions = q ? JSON.parse(q.body) : null; } catch { /* plain text */ }
      return {
        ticket: ticketView(t),
        pipeline: ticketPipeline(factory, t),
        questions,
        comments: all(db, 'SELECT * FROM comments WHERE ticket_id = ? ORDER BY id', t.id),
        subtickets: all<Ticket>(db, 'SELECT * FROM tickets WHERE parent_id = ? ORDER BY id', t.id).map(ticketView),
        runs: all(db, 'SELECT * FROM runs WHERE ticket_id = ? ORDER BY started_at, rowid', t.id),
        files,
        output: outputFiles(t),
      };
    }],
    ['POST', /^\/api\/tickets\/(\d+)\/comments$/, async (m, req) => {
      const b = await body(req);
      if (!b.body) throw Object.assign(new Error('body is required'), { status: 400 });
      run(db, "INSERT INTO comments (ticket_id, author, kind, body) VALUES (?, 'human', 'comment', ?)", Number(m[1]), String(b.body));
      bus.emit('change', { ticket_id: Number(m[1]) });
      return { ok: true };
    }],
    ['POST', /^\/api\/tickets\/(\d+)\/decision$/, async (m, req) => {
      const b = await body(req);
      const action = String(b.action);
      if (!['approve', 'resume', 'send_back', 'cancel'].includes(action)) throw Object.assign(new Error('Unknown action'), { status: 400 });
      dispatcher.humanDecision(Number(m[1]), action as 'approve', b.note ? String(b.note) : undefined);
      return { ok: true };
    }],
    ['GET', /^\/api\/tickets\/(\d+)\/file$/, (m, _req, url) => {
      const t = one<Ticket>(db, 'SELECT * FROM tickets WHERE id = ?', Number(m[1]));
      if (!t) throw Object.assign(new Error('Ticket not found'), { status: 404 });
      const f = ticketFile(t, url.searchParams.get('path') ?? '');
      if (!fs.existsSync(f)) throw Object.assign(new Error('No such file'), { status: 404 });
      if (/\.(pdf|pptx)$/i.test(f)) throw httpError(415, 'Binary file: open it with /raw');
      return { path: url.searchParams.get('path'), content: fs.readFileSync(f, 'utf8').slice(0, 500_000) };
    }],
    ['POST', /^\/api\/tickets\/(\d+)\/answers$/, async (m, req) => {
      const b = await body(req);
      if (!Array.isArray(b.answers)) throw httpError(400, 'answers must be a list');
      dispatcher.answerQuestions(Number(m[1]), (b.answers as unknown[]).map((x) => String(x ?? '').slice(0, 4000)));
      return { ok: true };
    }],
    // ---- pipelines: which role picks up which step, in what order ----
    ['GET', /^\/api\/pipelines$/, () => ({
      pipelines: [...factory.pipelines.values()].map((p) => ({ ...p, active_tickets: dispatcher.activeTickets(p.id) })),
      roles: [...factory.agents.values()].map((a) => ({ role: a.role, name: a.name, description: a.description })),
    })],
    ['PUT', /^\/api\/pipelines\/([\w-]+)$/, async (m, req) => {
      const b = await body(req);
      if (b.id !== m[1]) throw httpError(400, 'The id in the body must match the URL (to rename, create a new pipeline)');
      if (!factory.pipelines.has(m[1])) throw httpError(404, 'Pipeline not found');
      const p = validatePipeline(b, factory.agents);
      savePipeline(p);
      factory.pipelines.set(p.id, p);
      bus.emit('change', {});
      return { pipeline: p, note: dispatcher.activeTickets(p.id) ? 'Saved. Tickets already in progress keep the version they started with; new tickets use this one.' : 'Saved.' };
    }],
    ['POST', /^\/api\/pipelines$/, async (_m, req) => {
      const b = await body(req);
      if (factory.pipelines.has(String(b.id))) throw httpError(409, `A pipeline with id "${b.id}" already exists`);
      const p = validatePipeline(b, factory.agents);
      savePipeline(p);
      factory.pipelines.set(p.id, p);
      bus.emit('change', {});
      return { pipeline: p };
    }],
    ['DELETE', /^\/api\/pipelines\/([\w-]+)$/, (m) => {
      if (!factory.pipelines.has(m[1])) throw httpError(404, 'Pipeline not found');
      if (factory.pipelines.size === 1) throw httpError(409, 'Keep at least one pipeline');
      const n = dispatcher.activeTickets(m[1]);
      if (n) throw httpError(409, `${n} ticket(s) are still in this pipeline. Finish or cancel them first.`);
      deletePipelineFile(m[1]);
      factory.pipelines.delete(m[1]);
      bus.emit('change', {});
      return { ok: true };
    }],
    ['GET', /^\/api\/tickets\/(\d+)\/raw$/, (m, _req, url) => {
      const t = one<Ticket>(db, 'SELECT * FROM tickets WHERE id = ?', Number(m[1]));
      if (!t) throw httpError(404, 'Ticket not found');
      const f = ticketFile(t, url.searchParams.get('path') ?? '');
      const type = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
        '.pdf': 'application/pdf', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.md': 'text/markdown; charset=utf-8' } as Record<string, string>)[path.extname(f).toLowerCase()];
      if (!type || !fs.existsSync(f)) throw httpError(404, 'No such file');
      const download = url.searchParams.get('download') === '1' || f.endsWith('.pptx');
      return { __raw: true, type, data: fs.readFileSync(f), name: download ? `${t.key}-${path.basename(f)}` : undefined };
    }],
    ['GET', /^\/api\/runs\/([\w-]+)$/, (m) => ({
      run: one(db, 'SELECT * FROM runs WHERE id = ?', m[1]),
      events: all<{ data: string }>(db, 'SELECT seq, type, data, created_at FROM events WHERE run_id = ? ORDER BY seq', m[1]).map((e) => ({ ...e, data: JSON.parse(e.data) })),
    })],
    ['POST', /^\/api\/approvals\/(\d+)$/, async (m, req) => {
      const b = await body(req);
      const ok = run(db, "UPDATE approvals SET status = ?, note = ?, decided_at = datetime('now') WHERE id = ? AND status = 'pending'",
        b.approve ? 'approved' : 'denied', b.note ? String(b.note) : null, Number(m[1])).changes;
      if (!ok) throw Object.assign(new Error('Approval not found or already decided'), { status: 409 });
      bus.emit('change', {});
      return { ok: true };
    }],
    ['POST', /^\/api\/dispatcher\/(pause|resume)$/, (m) => { dispatcher.paused = m[1] === 'pause'; bus.emit('change', {}); return dispatcher.status(); }],
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      const send = (type: string) => (d: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(d)}\n\n`);
      const handlers = { change: send('change'), event: send('event'), delta: send('delta') };
      for (const [k, h] of Object.entries(handlers)) bus.on(k, h);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); for (const [k, h] of Object.entries(handlers)) bus.off(k, h); });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      for (const [method, rx, handler] of routes) {
        const m = rx.exec(url.pathname);
        if (!m || method !== req.method) continue;
        try {
          const out = await handler(m, req, url) as { __raw?: boolean; type?: string; data?: Buffer; name?: string };
          if (out && out.__raw) {
            // SVGs can carry scripts: serve them so the browser won't run them.
            res.writeHead(200, { 'Content-Type': out.type!, 'X-Content-Type-Options': 'nosniff',
              ...(out.type === 'application/pdf' ? {} : { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" }),
              ...(out.name ? { 'Content-Disposition': `attachment; filename="${out.name.replace(/[^\w.-]/g, '_')}"` } : {}) });
            return res.end(out.data);
          }
          return json(res, 200, out);
        } catch (e) {
          const err = e as Error & { status?: number };
          return json(res, err.status ?? 400, { error: err.message });
        }
      }
      return json(res, 404, { error: 'Unknown route' });
    }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(WEB, rel));
    if (!file.startsWith(WEB) || !fs.existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });

  return { server, dispatcher, db, factory, provider };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { server, dispatcher, factory, provider } = createFactoryServer();
  if (provider.name === 'anthropic' && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.log('Note: no ANTHROPIC_API_KEY set; the SDK will use an `ant auth login` profile if there is one. Run `npm run demo` to try the factory without an account.');
  }
  if (provider.name === 'claude-code' || provider.name === 'copilot') {
    const cmd = provider.name === 'copilot' ? factory.config.copilot.command : factory.config.claude_code.command;
    const found = spawnSync('/bin/sh', ['-c', `command -v "${cmd.replace(/"/g, '')}"`]).status === 0;
    console.log(found
      ? `Engine: ${provider.name} (${cmd}) with your existing ${provider.name === 'copilot' ? 'Copilot' : 'Claude Code'} login. No API key needed.`
      : `Warning: "${cmd}" was not found on your PATH. Install it and sign in, or set the command in factory.config.json.`);
  }
  dispatcher.start();
  // 127.0.0.1 only: the board can approve shell commands, so it must not be reachable from the network.
  server.listen(factory.config.port, '127.0.0.1', () => {
    console.log(`\nAgent factory on http://localhost:${factory.config.port}  (provider: ${provider.name})`);
    console.log(`  ${factory.agents.size} roles, ${factory.skills.size} skills, ${factory.pipelines.size} pipeline(s). Data in ${path.relative(ROOT, factory.config.data_dir)}/, documents in ${path.relative(ROOT, factory.config.output_dir) || factory.config.output_dir}/<ticket>/\n`);
  });
  const shutdown = async () => { console.log('Stopping: letting running agents finish their current call…'); await dispatcher.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
