// The files in examples/ must keep working: tickets are accepted, pipelines validate,
// the example role installs and the example security review runs end to end (mock agents).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ex = path.join(repo, 'examples');
// A copy of the factory with the example role, skill and pipelines installed, as the examples README says.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'af-examples-'));
for (const d of ['agents', 'skills', 'pipelines']) fs.cpSync(path.join(repo, d), path.join(root, d), { recursive: true });
fs.copyFileSync(path.join(repo, 'factory.config.json'), path.join(root, 'factory.config.json'));
fs.cpSync(path.join(ex, 'agents'), path.join(root, 'agents'), { recursive: true });
fs.cpSync(path.join(ex, 'skills'), path.join(root, 'skills'), { recursive: true });
for (const f of fs.readdirSync(path.join(ex, 'pipelines'))) fs.copyFileSync(path.join(ex, 'pipelines', f), path.join(root, 'pipelines', f));
process.env.FACTORY_ROOT = root;
process.env.FACTORY_PROVIDER = 'mock';
process.env.FACTORY_DATA_DIR = path.join(root, 'data');
process.env.FACTORY_OUTPUT_DIR = path.join(root, 'output');
process.env.MOCK_DELAY_MS = '5';

const { createFactoryServer } = await import('../src/server.ts');
const { one } = await import('../src/db.ts');
const { toolsFor } = await import('../src/tools.ts');

const f = createFactoryServer();
before(() => f.dispatcher.start(10));
after(async () => { await f.dispatcher.stop(); fs.rmSync(root, { recursive: true, force: true }); });

test('every example ticket is accepted by its pipeline', () => {
  for (const file of fs.readdirSync(path.join(ex, 'tickets'))) {
    const body = JSON.parse(fs.readFileSync(path.join(ex, 'tickets', file), 'utf8'));
    const t = f.dispatcher.createTicket(body);
    assert.ok(t.key, file);
    f.dispatcher.humanDecision(t.id, 'cancel');
  }
});

test('the example role, skill and pipelines install and validate', () => {
  const role = f.factory.agents.get('security_reviewer');
  assert.ok(role, 'security_reviewer loaded from examples/agents');
  assert.ok(toolsFor(role, 'work').length && toolsFor(role, 'review').length, 'its tools exist');
  for (const s of role.skills) assert.ok(f.factory.skills.has(s), `skill ${s}`);
  assert.equal(role.permissions.write_file, 'allow');
  for (const id of ['security-review', 'incident-postmortem']) assert.ok(f.factory.pipelines.get(id), id);
  for (const file of fs.readdirSync(path.join(ex, 'config'))) {
    const c = JSON.parse(fs.readFileSync(path.join(ex, 'config', file), 'utf8'));
    assert.ok(['claude-code', 'copilot', 'anthropic', 'mock'].includes(c.provider), file);
    assert.ok(c.prices?.default, `${file} keeps prices, so budgets work`);
  }
});

test('the example security review runs end to end and writes to output/<KEY>/', async () => {
  const t = f.dispatcher.createTicket({ title: 'Review the export endpoint', description: 'New CSV export endpoint for orders.', pipeline: 'security-review', outputs: ['threat_model', 'slides_pdf'] });
  const t0 = Date.now();
  while (one<{ status: string }>(f.db, 'SELECT status FROM tickets WHERE id = ?', t.id)!.status !== 'done') {
    if (Date.now() - t0 > 30000) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
  const phases = (f.db.prepare('SELECT DISTINCT phase FROM runs WHERE ticket_id = ? ORDER BY rowid').all(t.id) as Array<{ phase: string }>).map((r) => r.phase);
  assert.deepEqual(phases, ['threat-model', 'present'], 'the summary phase is skipped: "short" was not ticked');
  assert.ok(fs.existsSync(path.join(root, 'output', t.key, 'slides.pdf')));
});

test('the sample output is complete', () => {
  const files = fs.readdirSync(path.join(ex, 'sample-output', 'AF-12')).sort();
  for (const want of ['report.md', 'report.pdf', 'summary.md', 'summary.pdf', 'glossary.md', 'glossary.pdf', 'slides.pptx', 'slides.pdf', 'slides.deck.json']) assert.ok(files.includes(want), want);
});
