// End-to-end tests with the mock provider: no network, no cost.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-factory-'));
process.env.FACTORY_PROVIDER = 'mock';
process.env.FACTORY_DATA_DIR = dir;
process.env.FACTORY_OUTPUT_DIR = path.join(dir, 'output');
process.env.MOCK_DELAY_MS = '5';

const { createFactoryServer } = await import('../src/server.ts');
const { bus } = await import('../src/runner.ts');
const { all, one } = await import('../src/db.ts');
const { executeTool, toolsFor, safePath } = await import('../src/tools.ts');
const { validatePipeline } = await import('../src/config.ts');

const f = createFactoryServer();
const maxByRole: Record<string, number> = {};
bus.on('change', () => {
  for (const [role, n] of Object.entries(f.dispatcher.status().by_role)) maxByRole[role] = Math.max(maxByRole[role] ?? 0, n);
});

before(() => f.dispatcher.start(20));
after(async () => { await f.dispatcher.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

async function waitFor(fn: () => boolean, ms = 20000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}
type T = { status: string; phase_index: number; round: number; human_kind: string | null; refined_request: string | null; context: string | null };
const ticket = (id: number) => one<T>(f.db, 'SELECT status, phase_index, round, human_kind, refined_request, context FROM tickets WHERE id = ?', id)!;
const waitHuman = (id: number, kind: string) => waitFor(() => ticket(id).status === 'awaiting_human' && ticket(id).human_kind === kind);
const runsOf = (id: number) => all<{ phase: string; role: string; outcome: string }>(f.db, 'SELECT phase, role, outcome FROM runs WHERE ticket_id = ? ORDER BY started_at, rowid', id).map((r) => `${r.phase}:${r.role}:${r.outcome}`);
const briefOf = (runId: string) => JSON.parse(one<{ data: string }>(f.db, "SELECT data FROM events WHERE run_id = ? AND type = 'brief'", runId)!.data).text as string;

test('discovery asks the requester, saves business context, and every phase works from it through verification', async () => {
  const t = f.dispatcher.createTicket({ title: 'Trim user input', description: 'Add a function that trims input and rejects null.', acceptance: '- trims whitespace', pipeline: 'software' });

  // 1. the investigator asks questions before doing anything else
  await waitHuman(t.id, 'clarification');
  assert.deepEqual(runsOf(t.id), ['discovery:investigator:needs_clarification']);
  f.dispatcher.answerQuestions(t.id, ['Only my team, daily', 'Nobody trims by hand any more']);

  // 2. it continues with the answers, writes the context, the product owner reviews, a person signs off
  await waitHuman(t.id, 'gate');
  const second = all<{ id: string }>(f.db, "SELECT id FROM runs WHERE ticket_id = ? AND role = 'investigator' ORDER BY started_at, rowid", t.id)[1];
  assert.match(briefOf(second.id), /Nobody trims by hand any more/);
  assert.match(ticket(t.id).refined_request ?? '', /Build "Trim user input"/);
  assert.ok(fs.existsSync(path.join(dir, 'workspaces', t.key, 'context.md')));
  f.dispatcher.humanDecision(t.id, 'approve', 'Yes, that is what I mean');

  // 3. the rest of the line, ending with business verification and a final sign-off
  await waitHuman(t.id, 'gate');
  assert.deepEqual(runsOf(t.id), [
    'discovery:investigator:needs_clarification', 'discovery:investigator:submitted', 'discovery:product_owner:approved',
    'spec:product_owner:submitted', 'spec:architect:approved',
    'build:developer:submitted', 'build:code_reviewer:changes_requested',
    'build:developer:submitted', 'build:code_reviewer:approved',
    'test:qa_engineer:submitted', 'test:product_owner:approved',
    'docs:tech_writer:submitted', 'docs:product_owner:approved',
    'verify:business_verifier:approved',
  ]);
  // later phases were given the refined request in their brief
  const spec = all<{ id: string }>(f.db, "SELECT id FROM runs WHERE ticket_id = ? AND phase = 'spec' ORDER BY started_at LIMIT 1", t.id)[0];
  assert.match(briefOf(spec.id), /Refined request, agreed with the requester/);
  const verify = all<{ id: string }>(f.db, "SELECT id FROM runs WHERE ticket_id = ? AND phase = 'verify'", t.id)[0];
  assert.match(briefOf(verify.id), /against the business need/);
  assert.ok(fs.existsSync(path.join(dir, 'workspaces', t.key, 'verification-report.md')));
  f.dispatcher.humanDecision(t.id, 'approve');
  assert.equal(ticket(t.id).status, 'done');
});

test('a failed business verification sends the work back to build and through the following phases again', async () => {
  process.env.MOCK_VERIFY_FAIL_ONCE = '1';
  const t = f.dispatcher.createTicket({ title: 'Quick one', description: 'x', pipeline: 'quick-fix' });
  await waitHuman(t.id, 'gate');
  delete process.env.MOCK_VERIFY_FAIL_ONCE;
  assert.deepEqual(runsOf(t.id), [
    'build:developer:submitted', 'build:code_reviewer:changes_requested', 'build:developer:submitted', 'build:code_reviewer:approved',
    'verify:business_verifier:changes_requested',
    'build:developer:submitted', 'build:code_reviewer:approved',
    'verify:business_verifier:approved',
  ]);
  const fix = all<{ id: string }>(f.db, "SELECT id FROM runs WHERE ticket_id = ? AND role = 'developer' ORDER BY started_at, rowid", t.id)[2];
  assert.match(briefOf(fix.id), /business_verifier \(in the verify phase\) asked for changes/);
  assert.match(briefOf(fix.id), /no manual steps/);
});

test('a person can send a verified result back, and the developer gets the note', async () => {
  const t = f.dispatcher.createTicket({ title: 'Send back', description: 'x', pipeline: 'quick-fix' });
  await waitHuman(t.id, 'gate');
  f.dispatcher.humanDecision(t.id, 'send_back', 'Please also log each trim');
  await waitFor(() => ticket(t.id).status === 'awaiting_human' && runsOf(t.id).length > 5);
  const last = all<{ id: string }>(f.db, "SELECT id FROM runs WHERE ticket_id = ? AND role = 'developer' ORDER BY started_at DESC, rowid DESC LIMIT 1", t.id)[0];
  assert.match(briefOf(last.id), /log each trim/);
});

test('the semaphore caps concurrent runs per role', async () => {
  const ids = [1, 2, 3, 4].map((n) => f.dispatcher.createTicket({ title: `Parallel ${n}`, description: 'x', pipeline: 'quick-fix' }).id);
  await waitFor(() => ids.every((id) => ticket(id).status === 'awaiting_human'), 40000);
  assert.ok((maxByRole.developer ?? 0) <= 2, `developer ran ${maxByRole.developer} at once`);
  assert.ok((maxByRole.business_verifier ?? 0) <= 1, `business_verifier ran ${maxByRole.business_verifier} at once`);
  assert.equal(all(f.db, 'SELECT id FROM tickets WHERE lease_owner IS NOT NULL').length, 0, 'no leases left behind');
});

test('pipelines: validation, saving through the API, and tickets in flight keep their version', async () => {
  const agents = f.factory.agents;
  assert.throws(() => validatePipeline({ id: 'x', title: 'X', phases: [{ id: 'v', title: 'V', role: 'business_verifier', goal: 'g', kind: 'check', on_fail: 'nope' }] }, agents), /earlier phase/);
  assert.throws(() => validatePipeline({ id: 'x', title: 'X', phases: [{ id: 'b', title: 'B', role: 'developer', goal: 'g', review: { role: 'developer', max_rounds: 1 } }] }, agents), /cannot review its own/);
  assert.throws(() => validatePipeline({ id: 'x', title: 'X', phases: [{ id: 'b', title: 'B', role: 'ghost', goal: 'g' }] }, agents), /unknown role/);

  const port = 18800 + Math.floor(Math.random() * 500);
  await new Promise<void>((r) => f.server.listen(port, '127.0.0.1', () => r()));
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, ...(await res.json()) };
  };
  f.dispatcher.paused = true;
  const inFlight = f.dispatcher.createTicket({ title: 'old version', description: 'x', pipeline: 'quick-fix' });
  const created = await call('POST', '/api/pipelines', { id: 'tmp-line', title: 'Tmp', description: '', phases: [{ id: 'build', title: 'Build', role: 'developer', goal: 'Do it' }] });
  assert.equal(created.status, 200, JSON.stringify(created));
  const qf = (await call('GET', '/api/pipelines')).pipelines.find((p: { id: string }) => p.id === 'quick-fix');
  qf.phases.splice(1, 0, { id: 'docs', title: 'Docs', role: 'tech_writer', goal: 'Document it' });
  delete qf.active_tickets;
  const saved = await call('PUT', '/api/pipelines/quick-fix', qf);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert.match(saved.note, /keep the version they started with/);
  const view = await call('GET', `/api/tickets/${inFlight.id}`);
  assert.equal(view.pipeline.phases.length, 2, 'the ticket in flight still has the old two phases');
  assert.equal(view.ticket.pipeline_changed, true);
  const fresh = f.dispatcher.createTicket({ title: 'new version', description: 'x', pipeline: 'quick-fix' });
  assert.equal((await call('GET', `/api/tickets/${fresh.id}`)).pipeline.phases.length, 3);
  assert.equal((await call('DELETE', '/api/pipelines/quick-fix')).status, 409, 'cannot delete with active tickets');
  assert.equal((await call('DELETE', '/api/pipelines/tmp-line')).status, 200);
  // put quick-fix back as it was
  qf.phases.splice(1, 1);
  assert.equal((await call('PUT', '/api/pipelines/quick-fix', qf)).status, 200);
  f.dispatcher.humanDecision(inFlight.id, 'cancel');
  f.dispatcher.humanDecision(fresh.id, 'cancel');
  f.dispatcher.paused = false;
  await new Promise<void>((r) => f.server.close(() => r()));
});

test('tools: paths cannot escape the workspace, inputs are validated, ask needs approval, roles get the right finishers', async () => {
  const ws = fs.mkdtempSync(path.join(dir, 'ws-'));
  assert.throws(() => safePath(ws, '../outside.txt'));
  assert.throws(() => safePath(ws, '/etc/passwd'));
  fs.symlinkSync('/etc', path.join(ws, 'link'));
  assert.throws(() => safePath(ws, 'link/passwd'), /outside/);

  const agent = f.factory.agents.get('developer')!;
  const defs = toolsFor(agent, 'work');
  assert.ok(!defs.some((d) => d.name === 'approve'), 'workers cannot approve');
  assert.ok(!defs.some((d) => d.name === 'ask_requester'), 'only roles that list it can ask the requester');
  assert.ok(toolsFor(f.factory.agents.get('investigator')!, 'work').some((d) => d.name === 'ask_requester'));
  assert.ok(!toolsFor(f.factory.agents.get('investigator')!, 'review').some((d) => d.name === 'ask_requester'), 'never in a review');
  assert.ok(!toolsFor(f.factory.agents.get('architect')!, 'review').some((d) => d.name === 'write_file'), 'the architect cannot write files');

  const t = f.dispatcher.createTicket({ title: 'tools', description: 'x', pipeline: 'software' });
  f.dispatcher.humanDecision(t.id, 'cancel');
  let asked = 0;
  const ctx = { db: f.db, factory: f.factory, ticket: t, runId: 'r', agent, kind: 'work' as const, phase: 'build', workspace: ws, emit: () => {},
    requestApproval: async () => { asked++; return { approved: false, note: 'not now' }; } };
  const bad = await executeTool('write_file', { path: 'a.txt' }, defs, ctx);
  assert.equal(bad.is_error, true);
  assert.match(bad.content, /INVALID_JSON/);
  const denied = await executeTool('run_command', { command: 'echo hi' }, defs, ctx);
  assert.equal(asked, 1);
  assert.match(denied.content, /declined/);
});
