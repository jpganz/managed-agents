// The CLI engines, end to end, with a stand-in CLI (test/fake-cli.mjs) that
// speaks real MCP to the factory's tool server. No model, no login, no cost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const fake = path.resolve('test/fake-cli.mjs');

for (const engine of ['claude-code', 'copilot'] as const) {
  test(`${engine} engine: a ticket goes through every phase via the MCP tool server`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `af-${engine}-`));
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '-e', `
      process.env.FACTORY_PROVIDER = ${JSON.stringify(engine)};
      process.env.FACTORY_DATA_DIR = ${JSON.stringify(dir)};
      process.env.FACTORY_CLAUDE_COMMAND = ${JSON.stringify(fake)};
      process.env.FACTORY_COPILOT_COMMAND = ${JSON.stringify(fake)};
      const { createFactoryServer } = await import('./src/server.ts');
      const { one, all } = await import('./src/db.ts');
      const f = createFactoryServer();
      f.dispatcher.start(20);
      const t = f.dispatcher.createTicket({ title: 'CLI test', description: 'x', pipeline: 'software' });
      const t0 = Date.now();
      const waitGate = async () => { while (one(f.db, 'SELECT status FROM tickets WHERE id = ?', t.id).status !== 'awaiting_human' && Date.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 50)); };
      await waitGate();                                   // discovery sign-off
      f.dispatcher.humanDecision(t.id, 'approve');
      await waitGate();                                   // final sign-off after business verification
      const out = {
        ticket: one(f.db, 'SELECT status, human_kind, phase_index FROM tickets WHERE id = ?', t.id),
        runs: all(f.db, 'SELECT phase, role, outcome, status, engine, error FROM runs WHERE ticket_id = ? ORDER BY started_at, rowid', t.id),
        tools: all(f.db, "SELECT data FROM events WHERE type = 'tool_use'").length,
      };
      await f.dispatcher.stop();
      console.log('RESULT' + JSON.stringify(out));
      process.exit(0);
    `], { cwd: process.cwd(), encoding: 'utf8', timeout: 90000 });
    const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT'));
    assert.ok(line, r.stdout + r.stderr);
    const res = JSON.parse(line!.slice(6));
    assert.equal(res.ticket.status, 'awaiting_human', JSON.stringify(res.runs));
    assert.equal(res.ticket.human_kind, 'gate');
    assert.deepEqual(res.runs.map((x: { phase: string; role: string; outcome: string }) => `${x.phase}:${x.role}:${x.outcome}`), [
      'discovery:investigator:submitted', 'discovery:product_owner:approved',
      'spec:product_owner:submitted', 'spec:architect:approved',
      'build:developer:submitted', 'build:code_reviewer:changes_requested',
      'build:developer:submitted', 'build:code_reviewer:approved',
      'test:qa_engineer:submitted', 'test:product_owner:approved',
      'docs:tech_writer:submitted', 'docs:product_owner:approved',
      'verify:business_verifier:approved',
    ]);
    assert.ok(res.runs.every((x: { engine: string; status: string }) => x.engine === engine && x.status === 'completed'));
    assert.ok(res.tools >= 20, 'tool calls were recorded by the MCP server');
    assert.ok(fs.existsSync(path.join(dir, 'workspaces', 'AF-1', 'build.md')));
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('claude-code engine: a failed login ends the run with a clear message, not a hang', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-fail-'));
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '-e', `
    process.env.FACTORY_PROVIDER = 'claude-code';
    process.env.FACTORY_DATA_DIR = ${JSON.stringify(dir)};
    process.env.FACTORY_CLAUDE_COMMAND = ${JSON.stringify(fake)};
    process.env.FAKE_CLI_FAIL_LOGIN = '1';
    const { createFactoryServer } = await import('./src/server.ts');
    const { one } = await import('./src/db.ts');
    const f = createFactoryServer();
    f.dispatcher.start(20);
    const t = f.dispatcher.createTicket({ title: 'fail', description: 'x', pipeline: 'software' });
    const t0 = Date.now();
    while (one(f.db, 'SELECT status FROM tickets WHERE id = ?', t.id).status !== 'awaiting_human' && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 50));
    console.log('RESULT' + JSON.stringify(one(f.db, 'SELECT t.human_kind, r.error FROM tickets t JOIN runs r ON r.ticket_id = t.id WHERE t.id = ?', t.id)));
    await f.dispatcher.stop(); process.exit(0);
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 });
  const res = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT'))!.slice(6));
  assert.equal(res.human_kind, 'failure');
  assert.match(res.error, /Not logged in/);
  assert.match(res.error, /Sign in to Claude Code/);
  fs.rmSync(dir, { recursive: true, force: true });
});
