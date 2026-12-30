// Loads everything that defines the factory from plain files, the local
// equivalent of Managed Agents' stored agent configs:
//   factory.config.json        provider, defaults, concurrency, prices, budgets
//   agents/<role>/agent.md     one role: frontmatter settings + system prompt
//   skills/<name>/SKILL.md     instructions an agent loads only when needed
//   pipelines/<name>.json      the production line: phases, workers, reviewers
// A role's "version" is a hash of its agent.md, so every run records exactly
// which instructions it ran with.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ROOT = process.env.FACTORY_ROOT ? path.resolve(process.env.FACTORY_ROOT) : process.cwd();

export type Permission = 'allow' | 'ask' | 'deny';

export interface Prices { input: number; output: number; cache_read: number; cache_write: number } // USD per million tokens

export interface FactoryConfig {
  /**
   * Which engine runs the agents:
   *   claude-code - Claude Code's CLI (`claude -p`), with your existing Claude Code login
   *   copilot     - GitHub Copilot's CLI (`copilot -p`), with your existing Copilot login
   *   anthropic   - the Claude API directly (needs API access)
   *   mock        - scripted fake agents, free and offline
   */
  provider: 'claude-code' | 'copilot' | 'anthropic' | 'mock';
  claude_code: { command: string; extra_args: string[]; use_api_key: boolean };
  copilot: { command: string; model: string | null; extra_args: string[] };
  /**
   * Read-only folders agents may read (local git checkouts, exported docs), by name.
   * A role lists the names it may use in agent.md (sources: [repos]); agents read them as @name/path.
   */
  sources: Record<string, string>;
  /** A CLI run that takes longer than this is stopped. */
  run_timeout_minutes: number;
  default_model: string;
  default_effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  max_tokens: number;
  /** Server-side refusal fallbacks (Claude API only; turn off behind gateways, Bedrock, Vertex, Foundry). */
  fallbacks: 'default' | 'off';
  /** Stream large tool inputs as they are generated (turn off if a gateway rejects the field). */
  eager_input_streaming: boolean;
  /** Optional base URL for a company gateway that speaks the Anthropic Messages API. */
  base_url?: string;
  max_parallel_runs: number;
  lease_seconds: number;
  data_dir: string;
  /** Documents for people (reports, slides, PDFs) go to <output_dir>/<ticket key>/. */
  output_dir: string;
  port: number;
  budgets: { run_usd: number; ticket_usd: number };
  default_permissions: Record<string, Permission>;
  /** Commands run_command may run without asking, as prefixes (e.g. "npm test"). */
  allowed_commands: string[];
  prices: Record<string, Prices>;
}

export interface AgentSpec {
  role: string;
  name: string;
  description: string;
  model: string;
  effort: FactoryConfig['default_effort'];
  max_turns: number;
  concurrency: number;
  tools: string[];
  skills: string[];
  permissions: Record<string, Permission>;
  /** Model name to ask Copilot for (Copilot's names differ from the API's); falls back to config.copilot.model. */
  copilot_model: string | null;
  /** External MCP servers this role may use (names from mcp-servers.json), e.g. confluence. */
  mcp_servers: string[];
  /** Web search and web fetch. */
  web: boolean;
  /** Read-only folders from config.sources this role may read as @name/... */
  sources: string[];
  system: string;
  version: string;
  file: string;
}

export interface SkillSpec { name: string; description: string; body: string; dir: string }

export interface PhaseSpec {
  id: string;
  title: string;
  /** The worker; for a "check" phase, the checker. */
  role: string;
  goal: string;
  /**
   * work  (default): the role does the work; an optional reviewer checks it.
   * check: the role only checks the result so far (approve / request changes);
   *        on request changes the ticket goes back to the `on_fail` phase.
   */
  kind?: 'work' | 'check';
  review?: { role: string; max_rounds: number; focus?: string };
  /** check phases: where failed work goes back to, and how many failures before a person decides. */
  on_fail?: string;
  max_rounds?: number;
  focus?: string;
  human_gate?: boolean;
  /** Run this phase only when the ticket asks for at least one of these outputs (ids from the pipeline's outputs). */
  when_outputs?: string[];
}

/** A deliverable a requester can tick when creating a ticket (e.g. "Short summary", "Slides (PowerPoint)"). */
export interface OutputOption { id: string; label: string; description?: string; default?: boolean }

export interface PipelineSpec { id: string; title: string; description: string; outputs?: OutputOption[]; phases: PhaseSpec[] }

const DEFAULTS: FactoryConfig = {
  provider: 'claude-code',
  claude_code: { command: 'claude', extra_args: [], use_api_key: false },
  copilot: { command: 'copilot', model: null, extra_args: [] },
  run_timeout_minutes: 30,
  sources: {},
  default_model: 'claude-opus-5-5',
  default_effort: 'high',
  max_tokens: 32000,
  fallbacks: 'default',
  eager_input_streaming: true,
  max_parallel_runs: 4,
  lease_seconds: 120,
  data_dir: 'data',
  output_dir: 'output',
  port: 8700,
  budgets: { run_usd: 3, ticket_usd: 15 },
  default_permissions: {},
  allowed_commands: [],
  prices: {},
};

// ---- a very small YAML-ish frontmatter parser ------------------------------
// Supports: `key: value`, `key: [a, b]`, block lists (`- item`), and one level
// of nested maps (indented `sub: value`). Enough for agent and skill headers.
function scalar(v: string): unknown {
  const s = v.trim();
  if (s === '') return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('[') && s.endsWith(']')) return s.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean).map((x) => String(scalar(x)));
  return s.replace(/^["'](.*)["']$/, '$1');
}

export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, unknown> = {};
  let current: string | null = null;
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indented = /^\s+/.test(raw);
    const line = raw.trim();
    if (indented && current) {
      if (line.startsWith('- ')) {
        const arr = Array.isArray(data[current]) ? (data[current] as unknown[]) : [];
        arr.push(scalar(line.slice(2)));
        data[current] = arr;
      } else {
        const i = line.indexOf(':');
        if (i > 0) {
          const obj = (typeof data[current] === 'object' && !Array.isArray(data[current]) && data[current]) ? data[current] as Record<string, unknown> : {};
          obj[line.slice(0, i).trim()] = scalar(line.slice(i + 1));
          data[current] = obj;
        }
      }
      continue;
    }
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1);
    current = key;
    data[key] = value.trim() === '' ? undefined : scalar(value);
  }
  return { data, body: m[2].trim() };
}

// ---- loaders ---------------------------------------------------------------
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);

export function loadConfig(): FactoryConfig {
  const file = path.join(ROOT, 'factory.config.json');
  const fromFile = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const cfg: FactoryConfig = {
    ...DEFAULTS, ...fromFile,
    budgets: { ...DEFAULTS.budgets, ...fromFile.budgets },
    claude_code: { ...DEFAULTS.claude_code, ...fromFile.claude_code },
    copilot: { ...DEFAULTS.copilot, ...fromFile.copilot },
  };
  const envProvider = process.env.FACTORY_PROVIDER;
  if (envProvider === 'mock' || envProvider === 'anthropic' || envProvider === 'claude-code' || envProvider === 'copilot') cfg.provider = envProvider;
  if (process.env.FACTORY_CLAUDE_COMMAND) cfg.claude_code.command = process.env.FACTORY_CLAUDE_COMMAND;
  if (process.env.FACTORY_COPILOT_COMMAND) cfg.copilot.command = process.env.FACTORY_COPILOT_COMMAND;
  if (process.env.FACTORY_PORT) cfg.port = Number(process.env.FACTORY_PORT);
  if (process.env.FACTORY_DATA_DIR) cfg.data_dir = process.env.FACTORY_DATA_DIR;
  cfg.data_dir = path.resolve(ROOT, cfg.data_dir);
  if (process.env.FACTORY_OUTPUT_DIR) cfg.output_dir = process.env.FACTORY_OUTPUT_DIR;
  cfg.output_dir = path.resolve(ROOT, cfg.output_dir.replace(/^~(?=\/)/, process.env.HOME ?? '~'));
  if (process.env.FACTORY_SOURCES) cfg.sources = { ...cfg.sources, ...JSON.parse(process.env.FACTORY_SOURCES) };
  cfg.sources = { ...cfg.sources };
  for (const [k, v] of Object.entries(cfg.sources)) {
    if (k.startsWith('_')) { delete cfg.sources[k]; continue; }
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(k) || k === 'parent' || k === 'sub' || k === 'output') throw new Error(`factory.config.json sources: invalid name "${k}"`);
    cfg.sources[k] = path.resolve(ROOT, v.replace(/^~(?=\/)/, process.env.HOME ?? '~'));
  }
  return cfg;
}

export function loadAgents(cfg: FactoryConfig): Map<string, AgentSpec> {
  const dir = path.join(ROOT, 'agents');
  const out = new Map<string, AgentSpec>();
  if (!fs.existsSync(dir)) return out;
  for (const role of fs.readdirSync(dir)) {
    const file = path.join(dir, role, 'agent.md');
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const { data, body } = parseFrontmatter(text);
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').map((x) => x.trim()) : []);
    out.set(role, {
      role,
      name: String(data.name ?? role),
      description: String(data.description ?? ''),
      model: String(data.model ?? cfg.default_model),
      effort: (data.effort as AgentSpec['effort']) ?? cfg.default_effort,
      max_turns: Number(data.max_turns ?? 30),
      concurrency: Number(data.concurrency ?? 1),
      tools: list(data.tools),
      skills: list(data.skills),
      permissions: { ...cfg.default_permissions, ...((data.permissions as Record<string, Permission>) ?? {}) },
      copilot_model: data.copilot_model ? String(data.copilot_model) : null,
      mcp_servers: list(data.mcp_servers),
      web: data.web === true,
      sources: list(data.sources),
      system: body,
      version: hash(text),
      file: path.relative(ROOT, file),
    });
  }
  return out;
}

export function loadSkills(): Map<string, SkillSpec> {
  const dir = path.join(ROOT, 'skills');
  const out = new Map<string, SkillSpec>();
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const { data, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    out.set(name, { name: String(data.name ?? name), description: String(data.description ?? ''), body, dir: path.join(dir, name) });
  }
  return out;
}

/** Check a pipeline and return it cleaned up; throws a readable error for the first problem. */
export function validatePipeline(raw: unknown, agents: Map<string, AgentSpec>): PipelineSpec {
  const p = raw as PipelineSpec;
  if (!p || typeof p !== 'object') throw new Error('Pipeline must be an object');
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(String(p.id ?? ''))) throw new Error('Pipeline id must be lowercase letters, digits, - or _ (max 41)');
  if (!String(p.title ?? '').trim()) throw new Error('Pipeline needs a title');
  if (!Array.isArray(p.phases) || !p.phases.length) throw new Error('Pipeline needs at least one phase');
  let outputs: OutputOption[] | undefined;
  if (Array.isArray(p.outputs) && p.outputs.length) {
    const seen = new Set<string>();
    outputs = p.outputs.map((o, i) => {
      if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(String(o?.id ?? ''))) throw new Error(`Output ${i + 1}: id must be lowercase letters, digits, - or _`);
      if (seen.has(o.id)) throw new Error(`Output "${o.id}" is listed twice`);
      seen.add(o.id);
      if (!String(o.label ?? '').trim()) throw new Error(`Output "${o.id}" needs a label`);
      return { id: o.id, label: o.label.trim(), ...(o.description?.trim() ? { description: o.description.trim() } : {}), ...(o.default ? { default: true } : {}) };
    });
  }
  const ids = new Set<string>();
  const phases = p.phases.map((ph, i) => {
    const where = `Phase ${i + 1}${ph?.id ? ` (${ph.id})` : ''}`;
    if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(String(ph?.id ?? ''))) throw new Error(`${where}: id must be lowercase letters, digits, - or _`);
    if (ids.has(ph.id)) throw new Error(`${where}: id is used twice`);
    ids.add(ph.id);
    if (!String(ph.title ?? '').trim()) throw new Error(`${where}: needs a title`);
    if (!String(ph.goal ?? '').trim()) throw new Error(`${where}: needs a goal`);
    if (!agents.has(ph.role)) throw new Error(`${where}: unknown role "${ph.role}"`);
    const kind = ph.kind === 'check' ? 'check' : 'work';
    const clean: PhaseSpec = { id: ph.id, title: ph.title.trim(), role: ph.role, goal: ph.goal.trim(), ...(kind === 'check' ? { kind } : {}) };
    if (kind === 'work' && ph.review?.role) {
      if (!agents.has(ph.review.role)) throw new Error(`${where}: unknown reviewer role "${ph.review.role}"`);
      if (ph.review.role === ph.role) throw new Error(`${where}: a role cannot review its own work`);
      const rounds = Number(ph.review.max_rounds ?? 2);
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error(`${where}: review rounds must be 1-10`);
      clean.review = { role: ph.review.role, max_rounds: rounds, ...(ph.review.focus?.trim() ? { focus: ph.review.focus.trim() } : {}) };
    }
    if (kind === 'check') {
      if (!ph.on_fail || !ids.has(ph.on_fail) || ph.on_fail === ph.id) throw new Error(`${where}: a check phase must send failures back to an earlier phase`);
      const rounds = Number(ph.max_rounds ?? 2);
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error(`${where}: max rounds must be 1-10`);
      clean.on_fail = ph.on_fail;
      clean.max_rounds = rounds;
      if (ph.focus?.trim()) clean.focus = ph.focus.trim();
    }
    if (ph.human_gate) clean.human_gate = true;
    if (Array.isArray(ph.when_outputs) && ph.when_outputs.length) {
      const unknown = ph.when_outputs.filter((x) => !outputs?.some((o) => o.id === x));
      if (unknown.length) throw new Error(`${where}: "runs only for" names outputs the pipeline does not offer: ${unknown.join(', ')}`);
      clean.when_outputs = [...new Set(ph.when_outputs)];
    }
    return clean;
  });
  return { id: p.id, title: p.title.trim(), description: String(p.description ?? '').trim(), ...(outputs ? { outputs } : {}), phases };
}

export function loadPipelines(agents: Map<string, AgentSpec>): Map<string, PipelineSpec> {
  const dir = path.join(ROOT, 'pipelines');
  const out = new Map<string, PipelineSpec>();
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    raw.id = raw.id || f.replace(/\.json$/, '');
    try { out.set(raw.id, validatePipeline(raw, agents)); } catch (e) { throw new Error(`pipelines/${f}: ${(e as Error).message}`); }
  }
  return out;
}

export function savePipeline(p: PipelineSpec) {
  const dir = path.join(ROOT, 'pipelines');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${p.id}.json`), JSON.stringify(p, null, 2) + '\n');
}

export function deletePipelineFile(id: string) {
  const f = path.join(ROOT, 'pipelines', `${id}.json`);
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

// ---- external MCP servers (Confluence, Jira, ...) ------------------------------
// mcp-servers.json (not committed; copy mcp-servers.example.json). Values like
// "${CONFLUENCE_API_TOKEN}" are filled in from the environment or a .env file.
export interface McpServerSpec {
  type?: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Tool names agents may call without asking; ["*"] for all. Prefer read-only tools. */
  allow?: string[];
}

export function loadMcpServers(): Map<string, McpServerSpec> {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const file = path.join(ROOT, 'mcp-servers.json');
  const out = new Map<string, McpServerSpec>();
  if (!fs.existsSync(file)) return out;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, McpServerSpec>;
  for (const [name, spec] of Object.entries(raw)) {
    if (name.startsWith('_')) continue;
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || name === 'factory') throw new Error(`mcp-servers.json: invalid server name "${name}"`);
    out.set(name, spec);
  }
  return out;
}

/** Replace ${VAR} with environment values; returns the names that are missing. */
export function resolveSecrets<T>(value: T, missing: Set<string>): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => { if (process.env[k] == null) missing.add(k); return process.env[k] ?? ''; });
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

export interface Factory {
  config: FactoryConfig;
  agents: Map<string, AgentSpec>;
  skills: Map<string, SkillSpec>;
  pipelines: Map<string, PipelineSpec>;
  mcpServers: Map<string, McpServerSpec>;
}

export function loadFactory(): Factory {
  const config = loadConfig();
  const agents = loadAgents(config);
  return { config, agents, skills: loadSkills(), pipelines: loadPipelines(agents), mcpServers: loadMcpServers() };
}

export function priceFor(cfg: FactoryConfig, model: string): Prices {
  return cfg.prices[model] ?? cfg.prices.default ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 };
}
