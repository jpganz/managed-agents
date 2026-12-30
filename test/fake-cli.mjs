#!/usr/bin/env node
// A stand-in for `claude` and `copilot` in tests: reads the same arguments the
// factory passes, starts the factory's MCP tool server from the given config,
// and plays a short scripted agent through real MCP calls. No model, no login.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const isCopilot = args.includes('--additional-mcp-config');
let cfgPath = isCopilot ? get('--additional-mcp-config').replace(/^@/, '') : get('--mcp-config');
const prompt = get('-p') ?? '';
const server = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).mcpServers.factory;
if (process.env.FAKE_CLI_FAIL_LOGIN) { console.error('Not logged in. Please run login.'); process.exit(1); }

const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 1;
rl.on('line', (l) => { const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); });
const call = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
const tools = (await call('tools/list', {})).result.tools.map((t) => t.name);
out(isCopilot ? { type: 'session.start' } : { type: 'system', subtype: 'init', session_id: 'fake-session', model: get('--model'), mcp_servers: [{ name: 'factory', status: 'connected' }] });

const tool = async (name, a) => {
  const r = (await call('tools/call', { name, arguments: a })).result;
  return r.content[0].text;
};
const say = (text) => out(isCopilot ? { type: 'assistant.message', data: { content: text } } : { type: 'assistant', message: { content: [{ type: 'text', text }] } });

const ticketText = await tool('get_ticket', {});
const phase = /^Phase: (\S+)/m.exec(prompt)?.[1];
const round = Number(/^Round: (\d+)/m.exec(prompt)?.[1] ?? 1);
const review = /^Your job: review/m.test(prompt);
say(`(fake ${isCopilot ? 'copilot' : 'claude'}) read ${ticketText.split('\n')[0]}; tools: ${tools.length}`);
if (!review) {
  await tool('write_file', { path: `${phase}.md`, content: `# ${phase} round ${round}\n` });
  if (process.env.FAKE_CLI_TRY_ESCAPE) say(await tool('write_file', { path: '../../escape.txt', content: 'x' }));
  await tool('submit_work', { summary: `Did the ${phase} phase (round ${round}).`, files: [`${phase}.md`] });
} else if (phase === 'build' && round === 1) {
  await tool('request_changes', { summary: 'One issue to fix first.', issues: [{ severity: 'blocker', description: 'Handle the null input case.' }] });
} else {
  await tool('approve', { summary: `The ${phase} work meets the criteria.` });
}
if (!isCopilot) out({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, total_cost_usd: 0, usage: { input_tokens: 100, output_tokens: 20 } });
child.stdin.end();
setTimeout(() => process.exit(0), 50);
