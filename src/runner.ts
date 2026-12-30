// One agent run: the local equivalent of a Managed Agents session.
// A run starts with a fresh context (its role's system prompt + a short
// brief) and ends when the agent calls a finishing tool (submit_work,
// approve, request_changes, raise_blocker), runs out of turns, time or
// budget, or fails.
//
// Two ways to run the agent loop:
//   API engines (anthropic, mock): this file calls the model turn by turn.
//   CLI engines (claude-code, copilot): the CLI runs the loop with your
//   existing login; cli-engine.ts starts it and gives it the factory's tools
//   through a local MCP server.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import Anthropic from '@anthropic-ai/sdk';
import type { AgentSpec, Factory, PhaseSpec } from './config.ts';
import { priceFor } from './config.ts';
import { type DB, type Ticket, addEvent, one, run } from './db.ts';
import type { ModelProvider, Request, Message } from './provider.ts';
import { apiTools, executeTool, isFinishing, toolsFor, waitForApproval, type Outcome, type RunKind, type ToolContext } from './tools.ts';
import { runCliAgent } from './cli-engine.ts';

/** Live updates for the web board (server-sent events). */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

export interface RunOptions {
  db: DB;
  factory: Factory;
  provider: ModelProvider;
  ticket: Ticket;
  phase: PhaseSpec;
  agent: AgentSpec;
  kind: RunKind;
  workspace: string;
  brief: string;
  signal: AbortSignal;
  runId?: string;
}

export interface RunResult { runId: string; status: string; outcome: Outcome | null; error?: string; costUsd: number }

/** What both engines share for one run. */
export interface RunHandle {
  runId: string;
  emit: (type: string, data: unknown) => void;
  finish: (status: string, outcome: Outcome | null, error?: string) => RunResult;
  system: string;
  ctx: ToolContext;
}

export function systemPrompt(f: Factory, agent: AgentSpec): string {
  const skills = agent.skills.map((s) => f.skills.get(s)).filter(Boolean);
  return `${agent.system}

# How you work in this factory
You are ${agent.name} (role: ${agent.role}), one member of a team of AI agents that moves tickets through a production line. Each phase has a worker; most phases also have a reviewer from a different role who checks the work in a fresh context.
- You start with a fresh context. You know only your brief, the ticket and its comment thread (get_ticket), and the files in the ticket's workspace. Previous phases' reasoning is not available to you; their output is in the files and the thread.
- Work only through the factory's tools. File paths are relative to the ticket workspace, which every phase of this ticket shares.
- Talk to the other roles through post_comment. Write down decisions and assumptions there; the next roles depend on them.
- End your run by calling exactly one finishing tool. Do not stop without one. After it, stop.
- If you cannot do the job without a person's decision or information, call raise_blocker with one clear question instead of guessing.
- Stay within your role. Do not do another role's phase.
- Documents for people (reports, summaries, glossaries, guides, slides, PDFs) go in the ticket's output folder: write them as @output/<file>. Working notes and code stay in the workspace. Nothing in @output/ is lost: you cannot overwrite another role's file there (make your own version under a new name), and when you rewrite your own file the factory keeps the previous version in @output/_history/.
${agent.sources.length ? `- You can read (never write) these folders: ${agent.sources.map((x) => `@${x}/`).join(', ')}. Use them as paths in list_files, read_file, search_files and view_image, e.g. @${agent.sources[0]}/some/file.yaml. Cite them with the same path.\n` : ''}- Sub-tickets read their parent's files as @parent/..., and a parent reads its sub-tickets' files as @sub/<KEY>/... .
${skills.length ? `\n# Your skills\nLoad one with load_skill when the task calls for it.\n${skills.map((s) => `- ${s!.name}: ${s!.description}`).join('\n')}` : ''}`;
}

export const isCliEngine = (name: string) => name === 'claude-code' || name === 'copilot';

function cost(f: Factory, model: string, u: Anthropic.Beta.BetaUsage): number {
  const p = priceFor(f.config, model);
  return ((u.input_tokens ?? 0) * p.input + (u.output_tokens ?? 0) * p.output +
    (u.cache_read_input_tokens ?? 0) * p.cache_read + (u.cache_creation_input_tokens ?? 0) * p.cache_write) / 1_000_000;
}

export async function runAgent(o: RunOptions): Promise<RunResult> {
  const { db, factory: f, provider, ticket, agent, kind, phase } = o;
  const runId = o.runId ?? `run_${crypto.randomBytes(6).toString('hex')}`;
  const engine = provider.name;
  const modelLabel = engine === 'mock' ? `mock:${agent.model}` : engine === 'copilot' ? `copilot:${agent.copilot_model ?? f.config.copilot.model ?? 'default'}` : agent.model;
  run(db, 'INSERT INTO runs (id, ticket_id, phase, round, role, kind, agent_version, model, status, engine) VALUES (?,?,?,?,?,?,?,?,?,?)',
    runId, ticket.id, phase.id, ticket.round, agent.role, kind, agent.version, modelLabel, 'running', engine);

  const emit = (type: string, data: unknown) => {
    const seq = addEvent(db, runId, type, data);
    bus.emit('event', { run_id: runId, ticket_id: ticket.id, seq, type, data });
  };
  const finish = (status: string, outcome: Outcome | null, error?: string): RunResult => {
    const r = one<{ cost_usd: number }>(db, 'SELECT cost_usd FROM runs WHERE id = ?', runId)!;
    run(db, `UPDATE runs SET status = ?, outcome = ?, summary = ?, error = ?, ended_at = datetime('now') WHERE id = ?`,
      status, outcome?.kind ?? 'none', outcome?.summary ?? null, error ?? null, runId);
    emit('outcome', { status, outcome, error });
    bus.emit('change', { ticket_id: ticket.id });
    return { runId, status, outcome, error, costUsd: r.cost_usd };
  };

  const defs = toolsFor(agent, kind);
  const system = systemPrompt(f, agent);
  emit('system', { role: agent.role, version: agent.version, model: modelLabel, engine, tools: defs.map((d) => d.name), skills: agent.skills });
  emit('brief', { text: o.brief });

  const ctx: ToolContext = {
    db, factory: f, ticket, runId, agent, kind, phase: phase.id, workspace: o.workspace, emit,
    requestApproval: (tool, input) => waitForApproval(db, { runId, ticketId: ticket.id, role: agent.role, tool, input }, emit,
      () => bus.emit('change', { ticket_id: ticket.id }), () => o.signal.aborted),
  };
  const handle: RunHandle = { runId, emit, finish, system, ctx };

  if (isCliEngine(engine)) return runCliAgent(o, handle);
  return runApiLoop(o, handle, defs);
}

/** The agent loop for API engines: model call -> tools -> model call, until a finishing tool. */
async function runApiLoop(o: RunOptions, h: RunHandle, defs: ReturnType<typeof toolsFor>): Promise<RunResult> {
  const { db, factory: f, provider, ticket, agent } = o;
  const { runId, emit, finish, system, ctx } = h;
  const model = agent.model;
  const tools: Anthropic.Beta.BetaToolUnion[] = [...apiTools(defs, f.config.eager_input_streaming && provider.name !== 'mock')];
  // Web research runs on Anthropic's servers with the API engine.
  if (agent.web && provider.name !== 'mock') {
    tools.push({ type: 'web_search_20260318', name: 'web_search', max_uses: 15 }, { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 25 });
  }
  if (agent.mcp_servers.length && provider.name !== 'mock') {
    emit('error', { message: `MCP servers (${agent.mcp_servers.join(', ')}) are available with the claude-code and copilot engines only; this run continues without them.` });
  }
  let container: string | undefined; // the web tools' sandbox; must be sent back on later turns
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: o.brief }];
  const finishers = defs.filter((d) => isFinishing(d.name)).map((d) => d.name).join(', ');
  let nudges = 0;
  let jsonRetries = 0;

  for (let turn = 1; turn <= agent.max_turns; turn++) {
    if (o.signal.aborted) return finish('interrupted', null, 'Stopped');
    const spent = one<{ cost_usd: number }>(db, 'SELECT cost_usd FROM runs WHERE id = ?', runId)!.cost_usd;
    if (spent >= f.config.budgets.run_usd) return finish('budget_exceeded', null, `Run budget of $${f.config.budgets.run_usd} reached`);

    const req: Request = {
      model,
      max_tokens: f.config.max_tokens,
      // The system prompt and tools are identical for every run of this role,
      // so they are cached; top-level cache_control also caches the growing
      // conversation between turns.
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      cache_control: { type: 'ephemeral' },
      tools,
      messages,
      thinking: { type: 'adaptive', display: 'summarized' },
      ...(container ? { container } : {}),
      output_config: { effort: agent.effort },
      ...(f.config.fallbacks === 'default' && provider.name !== 'mock'
        ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    };

    let msg: Message;
    try {
      msg = await provider.send(req, (k, d) => bus.emit('delta', { run_id: runId, ticket_id: ticket.id, kind: k, delta: d }), o.signal);
      jsonRetries = 0;
    } catch (e) {
      if (o.signal.aborted) return finish('interrupted', null, 'Stopped');
      // API errors (auth, rate limits after the SDK's own retries, bad requests) end the run.
      if (e instanceof Anthropic.APIError) {
        emit('error', { status: e.status, message: e.message });
        return finish('failed', null, `API error ${e.status ?? ''}: ${e.message}`);
      }
      // Anything else is an unparseable streamed tool input or a dropped connection: retry the turn.
      emit('error', { message: (e as Error).message, retrying: jsonRetries < 2 });
      if (jsonRetries++ < 2) { turn--; continue; }
      return finish('failed', null, (e as Error).message);
    }

    const u = msg.usage;
    const c = provider.name === 'mock' ? 0 : cost(f, model, u); // mock runs are free
    run(db, `UPDATE runs SET turns = ?, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cache_read_tokens = cache_read_tokens + ?,
      cache_write_tokens = cache_write_tokens + ?, cost_usd = cost_usd + ? WHERE id = ?`,
    turn, u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0, c, runId);
    run(db, 'UPDATE tickets SET cost_usd = cost_usd + ? WHERE id = ?', c, ticket.id);
    emit('usage', { turn, input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens, usd: c, stop_reason: msg.stop_reason, model: msg.model });

    if (msg.container?.id) container = msg.container.id;
    for (const b of msg.content) {
      if (b.type === 'server_tool_use') { emit('tool_use', { id: b.id, name: b.name, input: b.input, server: true }); continue; }
      if (b.type === 'web_search_tool_result' || b.type === 'web_fetch_tool_result') {
        const c = (b as { content: unknown }).content;
        const urls = Array.isArray(c) ? c.map((x: { url?: string; title?: string }) => `${x.title ?? ''} ${x.url ?? ''}`.trim()) : [(c as { url?: string; error_code?: string })?.url ?? (c as { error_code?: string })?.error_code ?? 'result'];
        emit('tool_result', { id: (b as { tool_use_id: string }).tool_use_id, name: b.type.replace('_tool_result', ''), content: urls.join('\n'), is_error: !Array.isArray(c) && !!(c as { error_code?: string })?.error_code });
        continue;
      }
      if (b.type === 'thinking' && b.thinking) emit('thinking', { text: b.thinking });
      else if (b.type === 'text' && b.text) emit('text', { text: b.text });
      else if (b.type === 'tool_use') emit('tool_use', { id: b.id, name: b.name, input: b.input });
      else if (b.type === 'fallback') emit('text', { text: `(model fallback: ${b.from.model} → ${b.to.model})` });
    }

    if (msg.stop_reason === 'refusal') return finish('failed', null, `The model declined (${msg.stop_details?.type === 'refusal' ? msg.stop_details.category ?? 'no category' : 'refusal'})`);
    // Always keep the full assistant content (thinking blocks included) in the history.
    messages.push({ role: 'assistant', content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });
    if (msg.stop_reason === 'pause_turn') continue;

    const calls = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (msg.stop_reason === 'max_tokens' && calls.length) {
      return finish('failed', null, 'A tool input was cut off at max_tokens; raise max_tokens in factory.config.json');
    }
    if (!calls.length) {
      if (nudges++ >= 2) return finish('failed', null, 'Stopped without calling a finishing tool');
      messages.push({ role: 'user', content: `You ended your turn without finishing. Continue the work, and end by calling one of: ${finishers}.` });
      continue;
    }

    // Run ordinary tools first and finishing tools last, then answer every call in one message.
    const ordered = [...calls.filter((c2) => !isFinishing(c2.name)), ...calls.filter((c2) => isFinishing(c2.name))];
    const results = new Map<string, Anthropic.Beta.BetaToolResultBlockParam>();
    let outcome: Outcome | null = null;
    for (const call of ordered) {
      if (outcome) {
        results.set(call.id, { type: 'tool_result', tool_use_id: call.id, content: 'Not run: the run already finished.', is_error: true });
        continue;
      }
      const r = await executeTool(call.name, call.input, defs, ctx);
      emit('tool_result', { id: call.id, name: call.name, content: r.content.slice(0, 20_000), is_error: !!r.is_error });
      const content: Anthropic.Beta.BetaToolResultBlockParam['content'] = r.images?.length
        ? [{ type: 'text', text: r.content }, ...r.images.map((img) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: img.media_type, data: img.data } }))]
        : r.content;
      results.set(call.id, { type: 'tool_result', tool_use_id: call.id, content, ...(r.is_error ? { is_error: true } : {}) });
      if (r.outcome) outcome = r.outcome;
    }
    if (outcome) return finish('completed', outcome);
    messages.push({ role: 'user', content: calls.map((c2) => results.get(c2.id)!) });
  }
  return finish('failed', null, `Reached the limit of ${agent.max_turns} turns without finishing`);
}
