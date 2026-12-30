// The factory's tools, served over MCP (stdio) to a CLI engine for ONE run.
// Claude Code or Copilot starts this process for each agent run. It knows
// which run it serves from FACTORY_RUN_ID, so every call goes through the
// same validation, permissions, workspace confinement and approvals as the
// API engines, and finishing tools record the run's outcome in the database.
//
// Protocol: JSON-RPC 2.0, one message per line on stdin/stdout. Nothing but
// protocol messages may be written to stdout; logs go to stderr.
import path from 'node:path';
import readline from 'node:readline';
import { loadFactory } from './config.ts';
import { openDb, one, addEvent, type Ticket, type RunRow } from './db.ts';
import { executeTool, mcpTools, toolsFor, waitForApproval, type ToolContext } from './tools.ts';

const runId = process.env.FACTORY_RUN_ID;
if (!runId) { console.error('FACTORY_RUN_ID is not set'); process.exit(2); }

const factory = loadFactory();
const db = openDb(factory.config.data_dir);
const runRow = one<RunRow>(db, 'SELECT * FROM runs WHERE id = ?', runId);
if (!runRow) { console.error(`Unknown run ${runId}`); process.exit(2); }
const ticket = one<Ticket>(db, 'SELECT * FROM tickets WHERE id = ?', runRow.ticket_id)!;
const agent = factory.agents.get(runRow.role)!;
const defs = toolsFor(agent, runRow.kind);
const emit = (type: string, data: unknown) => { addEvent(db, runId, type, data); };
const stopped = () => {
  const r = one<{ status: string }>(db, 'SELECT status FROM runs WHERE id = ?', runId);
  return !r || !['running', 'waiting_approval'].includes(r.status);
};

const ctx: ToolContext = {
  db, factory, ticket, runId, agent, kind: runRow.kind, phase: runRow.phase,
  workspace: path.join(factory.config.data_dir, 'workspaces', ticket.key),
  emit,
  requestApproval: (tool, input) => waitForApproval(db, { runId, ticketId: ticket.id, role: agent.role, tool, input }, emit, () => {}, stopped),
};

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + '\n');
let toolCalls = 0;

async function handle(msg: { id?: number | string; method?: string; params?: Record<string, unknown> }) {
  if (msg.id === undefined || !msg.method) return; // notifications and responses need no answer
  const reply = (result: unknown) => send({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'factory', version: '0.1.0' },
        instructions: 'These are the agent factory tools. Use them for all work on the ticket and finish with exactly one finishing tool.',
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: mcpTools(defs) });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const input = (msg.params?.arguments as Record<string, unknown>) ?? {};
      const id = `mcp_${++toolCalls}`;
      emit('tool_use', { id, name, input });
      const r = stopped()
        ? { content: 'This run has already ended. Stop now.', is_error: true }
        : await executeTool(name, input, defs, ctx);
      emit('tool_result', { id, name, content: r.content.slice(0, 20_000), is_error: !!r.is_error });
      const text = r.content + ('outcome' in r && r.outcome ? '\n\nYou are done: do not call any more tools and do not write anything else.' : '');
      const images = 'images' in r && r.images ? r.images.map((img) => ({ type: 'image', data: img.data, mimeType: img.media_type })) : [];
      return reply({ content: [{ type: 'text', text }, ...images], isError: !!r.is_error });
    }
    default:
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  handle(msg).catch((e) => send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: (e as Error).message } }));
});
rl.on('close', () => process.exit(0));
