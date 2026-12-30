// The tracking database (the "Jira"): tickets, phase history, comments,
// agent runs, every event inside a run, artifacts and approvals.
// SQLite via Node's built-in node:sqlite, so there is nothing to install.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export type DB = DatabaseSync;

export function openDb(dataDir: string): DB {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'factory.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(`
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY,
  key TEXT UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  acceptance TEXT,                    -- acceptance criteria written by the requester
  pipeline TEXT NOT NULL,
  phase_index INTEGER NOT NULL DEFAULT 0,
  -- queued: waiting for the phase's worker      in_review: waiting for the reviewer
  -- changes_requested: back to the worker       awaiting_human: a person must decide
  -- working / reviewing: an agent holds the lease   done / cancelled
  status TEXT NOT NULL DEFAULT 'queued',
  round INTEGER NOT NULL DEFAULT 1,   -- review round within the current phase
  priority INTEGER NOT NULL DEFAULT 2,-- 1 high, 2 normal, 3 low
  human_reason TEXT,
  human_kind TEXT,                    -- gate | blocker | failure | rounds | budget
  resume_status TEXT,                 -- where the ticket goes back to when a person resumes it
  lease_owner TEXT,                   -- run id holding the ticket (the semaphore slot)
  lease_expires_at TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS tickets_status ON tickets(status, priority, id);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author TEXT NOT NULL,               -- a role name, or "human"
  run_id TEXT,
  phase TEXT,
  kind TEXT NOT NULL DEFAULT 'comment', -- comment | submission | approval | changes | blocker | human_decision | system
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,
  round INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- work | review
  agent_version TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,               -- running | waiting_approval | completed | failed | budget_exceeded | interrupted
  outcome TEXT,                       -- submitted | approved | changes_requested | blocked | none
  outcome_json TEXT,                  -- set by the finishing tool (also from a CLI engine's tool server)
  engine TEXT,                        -- anthropic | mock | claude-code | copilot
  summary TEXT,
  error TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_ticket ON runs(ticket_id, started_at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,                 -- system | brief | thinking | text | tool_use | tool_result | approval | usage | error | outcome
  data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);

CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  run_id TEXT,
  role TEXT,
  phase TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ticket_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
`);
  // upgrade databases created by earlier versions
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols('runs').includes('outcome_json')) db.exec('ALTER TABLE runs ADD COLUMN outcome_json TEXT');
  if (!cols('runs').includes('engine')) db.exec('ALTER TABLE runs ADD COLUMN engine TEXT');
  // Business context written by the investigator, and the pipeline version the ticket started with.
  if (!cols('tickets').includes('parent_id')) db.exec('ALTER TABLE tickets ADD COLUMN parent_id INTEGER REFERENCES tickets(id)');
  // outputs: JSON list of the deliverables the requester ticked (ids from the pipeline's outputs).
  for (const c of ['refined_request', 'context', 'refined_acceptance', 'pipeline_snapshot', 'outputs', 'output_notes']) {
    if (!cols('tickets').includes(c)) db.exec(`ALTER TABLE tickets ADD COLUMN ${c} TEXT`);
  }
  return db;
}

/** Append an event to a run. The sequence number is computed in SQL so two processes can write safely. */
export function addEvent(db: DB, runId: string, type: string, data: unknown): number {
  const r = db.prepare(`INSERT INTO events (run_id, seq, type, data) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE run_id = ?), ?, ?) RETURNING seq`)
    .get(runId, runId, type, JSON.stringify(data)) as { seq: number };
  return r.seq;
}

export const one = <T = Record<string, unknown>>(db: DB, sql: string, ...p: unknown[]) =>
  (db.prepare(sql).get(...(p as never[])) as T | undefined) ?? null;
export const all = <T = Record<string, unknown>>(db: DB, sql: string, ...p: unknown[]) =>
  db.prepare(sql).all(...(p as never[])) as T[];
export const run = (db: DB, sql: string, ...p: unknown[]) => db.prepare(sql).run(...(p as never[]));

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export interface Ticket {
  id: number; key: string; title: string; description: string; acceptance: string | null;
  pipeline: string; phase_index: number; status: string; round: number; priority: number;
  human_reason: string | null; human_kind: string | null; resume_status: string | null; lease_owner: string | null; lease_expires_at: string | null;
  cost_usd: number; created_at: string; updated_at: string;
  refined_request: string | null; context: string | null; refined_acceptance: string | null; pipeline_snapshot: string | null;
  parent_id: number | null;
  outputs: string | null; output_notes: string | null;
}

export interface RunRow {
  id: string; ticket_id: number; phase: string; round: number; role: string; kind: 'work' | 'review';
  agent_version: string; model: string; status: string; outcome: string | null; summary: string | null;
  error: string | null; turns: number; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_write_tokens: number; cost_usd: number; started_at: string; ended_at: string | null;
}
