// CLI engines: run an agent with Claude Code (`claude -p`) or GitHub
// Copilot (`copilot -p`), using the login you already have in that CLI.
// No API key is needed: the CLI is started as your user, so it finds its own
// saved sign-in, exactly as when you type the command yourself.
//
// For each run the CLI gets:
//   - the role's system prompt and the run's brief (a fresh context)
//   - ONLY the factory's tools, through a local MCP server (mcp-server.ts);
//     its own shell and file-editing tools are switched off, so the factory's
//     permissions, workspace limits and approvals apply
//   - the role's model and effort
// When the agent calls a finishing tool, the MCP server records the outcome;
// this file then lets the CLI exit (or stops it) and reports the result.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, resolveSecrets } from './config.ts';
import { one, run } from './db.ts';
import type { Outcome } from './tools.ts';
import { bus, type RunHandle, type RunOptions, type RunResult } from './runner.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.join(here, 'mcp-server.ts');

/** Environment for the CLI: yours, minus things that would change which account it uses. */
function cliEnv(o: RunOptions, runId: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // When the factory itself is started from inside a Claude Code session, don't let
  // the child think it is nested in that session.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  // Use the CLI's own login (your subscription or Copilot seat), not an API key that
  // happens to be set in this shell, unless the config asks for the key.
  if (o.provider.name === 'claude-code' && !o.factory.config.claude_code.use_api_key) {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
  }
  env.FACTORY_RUN_ID = runId;
  return env;
}

interface ExtraServer { name: string; allow: string[] }

/**
 * The run's MCP config: the factory's own tool server, plus the external
 * servers (Confluence, ...) the role lists in agent.md and mcp-servers.json
 * defines. Secrets are filled in from the environment; the file is readable
 * only by you and is deleted when the run ends.
 */
function writeMcpConfig(o: RunOptions, h: RunHandle): { file: string; extra: ExtraServer[] } {
  const runId = h.runId;
  const copilot = o.provider.name === 'copilot';
  const dir = path.join(o.factory.config.data_dir, 'runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  const servers: Record<string, unknown> = {
    factory: {
      type: copilot ? 'local' : 'stdio',
      command: process.execPath,
      args: ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', MCP_SERVER],
      env: { FACTORY_RUN_ID: runId, FACTORY_ROOT: ROOT, FACTORY_DATA_DIR: o.factory.config.data_dir },
      ...(copilot ? { tools: ['*'] } : {}),
    },
  };
  const extra: ExtraServer[] = [];
  for (const name of o.agent.mcp_servers) {
    const spec = o.factory.mcpServers.get(name);
    if (!spec) { h.emit('error', { message: `MCP server "${name}" is not set up in mcp-servers.json; this run continues without it.` }); continue; }
    const missing = new Set<string>();
    const resolved = resolveSecrets(spec, missing);
    if (missing.size) { h.emit('error', { message: `MCP server "${name}" needs ${[...missing].join(', ')} (in .env or your environment); this run continues without it.` }); continue; }
    const { allow, ...conn } = resolved;
    const remote = !!conn.url;
    servers[name] = remote
      ? { type: 'http', url: conn.url, ...(conn.headers ? { headers: conn.headers } : {}), ...(copilot ? { tools: ['*'] } : {}) }
      : { type: copilot ? 'local' : 'stdio', command: conn.command, args: conn.args ?? [], env: conn.env ?? {}, ...(copilot ? { tools: ['*'] } : {}) };
    extra.push({ name, allow: allow?.length ? allow : ['*'] });
  }
  if (extra.length) h.emit('cli', { mcp_servers: extra.map((e) => `${e.name} (${e.allow.includes('*') ? 'all tools' : e.allow.join(', ')})`) });
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });
  return { file, extra };
}

function claudeArgs(o: RunOptions, h: RunHandle, mcpFile: string, extra: ExtraServer[], prompt: string, resume?: string): string[] {
  const c = o.factory.config;
  const allowed = [
    'mcp__factory',
    ...(o.agent.web ? ['WebSearch', 'WebFetch'] : []),
    ...extra.flatMap((e) => (e.allow.includes('*') ? [`mcp__${e.name}`] : e.allow.map((t) => `mcp__${e.name}__${t}`))),
  ];
  return [
    '-p', prompt,
    ...(resume ? ['--resume', resume] : ['--system-prompt', h.system]),
    '--output-format', 'stream-json', '--verbose',
    '--model', o.agent.model,
    '--effort', o.agent.effort,
    '--mcp-config', mcpFile, '--strict-mcp-config',   // only the factory's tool server (+ the role's MCP servers)
    '--tools', o.agent.web ? 'WebSearch,WebFetch' : '', // no Bash/Edit/Read; web tools only for roles with web: true
    '--allowedTools', ...allowed,                      // these run without prompts...
    '--permission-mode', 'dontAsk',                    // ...and anything else is refused
    '--disable-slash-commands',
    '--max-budget-usd', String(c.budgets.run_usd),
    ...c.claude_code.extra_args,
  ];
}

function copilotArgs(o: RunOptions, h: RunHandle, mcpFile: string, extra: ExtraServer[], usageFile: string): string[] {
  const c = o.factory.config;
  const model = o.agent.copilot_model ?? c.copilot.model;
  // Copilot has no separate system prompt option, so the role's instructions lead the prompt.
  const prompt = `# Your role and the rules you work by\n\n${h.system}\n\n# Your task\n\n${o.brief}`;
  return [
    '-p', prompt,
    '-C', o.workspace,
    '--additional-mcp-config', `@${mcpFile}`,
    '--allow-tool', 'factory',              // all factory tools, no prompts
    ...extra.flatMap((e) => (e.allow.includes('*') ? ['--allow-tool', e.name] : e.allow.flatMap((t) => ['--allow-tool', `${e.name}(${t})`]))),
    '--deny-tool', 'shell', '--deny-tool', 'write', // Copilot's own shell and file edits stay off
    // Web research uses Copilot's built-in GitHub server (web search) and URL fetching.
    ...(o.agent.web ? ['--allow-tool', 'github-mcp-server', '--allow-all-urls'] : ['--disable-builtin-mcps']),
    '--disallow-temp-dir',
    '--no-custom-instructions', '--no-ask-user',
    '--output-format', 'json', '--no-color', '--no-auto-update',
    '--usage-output-file', usageFile,
    ...(model ? ['--model', model] : []),
    '--reasoning-effort', o.agent.effort,
    ...c.copilot.extra_args,
  ];
}

interface Spawned { child: ChildProcess; done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>; stderrTail: () => string }

function start(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onLine: (line: string) => void): Spawned {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  let err = '';
  child.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) onLine(line); }
  });
  child.stderr!.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-4000); });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('error', (e) => { err += `\n${e.message}`; resolve({ code: -1, signal: null }); });
    child.on('close', (code, signal) => { if (buf.trim()) onLine(buf); resolve({ code, signal }); });
  });
  return { child, done, stderrTail: () => err.trim() };
}

export async function runCliAgent(o: RunOptions, h: RunHandle): Promise<RunResult> {
  const { db, factory: f, ticket } = o;
  const { runId, emit, finish } = h;
  const engine = o.provider.name as 'claude-code' | 'copilot';
  const { file: mcpFile, extra } = writeMcpConfig(o, h);
  const usageFile = path.join(path.dirname(mcpFile), 'usage.json');
  const env = cliEnv(o, runId);
  const command = engine === 'copilot' ? f.config.copilot.command : f.config.claude_code.command;

  let sessionId: string | undefined;
  const externalCalls = new Map<string, string>();
  let resultError: string | undefined;
  let turns = 0;

  // Turn the CLI's output into run events. Tool calls are recorded by the MCP server itself.
  const onLine = (line: string) => {
    let m: Record<string, any>;
    try { m = JSON.parse(line); } catch { emit('text', { text: line.slice(0, 4000) }); return; }
    if (engine === 'claude-code') {
      if (m.type === 'system' && m.subtype === 'init') {
        sessionId = m.session_id;
        const factoryServer = (m.mcp_servers ?? []).find((s: { name: string }) => s.name === 'factory');
        emit('cli', { engine, model: m.model, session: m.session_id, factory_tools: factoryServer?.status ?? 'unknown' });
        if (factoryServer && factoryServer.status !== 'connected') resultError = `The factory tool server did not start (${factoryServer.status})`;
      } else if (m.type === 'assistant') {
        for (const b of m.message?.content ?? []) {
          if (b.type === 'text' && b.text) emit('text', { text: b.text });
          else if (b.type === 'thinking' && b.thinking) emit('thinking', { text: b.thinking });
          // Factory tool calls are logged by the factory's tool server; log the others (web, Confluence) here.
          else if (b.type === 'tool_use' && !String(b.name).startsWith('mcp__factory__')) { externalCalls.set(b.id, b.name); emit('tool_use', { id: b.id, name: b.name, input: b.input, external: true }); }
        }
      } else if (m.type === 'user') {
        for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (b.type !== 'tool_result' || !externalCalls.has(b.tool_use_id)) continue;
          const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((x: { text?: string }) => x.text ?? '').join('\n');
          emit('tool_result', { id: b.tool_use_id, name: externalCalls.get(b.tool_use_id), content: text.slice(0, 6000), is_error: !!b.is_error });
        }
      } else if (m.type === 'result') {
        const u = m.usage ?? {};
        turns += m.num_turns ?? 0;
        run(db, `UPDATE runs SET turns = ?, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cache_read_tokens = cache_read_tokens + ?,
          cache_write_tokens = cache_write_tokens + ?, cost_usd = cost_usd + ? WHERE id = ?`,
        turns, u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0, m.total_cost_usd ?? 0, runId);
        run(db, 'UPDATE tickets SET cost_usd = cost_usd + ? WHERE id = ?', m.total_cost_usd ?? 0, ticket.id);
        emit('usage', { turn: turns, input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens, usd: m.total_cost_usd ?? 0,
          stop_reason: m.subtype, note: 'Claude Code reports cost at API list prices; on a subscription it counts against your plan limits instead.' });
        if (m.is_error) resultError = typeof m.result === 'string' && m.result ? m.result : `Claude Code ended with ${m.subtype}`;
      }
    } else {
      // Copilot's JSON lines: keep what reads like the agent's own words.
      const text = m?.data?.content ?? m?.content ?? m?.message ?? m?.text;
      const type = String(m?.type ?? '');
      if (typeof text === 'string' && text.trim() && /message|assistant|response/i.test(type)) emit('text', { text });
      if (/error/i.test(type) && typeof text === 'string') resultError = text;
    }
    bus.emit('change', { ticket_id: ticket.id });
  };

  const outcome = (): Outcome | null => {
    const r = one<{ outcome_json: string | null }>(db, 'SELECT outcome_json FROM runs WHERE id = ?', runId);
    return r?.outcome_json ? JSON.parse(r.outcome_json) as Outcome : null;
  };

  // One process, watched: stop it after a finishing tool, on cancel, or on timeout.
  const watch = async (p: Spawned): Promise<'exited' | 'finished' | 'stopped' | 'timeout'> => {
    const deadline = Date.now() + f.config.run_timeout_minutes * 60_000;
    let exited = false;
    p.done.then(() => { exited = true; });
    while (!exited) {
      await new Promise((r) => setTimeout(r, 500));
      if (o.signal.aborted) { p.child.kill('SIGTERM'); await p.done; return 'stopped'; }
      if (Date.now() > deadline) { p.child.kill('SIGTERM'); await p.done; return 'timeout'; }
      if (outcome()) {
        // Give the CLI a moment to end on its own, then stop it so it spends nothing more.
        const t0 = Date.now();
        while (!exited && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 200));
        if (!exited) { p.child.kill('SIGTERM'); await p.done; }
        return 'finished';
      }
    }
    return 'exited';
  };

  const args = engine === 'copilot' ? copilotArgs(o, h, mcpFile, extra, usageFile) : claudeArgs(o, h, mcpFile, extra, o.brief);
  emit('cli', { engine, command, args: args.map((a) => (a.length > 120 ? `${a.slice(0, 117)}…` : a)) });
  let p = start(command, args, o.workspace, env, onLine);
  let how = await watch(p);

  // Claude Code ended without a finishing tool: remind it once, in the same session.
  if (how === 'exited' && !outcome() && !resultError && engine === 'claude-code' && sessionId) {
    emit('text', { text: '(factory) The agent stopped without a finishing tool; reminding it once.' });
    p = start(command, claudeArgs(o, h, mcpFile, extra, 'You stopped without calling a finishing tool. Finish the work now and end with exactly one of the factory finishing tools.', sessionId), o.workspace, env, onLine);
    how = await watch(p);
  }

  if (engine === 'copilot' && fs.existsSync(usageFile)) {
    try { emit('usage', { copilot: JSON.parse(fs.readFileSync(usageFile, 'utf8')) }); } catch { /* ignore */ }
  }

  try { fs.unlinkSync(mcpFile); } catch { /* already gone */ } // it may hold secrets
  const out = outcome();
  if (out) return finish('completed', out);
  if (how === 'stopped') return finish('interrupted', null, 'Stopped');
  if (how === 'timeout') return finish('failed', null, `The run took longer than ${f.config.run_timeout_minutes} minutes`);
  const code = (await p.done).code;
  const tail = p.stderrTail();
  const hint = code === -1 ? ` Is "${command}" installed and on your PATH?` : /log ?in|auth|sign in|credential/i.test(tail) ? ` Sign in to ${engine === 'copilot' ? 'Copilot (copilot login)' : 'Claude Code (run claude once)'} and try again.` : '';
  return finish('failed', null, `${resultError ?? `The ${engine} process ended (exit ${code}) without a finishing tool.`}${tail ? `\n${tail.slice(-1500)}` : ''}${hint}`);
}
