// The dispatcher: the factory's semaphore and production line.
//
// Every tick it looks for tickets that are ready for their next step and
// starts an agent run for each one, as long as:
//   - fewer than max_parallel_runs agents are running in total, and
//   - the role needed has a free slot (agent.md `concurrency`: the semaphore)
// A ticket is claimed with a lease (lease_owner / lease_expires_at), so two
// runs can never work on the same ticket. Running agents renew the lease; if
// the process dies, the lease expires and the ticket goes back in the queue.
//
// The order of work is decided here, in code, never by an agent:
//   queued ──worker──▶ (submitted) ──▶ in_review ──reviewer──▶ approved ──▶ next phase (or done)
//      ▲                                     │
//      └──── changes_requested ◀── request_changes (round + 1, up to max_rounds, then a person)
//   any step can go to awaiting_human: blocker raised, run failed, rounds or budget exhausted,
//   or a phase with human_gate waiting for sign-off.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Factory, PhaseSpec, PipelineSpec } from './config.ts';
import { type DB, type Ticket, one, all, run, tx } from './db.ts';
import type { ModelProvider } from './provider.ts';
import { runAgent, bus, type RunResult } from './runner.ts';
import { ticketThread, ticketPipeline, ticketOutputs, outputDir } from './tools.ts';
import { ROOT } from './config.ts';

interface Active { runId: string; ticketId: number; role: string; controller: AbortController }

const READY = ['queued', 'changes_requested', 'in_review'];

export class Dispatcher {
  private active = new Map<string, Active>();
  private timer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  paused = false;
  readonly id = `dispatcher_${process.pid}`;

  private db: DB;
  private f: Factory;
  private provider: ModelProvider;

  constructor(db: DB, f: Factory, provider: ModelProvider) {
    this.db = db;
    this.f = f;
    this.provider = provider;
  }

  start(intervalMs = 1000) {
    this.recover();
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.heartbeat = setInterval(() => this.renewLeases(), (this.f.config.lease_seconds * 1000) / 3);
    this.tick();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const a of this.active.values()) a.controller.abort();
    while (this.active.size) await new Promise((r) => setTimeout(r, 50));
  }

  status() {
    const byRole: Record<string, number> = {};
    for (const a of this.active.values()) byRole[a.role] = (byRole[a.role] ?? 0) + 1;
    return { paused: this.paused, provider: this.provider.name, running: this.active.size, max_parallel_runs: this.f.config.max_parallel_runs, by_role: byRole,
      runs: [...this.active.values()].map((a) => ({ run_id: a.runId, ticket_id: a.ticketId, role: a.role })) };
  }

  workspaceFor(t: Ticket) {
    const dir = path.join(this.f.config.data_dir, 'workspaces', t.key);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** The ticket's own copy of its pipeline (taken when it was created), so edits don't move it mid-flight. */
  pipelineOf(t: Ticket): PipelineSpec {
    const p = ticketPipeline(this.f, t);
    if (!p) throw new Error(`Ticket ${t.key} uses unknown pipeline ${t.pipeline}`);
    return p;
  }

  /** Whether a phase runs for this ticket: phases tied to outputs run only when one of them was ticked. */
  phaseRuns(t: Ticket, ph: PhaseSpec): boolean {
    if (!ph.when_outputs?.length || t.outputs == null) return true;
    const chosen = ticketOutputs(this.f, t).map((o) => o.id);
    return ph.when_outputs.some((x) => chosen.includes(x));
  }

  /** The first phase at or after `from` that runs for this ticket, or -1. */
  private nextPhase(t: Ticket, p: PipelineSpec, from: number): number {
    for (let i = from; i < p.phases.length; i++) if (this.phaseRuns(t, p.phases[i])) return i;
    return -1;
  }

  /** Tickets whose lease expired while working (the process died): put them back where they were. */
  private recover() {
    const stale = all<Ticket>(this.db, "SELECT * FROM tickets WHERE status IN ('working','reviewing') AND (lease_expires_at IS NULL OR lease_expires_at < datetime('now') OR lease_owner IS NOT NULL)");
    for (const t of stale) {
      if (t.lease_owner && this.active.has(t.lease_owner)) continue;
      run(this.db, "UPDATE runs SET status = 'interrupted', ended_at = datetime('now'), error = 'Factory restarted during the run' WHERE id = ? AND status IN ('running','waiting_approval')", t.lease_owner);
      run(this.db, "UPDATE approvals SET status = 'denied', note = 'run interrupted', decided_at = datetime('now') WHERE run_id = ? AND status = 'pending'", t.lease_owner);
      const back = t.status === 'reviewing' ? 'in_review' : t.round > 1 ? 'changes_requested' : 'queued';
      run(this.db, "UPDATE tickets SET status = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now') WHERE id = ?", back, t.id);
      this.system(t.id, `Run ${t.lease_owner ?? ''} was interrupted (the factory stopped). The ticket went back to "${back}".`);
    }
  }

  private renewLeases() {
    for (const a of this.active.values()) {
      run(this.db, "UPDATE tickets SET lease_expires_at = datetime('now', ?) WHERE id = ? AND lease_owner = ?", `+${this.f.config.lease_seconds} seconds`, a.ticketId, a.runId);
    }
  }

  private system(ticketId: number, body: string) {
    run(this.db, "INSERT INTO comments (ticket_id, author, kind, body) VALUES (?, 'factory', 'system', ?)", ticketId, body);
  }

  /** Free slots for a role: its agent.md concurrency minus its running agents. */
  private freeSlots(role: string) {
    const limit = this.f.agents.get(role)?.concurrency ?? 1;
    let used = 0;
    for (const a of this.active.values()) if (a.role === role) used++;
    return limit - used;
  }

  private openChildren(ticketId: number) {
    return one<{ n: number }>(this.db, "SELECT COUNT(*) n FROM tickets WHERE parent_id = ? AND status NOT IN ('done','cancelled')", ticketId)!.n;
  }

  tick() {
    if (this.paused) return;
    // Parents waiting for their sub-tickets continue once every one is done.
    for (const t of all<Ticket>(this.db, "SELECT * FROM tickets WHERE status = 'waiting_children'")) {
      if (!this.openChildren(t.id)) {
        this.system(t.id, 'All sub-tickets are finished. Continuing.');
        this.advance(t);
      }
    }
    const candidates = all<Ticket>(this.db, `SELECT * FROM tickets WHERE status IN (${READY.map(() => '?').join(',')}) AND lease_owner IS NULL ORDER BY priority, id`, ...READY);
    for (const t of candidates) {
      if (this.active.size >= this.f.config.max_parallel_runs) return;
      let p: PipelineSpec;
      try { p = this.pipelineOf(t); } catch (e) { this.toHuman(t, 'failure', (e as Error).message, t.status); continue; }
      const phase = p.phases[t.phase_index];
      if (!phase) { this.toHuman(t, 'failure', `Phase ${t.phase_index} does not exist in pipeline ${p.id}`, t.status); continue; }
      const kind = t.status === 'in_review' ? 'review' : 'work';
      // A check phase has no worker: its role reviews the result so far.
      const role = kind === 'review' ? (phase.kind === 'check' ? phase.role : phase.review?.role) : phase.role;
      if (kind === 'work' && phase.kind === 'check') { run(this.db, "UPDATE tickets SET status = 'in_review' WHERE id = ?", t.id); continue; }
      if (!role) { this.advance(t); continue; } // in_review but the phase has no reviewer (pipeline edited)
      if (this.freeSlots(role) <= 0) continue; // the semaphore: wait for a slot
      if (t.cost_usd >= this.f.config.budgets.ticket_usd) {
        this.toHuman(t, 'budget', `The ticket reached its budget of $${this.f.config.budgets.ticket_usd}. Raise budgets.ticket_usd or decide by hand.`, t.status);
        continue;
      }
      this.launch(t, p, phase, kind, role);
    }
  }

  private launch(t: Ticket, p: PipelineSpec, phase: PhaseSpec, kind: 'work' | 'review', role: string) {
    const agent = this.f.agents.get(role)!;
    const runId = `run_${crypto.randomBytes(6).toString('hex')}`;
    const claimed = tx(this.db, () => run(this.db,
      `UPDATE tickets SET status = ?, lease_owner = ?, lease_expires_at = datetime('now', ?), updated_at = datetime('now') WHERE id = ? AND status = ? AND lease_owner IS NULL`,
      kind === 'review' ? 'reviewing' : 'working', runId, `+${this.f.config.lease_seconds} seconds`, t.id, t.status).changes);
    if (!claimed) return; // someone else took it
    const controller = new AbortController();
    this.active.set(runId, { runId, ticketId: t.id, role, controller });
    bus.emit('change', { ticket_id: t.id });
    const fresh = one<Ticket>(this.db, 'SELECT * FROM tickets WHERE id = ?', t.id)!;
    runAgent({
      db: this.db, factory: this.f, provider: this.provider, ticket: fresh, phase, agent, kind,
      workspace: this.workspaceFor(fresh), brief: this.brief(fresh, p, phase, kind), signal: controller.signal, runId,
    })
      .then((r) => this.onDone(t.id, phase, kind, r))
      .catch((e) => this.onDone(t.id, phase, kind, { runId, status: 'failed', outcome: null, error: (e as Error).stack ?? String(e), costUsd: 0 }))
      .finally(() => { this.active.delete(runId); bus.emit('change', { ticket_id: t.id }); });
  }

  /** The brief each run starts from. Everything else the agent reads itself with tools. */
  brief(t: Ticket, p: PipelineSpec, phase: PhaseSpec, kind: 'work' | 'review'): string {
    const latest = (where: string, ...args: unknown[]) => one<{ author: string; phase: string | null; kind: string; body: string }>(this.db,
      `SELECT author, phase, kind, body FROM comments WHERE ticket_id = ? AND ${where} ORDER BY id DESC LIMIT 1`, t.id, ...args);
    const check = phase.kind === 'check';
    const lines = [
      `Ticket: ${t.key} ${t.title}`,
      `Phase: ${phase.id}`,
      `Round: ${t.round}`,
      kind === 'work' ? `Your job: do the work of the "${phase.title}" phase`
        : check ? `Your job: review the result so far against the business need ("${phase.title}" phase)`
          : `Your job: review the work of ${phase.role} in the "${phase.title}" phase`,
      '',
      `Phase goal: ${phase.goal}`,
    ];
    const focus = check ? phase.focus : kind === 'review' ? phase.review?.focus : undefined;
    if (focus) lines.push(`Review focus: ${focus}`);
    if (t.refined_request) {
      lines.push('', 'Refined request, agreed with the requester in discovery:', t.refined_request.slice(0, 2500),
        'The full business context is in get_ticket and in context.md. Work from it, not only from the technical wording.');
    }

    const outs = ticketOutputs(this.f, t);
    if (outs.length || t.output_notes) {
      const dir = path.relative(ROOT, outputDir(this.f, t.key)) || outputDir(this.f, t.key);
      lines.push('', `Outputs requested on this ticket: ${outs.map((o) => `${o.label} (${o.id})`).join(', ') || 'none ticked'}.`,
        ...(t.output_notes ? [`Notes for the outputs (audience, tone, length): ${t.output_notes}`] : []),
        `Output folder: @output/ (${dir}/ on disk). Documents for people go there.${phase.when_outputs?.length ? ` This phase is responsible for: ${phase.when_outputs.filter((x) => outs.some((o) => o.id === x)).join(', ')}.` : ''}`);
    }

    if (kind === 'review' && !check) {
      const sub = latest('phase = ? AND kind = ?', phase.id, 'submission');
      lines.push('', `What ${phase.role} submitted:`, sub?.body ?? '(no submission found; check the thread)');
      lines.push('', `Review round ${t.round} of at most ${phase.review?.max_rounds ?? 1}. Approve if the work meets the goal and the acceptance criteria; otherwise request changes with specific issues.`);
    } else if (check) {
      const done = p.phases.slice(0, t.phase_index).map((ph) => {
        const sub = latest('phase = ? AND kind = ?', ph.id, 'submission');
        return `- ${ph.title} (${ph.role}): ${sub ? sub.body.split('\n')[0].slice(0, 300) : 'no submission'}`;
      });
      const fails = one<{ n: number }>(this.db, "SELECT COUNT(*) n FROM comments WHERE ticket_id = ? AND phase = ? AND kind = 'changes'", t.id, phase.id)!.n;
      lines.push('', 'What the team delivered:', ...done);
      lines.push('', `Check ${fails + 1} of at most ${phase.max_rounds ?? 2}. Approve only if the result serves the original request and the business context. If not, request changes: the work goes back to "${p.phases.find((x) => x.id === phase.on_fail)?.title ?? phase.on_fail}" with your issues.`);
    } else if (t.round > 1) {
      const ch = latest("kind = 'changes'");
      if (ch) lines.push('', `This is round ${t.round}. ${ch.author}${ch.phase && ch.phase !== phase.id ? ` (in the ${ch.phase} phase)` : ''} asked for changes. Fix every blocking issue, then submit again:`, ch.body);
    }

    // The clarification loop: what this role asked the requester, and the answers.
    const q = latest('phase = ? AND kind = ?', phase.id, 'questions');
    if (kind === 'work' && q) {
      const a = latest("phase = ? AND kind = 'answers'", phase.id);
      let asked = q.body;
      try { asked = JSON.parse(q.body).text; } catch { /* plain text */ }
      lines.push('', 'You already asked the requester:', asked, '', a ? `Their answers:\n${a.body}` : 'They resumed the ticket without answering. Make reasonable assumptions and write them down.');
    }
    const human = all<{ body: string }>(this.db, "SELECT body FROM comments WHERE ticket_id = ? AND author = 'human' AND kind != 'answers' ORDER BY id DESC LIMIT 3", t.id).reverse();
    if (human.length) lines.push('', 'Latest notes from a person:', ...human.map((h) => `- ${h.body}`));
    if (t.parent_id) {
      const parent = one<Ticket>(this.db, 'SELECT key, title FROM tickets WHERE id = ?', t.parent_id);
      if (parent) lines.push('', `This is a sub-ticket of ${parent.key} (${parent.title}). Its files are readable as @parent/... . Do only this sub-ticket's part.`);
    }
    const kids = one<{ n: number; done: number }>(this.db, "SELECT COUNT(*) n, SUM(status = 'done') done FROM tickets WHERE parent_id = ?", t.id)!;
    if (kids.n) lines.push('', `This ticket has ${kids.n} sub-ticket(s), ${kids.done ?? 0} done. See them with list_subtasks and read their files as @sub/<KEY>/... .`);
    const prev = p.phases.slice(0, t.phase_index).map((ph) => ph.id);
    if (prev.length && !check) lines.push('', `Earlier phases (${prev.join(', ')}) are done; their output is in the workspace and the thread.`);
    lines.push('', 'Start with get_ticket. Finish with exactly one finishing tool.');
    return lines.join('\n');
  }

  private onDone(ticketId: number, phase: PhaseSpec, kind: 'work' | 'review', r: RunResult) {
    const t = one<Ticket>(this.db, 'SELECT * FROM tickets WHERE id = ?', ticketId);
    if (!t || t.lease_owner !== r.runId) return; // cancelled or taken over meanwhile
    run(this.db, 'UPDATE tickets SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ?', ticketId);
    const back = kind === 'review' ? 'in_review' : t.round > 1 ? 'changes_requested' : 'queued';
    if (r.status === 'interrupted') {
      run(this.db, "UPDATE tickets SET status = ?, updated_at = datetime('now') WHERE id = ?", back, ticketId);
      return;
    }
    if (r.status !== 'completed' || !r.outcome) {
      this.toHuman(t, r.status === 'budget_exceeded' ? 'budget' : 'failure', `${kind === 'review' ? 'Review' : 'Work'} run ${r.runId} ended: ${r.error ?? r.status}`, back);
      return;
    }
    const o = r.outcome;
    if (o.kind === 'blocked') return this.toHuman(t, 'blocker', o.summary, back);
    if (o.kind === 'needs_clarification') return this.toHuman(t, 'clarification', 'The agent has questions for you before it can continue. Answer them below.', 'queued');
    if (kind === 'review' && phase.kind === 'check') {
      if (o.kind === 'approved') return this.advance(t);
      const fails = one<{ n: number }>(this.db, "SELECT COUNT(*) n FROM comments WHERE ticket_id = ? AND phase = ? AND kind = 'changes'", ticketId, phase.id)!.n;
      if (fails >= (phase.max_rounds ?? 2)) {
        return this.toHuman(t, 'rounds', `"${phase.title}" failed ${fails} time(s), the limit. Decide: send it back to "${phase.on_fail}" once more, or approve as is.`, 'on_fail');
      }
      return this.sendBackTo(t, phase);
    }
    if (kind === 'work') {
      if (phase.review) run(this.db, "UPDATE tickets SET status = 'in_review', updated_at = datetime('now') WHERE id = ?", ticketId);
      else this.advance(t);
      return;
    }
    if (o.kind === 'approved') return this.advance(t);
    // changes requested
    const max = phase.review?.max_rounds ?? 1;
    if (t.round >= max) {
      this.toHuman(t, 'rounds', `The reviewer still asks for changes after ${t.round} round(s), the limit for this phase. Decide: send back for another round, or approve as is.`, 'changes_requested');
      return;
    }
    run(this.db, "UPDATE tickets SET status = 'changes_requested', round = round + 1, updated_at = datetime('now') WHERE id = ?", ticketId);
  }

  /** A check phase failed: the ticket goes back to its on_fail phase for a fix round. */
  private sendBackTo(t: Ticket, phase: PhaseSpec) {
    const p = this.pipelineOf(t);
    let idx = p.phases.findIndex((x) => x.id === phase.on_fail);
    if (idx < 0) return this.toHuman(t, 'failure', `Phase "${phase.on_fail}" is not in the pipeline`, 'in_review');
    // The fix phase was skipped for this ticket's outputs: use the nearest phase that did run before the check.
    const here = p.phases.indexOf(phase);
    if (!this.phaseRuns(t, p.phases[idx])) {
      const later = p.phases.findIndex((x, i) => i > idx && i < here && x.kind !== 'check' && this.phaseRuns(t, x));
      const earlier = p.phases.map((x, i) => (i < idx && x.kind !== 'check' && this.phaseRuns(t, x) ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      idx = later >= 0 ? later : earlier;
      if (idx < 0) return this.toHuman(t, 'failure', `No phase before "${phase.title}" ran for this ticket, so there is nothing to send the work back to`, 'in_review');
    }
    run(this.db, "UPDATE tickets SET status = 'changes_requested', phase_index = ?, round = 2, human_reason = NULL, human_kind = NULL, resume_status = NULL, updated_at = datetime('now') WHERE id = ?", idx, t.id);
    this.system(t.id, `"${phase.title}" did not pass. Back to "${p.phases[idx].title}" (${p.phases[idx].role}) to fix it, then through the following phases again.`);
    bus.emit('change', { ticket_id: t.id });
  }

  /** The current phase is complete: hold for sign-off if it has a human gate, otherwise go to the next phase. */
  private advance(t: Ticket, skipGate = false) {
    const p = this.pipelineOf(t);
    const phase = p.phases[t.phase_index];
    const open = this.openChildren(t.id);
    if (open) {
      if (t.status !== 'waiting_children') {
        run(this.db, "UPDATE tickets SET status = 'waiting_children', updated_at = datetime('now') WHERE id = ?", t.id);
        this.system(t.id, `Waiting for ${open} sub-ticket(s) to finish before moving on.`);
        bus.emit('change', { ticket_id: t.id });
      }
      return;
    }
    if (phase?.human_gate && !skipGate) {
      this.toHuman(t, 'gate', `"${phase.title}" is approved by the agents and needs a person's sign-off before the ticket moves on.`, 'gate');
      return;
    }
    const next = this.nextPhase(t, p, t.phase_index + 1);
    const skipped = p.phases.slice(t.phase_index + 1, next < 0 ? undefined : next).map((x) => `"${x.title}"`);
    if (skipped.length) this.system(t.id, `Skipping ${skipped.join(', ')}: none of its outputs were requested on this ticket.`);
    if (next < 0) {
      run(this.db, "UPDATE tickets SET status = 'done', human_reason = NULL, human_kind = NULL, resume_status = NULL, updated_at = datetime('now') WHERE id = ?", t.id);
      this.system(t.id, 'All phases are complete. Ticket done.');
    } else {
      run(this.db, "UPDATE tickets SET status = ?, phase_index = ?, round = 1, human_reason = NULL, human_kind = NULL, resume_status = NULL, updated_at = datetime('now') WHERE id = ?",
        p.phases[next].kind === 'check' ? 'in_review' : 'queued', next, t.id);
      this.system(t.id, `Phase "${phase?.title}" complete. Next: "${p.phases[next].title}" (${p.phases[next].role}).`);
    }
    bus.emit('change', { ticket_id: t.id });
  }

  private toHuman(t: Ticket, kind: string, reason: string, resume: string) {
    run(this.db, "UPDATE tickets SET status = 'awaiting_human', human_kind = ?, human_reason = ?, resume_status = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now') WHERE id = ?",
      kind, reason, resume, t.id);
    this.system(t.id, `Waiting for a person (${kind}): ${reason}`);
    bus.emit('change', { ticket_id: t.id });
  }

  /**
   * A person acts on a ticket from the board.
   *  approve  - accept the current phase (gate sign-off, or overrule the reviewer) and move on
   *  resume   - continue where it stopped (after answering a blocker, or to retry a failed run)
   *  send_back - return the phase to its worker with the person's comment
   *  cancel   - stop the ticket
   */
  humanDecision(ticketId: number, action: 'approve' | 'resume' | 'send_back' | 'cancel', note?: string) {
    const t = one<Ticket>(this.db, 'SELECT * FROM tickets WHERE id = ?', ticketId);
    if (!t) throw new Error('Ticket not found');
    if (note) run(this.db, "INSERT INTO comments (ticket_id, author, phase, kind, body) VALUES (?, 'human', ?, 'human_decision', ?)", t.id, this.pipelineOf(t).phases[t.phase_index]?.id ?? null, `${action}: ${note}`);
    if (action === 'cancel') {
      if (t.lease_owner) this.active.get(t.lease_owner)?.controller.abort();
      for (const c of all<Ticket>(this.db, "SELECT id FROM tickets WHERE parent_id = ? AND status NOT IN ('done','cancelled')", t.id)) this.humanDecision(c.id, 'cancel');
      run(this.db, "UPDATE tickets SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = datetime('now') WHERE id = ?", t.id);
      bus.emit('change', { ticket_id: t.id });
      return;
    }
    if (t.status !== 'awaiting_human') throw new Error('The ticket is not waiting for a person');
    if (action === 'approve') return this.advance(t, true);
    const phase = this.pipelineOf(t).phases[t.phase_index];
    if (phase?.kind === 'check' && (action === 'send_back' || t.resume_status === 'on_fail')) return this.sendBackTo(t, phase);
    if (action === 'send_back') {
      run(this.db, "UPDATE tickets SET status = 'changes_requested', round = round + 1, human_reason = NULL, human_kind = NULL, resume_status = NULL, updated_at = datetime('now') WHERE id = ?", t.id);
    } else {
      const to = t.resume_status && READY.includes(t.resume_status) ? t.resume_status : 'queued';
      // Resuming after the review-round limit starts a new round of fixes.
      if (t.human_kind === 'rounds') run(this.db, 'UPDATE tickets SET round = round + 1 WHERE id = ?', t.id);
      run(this.db, "UPDATE tickets SET status = ?, human_reason = NULL, human_kind = NULL, resume_status = NULL, updated_at = datetime('now') WHERE id = ?", to, t.id);
    }
    bus.emit('change', { ticket_id: t.id });
  }

  /** The requester answers the investigator's questions; the same phase continues with the answers. */
  answerQuestions(ticketId: number, answers: string[]) {
    const t = one<Ticket>(this.db, 'SELECT * FROM tickets WHERE id = ?', ticketId);
    if (!t) throw new Error('Ticket not found');
    if (t.status !== 'awaiting_human' || t.human_kind !== 'clarification') throw new Error('The ticket is not waiting for answers');
    const phase = this.pipelineOf(t).phases[t.phase_index];
    const q = one<{ body: string }>(this.db, "SELECT body FROM comments WHERE ticket_id = ? AND phase = ? AND kind = 'questions' ORDER BY id DESC LIMIT 1", t.id, phase.id);
    let questions: Array<{ question: string }> = [];
    try { questions = JSON.parse(q?.body ?? '{}').questions ?? []; } catch { /* plain */ }
    const body = questions.length
      ? questions.map((x, i) => `Q${i + 1}. ${x.question}\nA: ${(answers[i] ?? '').trim() || '(no answer: use your judgement and note the assumption)'}`).join('\n\n')
      : answers.join('\n');
    run(this.db, "INSERT INTO comments (ticket_id, author, phase, kind, body) VALUES (?, 'human', ?, 'answers', ?)", t.id, phase.id, body);
    run(this.db, "UPDATE tickets SET status = 'queued', human_reason = NULL, human_kind = NULL, resume_status = NULL, updated_at = datetime('now') WHERE id = ?", t.id);
    bus.emit('change', { ticket_id: t.id });
  }

  /** Tickets still moving through a pipeline (not done or cancelled). */
  activeTickets(pipelineId: string) {
    return one<{ n: number }>(this.db, "SELECT COUNT(*) n FROM tickets WHERE pipeline = ? AND status NOT IN ('done','cancelled')", pipelineId)!.n;
  }

  createTicket(input: { title: string; description: string; acceptance?: string; pipeline: string; priority?: number; outputs?: string[]; output_notes?: string }) {
    const pipeline = this.f.pipelines.get(input.pipeline);
    if (!pipeline) throw new Error(`Unknown pipeline ${input.pipeline}`);
    // Outputs: what the requester ticked, or the pipeline's defaults.
    let outputs: string[] | null = null;
    if (pipeline.outputs?.length) {
      const unknown = (input.outputs ?? []).filter((x) => !pipeline.outputs!.some((o) => o.id === x));
      if (unknown.length) throw new Error(`Pipeline "${pipeline.title}" does not offer these outputs: ${unknown.join(', ')}`);
      outputs = input.outputs?.length ? [...new Set(input.outputs)] : pipeline.outputs.filter((o) => o.default).map((o) => o.id);
      if (!outputs.length) throw new Error('Choose at least one output');
    }
    const draft = { outputs: outputs ? JSON.stringify(outputs) : null, pipeline_snapshot: JSON.stringify(pipeline), pipeline: pipeline.id } as Ticket;
    const first = this.nextPhase(draft, pipeline, 0);
    if (first < 0) throw new Error('No phase of this pipeline runs for the chosen outputs');
    const id = Number(run(this.db, 'INSERT INTO tickets (title, description, acceptance, pipeline, priority, pipeline_snapshot, status, phase_index, outputs, output_notes) VALUES (?,?,?,?,?,?,?,?,?,?)',
      input.title, input.description, input.acceptance ?? null, input.pipeline, input.priority ?? 2, JSON.stringify(pipeline),
      pipeline.phases[first].kind === 'check' ? 'in_review' : 'queued', first, draft.outputs, input.output_notes?.trim() || null).lastInsertRowid);
    run(this.db, 'UPDATE tickets SET key = ? WHERE id = ?', `AF-${id}`, id);
    bus.emit('change', { ticket_id: id });
    return one<Ticket>(this.db, 'SELECT * FROM tickets WHERE id = ?', id)!;
  }

  thread(ticketId: number) { return ticketThread(this.db, ticketId); }
}
