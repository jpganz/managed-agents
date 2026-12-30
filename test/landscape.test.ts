// The department landscape: fan-out to one sub-ticket per system, read-only
// sources, images, and the C4 builder. Mock agents: no network, no cost.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-landscape-'));
const repos = path.join(dir, 'repos');
fs.mkdirSync(path.join(repos, 'payments', 'k8s'), { recursive: true });
fs.writeFileSync(path.join(repos, 'payments', 'k8s', 'deploy.yaml'), 'kind: Deployment\nmetadata:\n  name: payments-api\nenv:\n  - name: LEDGER_URL\n    value: http://ledger-api\n');
// a tiny valid PNG (1x1)
const png = (() => {
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t: string, d: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
})();
fs.writeFileSync(path.join(repos, 'payments', 'architecture.png'), png);

process.env.FACTORY_PROVIDER = 'mock';
process.env.FACTORY_DATA_DIR = path.join(dir, 'data');
process.env.FACTORY_OUTPUT_DIR = path.join(dir, 'output');
process.env.MOCK_DELAY_MS = '5';
process.env.FACTORY_SOURCES = JSON.stringify({ repos, confluence_export: repos });

const { createFactoryServer } = await import('../src/server.ts');
const { all, one } = await import('../src/db.ts');
const { executeTool, toolsFor } = await import('../src/tools.ts');
const { buildC4 } = await import('../src/c4.ts');

const f = createFactoryServer();
before(() => f.dispatcher.start(10));
after(async () => { await f.dispatcher.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

async function waitFor(fn: () => boolean, ms = 60000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
}
const st = (id: number) => one<{ status: string; human_kind: string | null; phase_index: number }>(f.db, 'SELECT status, human_kind, phase_index FROM tickets WHERE id = ?', id)!;

test('landscape: scope, fan-out to one sub-ticket per system, merge, C4 diagrams, verification', async () => {
  const t = f.dispatcher.createTicket({ title: 'Map the Payments department', description: 'C4 diagram of all our systems and services.', pipeline: 'landscape' });
  await waitFor(() => st(t.id).status === 'awaiting_human' && st(t.id).human_kind === 'gate');
  assert.equal(st(t.id).phase_index, 0, 'scope sign-off first');
  f.dispatcher.humanDecision(t.id, 'approve');

  await waitFor(() => all(f.db, 'SELECT id FROM tickets WHERE parent_id = ?', t.id).length === 3);
  await waitFor(() => st(t.id).status === 'waiting_children' || st(t.id).phase_index > 1);
  const kids = all<{ id: number; key: string; pipeline: string; context: string | null }>(f.db, 'SELECT id, key, pipeline, context FROM tickets WHERE parent_id = ?', t.id);
  assert.ok(kids.every((k) => k.pipeline === 'system-dossier'));

  await waitFor(() => st(t.id).status === 'awaiting_human' && st(t.id).human_kind === 'gate' && st(t.id).phase_index === 3);
  for (const k of kids) {
    assert.equal(st(k.id).status, 'done');
    const runs = all<{ phase: string; role: string; outcome: string }>(f.db, 'SELECT phase, role, outcome FROM runs WHERE ticket_id = ? ORDER BY started_at, rowid', k.id).map((r) => `${r.phase}:${r.role}:${r.outcome}`);
    assert.deepEqual(runs, ['diagrams:diagram_reader:submitted', 'diagrams:evidence_checker:approved', 'facts:system_analyst:submitted', 'facts:evidence_checker:approved']);
    assert.ok(fs.existsSync(path.join(dir, 'data', 'workspaces', k.key, 'system.json')));
  }
  const parentRuns = all<{ phase: string; role: string; outcome: string }>(f.db, 'SELECT phase, role, outcome FROM runs WHERE ticket_id = ? ORDER BY started_at, rowid', t.id).map((r) => `${r.phase}:${r.role}:${r.outcome}`);
  assert.deepEqual(parentRuns, ['scope:landscape_lead:submitted', 'scope:architect:approved', 'survey:landscape_lead:submitted',
    'model:c4_modeler:submitted', 'model:architect:approved', 'verify:business_verifier:approved']);

  const ws = path.join(dir, 'data', 'workspaces', t.key);
  const ctx = fs.readFileSync(path.join(ws, 'c4', 'context.mmd'), 'utf8');
  assert.match(ctx, /^C4Context/);
  assert.match(ctx, /System\(payments, "Payments"/);
  assert.match(ctx, /System_Ext\(bank, "Partner bank"/);
  assert.match(ctx, /Rel\(payments, ledger, "Books each payment \[likely\]"/, 'container links are lifted to system level and flagged');
  for (const s of ['payments', 'ledger', 'notifications']) assert.ok(fs.existsSync(path.join(ws, 'c4', 'containers', `${s}.mmd`)));
  assert.match(fs.readFileSync(path.join(ws, 'c4', 'workspace.dsl'), 'utf8'), /payments_api -> ledger_api/);
  assert.match(fs.readFileSync(path.join(ws, 'c4', 'index.md'), 'utf8'), /Conflicts between sources/);
  f.dispatcher.humanDecision(t.id, 'approve');
  assert.equal(st(t.id).status, 'done');
});

test('c4_build refuses inconsistent or unsourced models and explains why', () => {
  const ws = fs.mkdtempSync(path.join(dir, 'c4-'));
  fs.writeFileSync(path.join(ws, 'model.json'), JSON.stringify({
    title: 'Bad', systems: [
      { id: 'a', name: 'A', evidence: [], containers: [{ id: 'a_api', name: 'A API', evidence: [] }] },
      { id: 'a', name: 'A again', external: true },
    ],
    relationships: [{ from: 'a_api', to: 'ghost', description: 'calls', evidence: [] }],
  }));
  const r = buildC4(ws);
  assert.equal(r.ok, false);
  const all = r.errors.join('\n');
  assert.match(all, /id "a" is used more than once/);
  assert.match(all, /system a has no evidence/);
  assert.match(all, /container a_api has no evidence/);
  assert.match(all, /unknown "to" id ghost/);
  assert.match(all, /a_api -> ghost has no evidence/);
  assert.ok(!fs.existsSync(path.join(ws, 'c4')), 'nothing is drawn from a bad model');

  fs.writeFileSync(path.join(ws, 'system.json'), JSON.stringify({
    title: 'Fragment', systems: [{ id: 'a', name: 'A', evidence: [{ kind: 'repo', ref: '@repos/a' }], containers: [] }],
    relationships: [{ from: 'a', to: 'other_system', description: 'calls', evidence: [{ kind: 'repo', ref: '@repos/a/x' }] }],
  }));
  const frag = buildC4(ws, 'system.json', { fragment: true });
  assert.equal(frag.ok, true, frag.errors.join('\n'));
  assert.match(frag.warnings.join('\n'), /other_system \(described in another dossier\?\)/);
});

test('read-only sources, images and sub-ticket folders', async () => {
  const t = f.dispatcher.createTicket({ title: 'tools', description: 'x', pipeline: 'quick-fix' });
  f.dispatcher.humanDecision(t.id, 'cancel');
  const ticket = one<Record<string, unknown>>(f.db, 'SELECT * FROM tickets WHERE id = ?', t.id) as never;
  const ws = fs.mkdtempSync(path.join(dir, 'ws-'));
  const mk = (role: string) => ({ db: f.db, factory: f.factory, ticket, runId: 'r', agent: f.factory.agents.get(role)!, kind: 'work' as const, phase: 'x', workspace: ws,
    emit: () => {}, requestApproval: async () => ({ approved: true }) });
  const analyst = mk('system_analyst');
  const defs = toolsFor(analyst.agent, 'work');

  const read = await executeTool('read_file', { path: '@repos/payments/k8s/deploy.yaml' }, defs, analyst);
  assert.match(read.content, /LEDGER_URL/);
  const search = await executeTool('search_files', { pattern: '_URL', path: '@repos', file_pattern: '\\.ya?ml$' }, defs, analyst);
  assert.match(search.content, /@repos\/payments\/k8s\/deploy\.yaml:5:/, search.content);
  const img = await executeTool('view_image', { path: '@repos/payments/architecture.png' }, defs, analyst);
  assert.equal(img.images?.[0].media_type, 'image/png');
  assert.ok(img.images![0].data.length > 20);
  assert.match((await executeTool('read_file', { path: '@repos/payments/architecture.png' }, defs, analyst)).content, /use view_image/);
  assert.match((await executeTool('write_file', { path: '@repos/payments/x.txt', content: 'no' }, defs, analyst)).content, /read-only/);
  assert.ok(!fs.existsSync(path.join(repos, 'payments', 'x.txt')));
  assert.match((await executeTool('read_file', { path: '@repos/../../etc/passwd' }, defs, analyst)).content, /outside/);

  const dev = mk('developer'); // no sources in its agent.md
  assert.match((await executeTool('read_file', { path: '@repos/payments/k8s/deploy.yaml' }, toolsFor(dev.agent, 'work'), dev)).content, /may not read @repos/);
});
