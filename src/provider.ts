// Where model calls go. Everything else in the factory runs locally; this is
// the only part that talks to a model.
//   claude-code / copilot - their CLIs run the agent loop with your existing login (cli-engine.ts)
//   anthropic - the Claude API through the official SDK (or a company gateway
//               that speaks the same Messages API, via base_url)
//   mock      - scripted fake agents: no account, no cost, for learning,
//               demos and tests
import Anthropic from '@anthropic-ai/sdk';
import type { FactoryConfig } from './config.ts';

export type Request = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
export type Message = Anthropic.Beta.BetaMessage;

export interface ModelProvider {
  readonly name: string;
  /** Send one request. onText receives streamed text and thinking-summary deltas for the live view. */
  send(req: Request, onDelta: (kind: 'text' | 'thinking', delta: string) => void, signal?: AbortSignal): Promise<Message>;
}

export function makeProvider(cfg: FactoryConfig): ModelProvider {
  if (cfg.provider === 'mock') return new MockProvider();
  if (cfg.provider === 'anthropic') return new AnthropicProvider(cfg);
  // claude-code / copilot run the whole agent loop in their CLI (see cli-engine.ts).
  const name = cfg.provider;
  return { name, send: () => Promise.reject(new Error(`${name} runs through its CLI, not send()`)) };
}

class AnthropicProvider implements ModelProvider {
  readonly name = 'anthropic';
  private client: Anthropic;

  constructor(cfg: FactoryConfig) {
    // Credentials: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile.
    this.client = new Anthropic(cfg.base_url ? { baseURL: cfg.base_url } : {});
  }

  async send(req: Request, onDelta: (kind: 'text' | 'thinking', delta: string) => void, signal?: AbortSignal): Promise<Message> {
    const stream = this.client.beta.messages.stream(req, { signal });
    stream.on('text', (d) => onDelta('text', d));
    stream.on('thinking', (d) => onDelta('thinking', d));
    return stream.finalMessage();
  }
}

// ---- mock -------------------------------------------------------------------
// Plays each role with a short fixed script so the whole pipeline can be
// watched end to end: read the ticket, write a file, comment, finish. The
// code reviewer asks for changes once, to show a review loop.

type Block = Anthropic.Beta.BetaContentBlock;
let mockSeq = 0;

function brief(req: Request): string {
  const first = req.messages[0];
  if (!first) return '';
  const c = first.content;
  if (!c) return '';
  return typeof c === 'string' ? c : c.map((b) => ('text' in b ? b.text : '')).join('\n');
}

const OUTPUT: Record<string, { file: string; content: (title: string, round: number) => string }> = {
  spec: { file: 'spec.md', content: (t) => `# Spec: ${t}\n\n## Goal\nWhat the ticket asks for, in one paragraph.\n\n## Acceptance criteria\n- [ ] AC1: the main behaviour works\n- [ ] AC2: errors are handled and explained\n- [ ] AC3: there is a test for each criterion\n\n## Out of scope\n- Anything not listed above\n` },
  build: { file: 'src/index.js', content: (t, r) => `// ${t}\nexport function main(input) {\n  if (input == null) ${r > 1 ? "throw new Error('input is required');" : 'return null; // TODO'}\n  return String(input).trim();\n}\n` },
  test: { file: 'test-report.md', content: () => '# Test report\n\n| Criterion | Test | Result |\n|---|---|---|\n| AC1 | main trims input | pass |\n| AC2 | main rejects null | pass |\n| AC3 | one test per criterion | pass |\n' },
  docs: { file: 'README.md', content: (t) => `# ${t}\n\nUsage:\n\n\`\`\`js\nimport { main } from './src/index.js';\nmain('  hello ');\n\`\`\`\n` },
};

// Scripted steps for the landscape pipelines: each phase's tool calls, in order, before submit_work.
const sysId = (title: string) => (/(payments|ledger|notifications)/i.exec(title)?.[1] ?? 'system').toLowerCase();
const ev = (ref: string) => [{ kind: 'repo', ref, quote: 'mock evidence' }];
const fragment = (id: string) => JSON.stringify({
  title: `${id} dossier`,
  systems: [{ id, name: id[0].toUpperCase() + id.slice(1), description: `The ${id} system`, owner: 'Team Mock', evidence: ev(`@repos/${id}/README.md:1`),
    containers: [{ id: `${id}_api`, name: `${id} API`, technology: 'Node.js', type: 'service', description: 'API', evidence: ev(`@repos/${id}/k8s/deploy.yaml:4`) },
      { id: `${id}_db`, name: `${id} DB`, technology: 'PostgreSQL', type: 'database', description: 'Data', evidence: ev(`@repos/${id}/config.yml:8`) }] }],
  relationships: [{ from: `${id}_api`, to: `${id}_db`, description: 'Reads and writes', technology: 'SQL', confidence: 'confirmed', evidence: ev(`@repos/${id}/config.yml:8`) },
    ...(id === 'payments' ? [{ from: 'payments_api', to: 'ledger_api', description: 'Books each payment', technology: 'HTTPS', confidence: 'likely', evidence: [{ kind: 'diagram', ref: 'diagrams.md: diagram 1, arrow 2' }] }] : [])],
}, null, 2);
const MODEL = () => {
  const parts = ['payments', 'ledger', 'notifications'].map((id) => JSON.parse(fragment(id)));
  return JSON.stringify({
    title: 'Mock department', people: [{ id: 'customer', name: 'Customer', description: 'Pays bills', evidence: [{ kind: 'confluence', ref: 'Payments overview' }] }],
    systems: [...parts.flatMap((p) => p.systems), { id: 'bank', name: 'Partner bank', description: 'Settles payments', external: true, evidence: [] }],
    relationships: [...parts.flatMap((p) => p.relationships), { from: 'customer', to: 'payments_api', description: 'Sends payment orders', confidence: 'confirmed', evidence: [{ kind: 'confluence', ref: 'Payments overview' }] },
      { from: 'ledger_api', to: 'bank', description: 'Settles', technology: 'ISO 20022', confidence: 'confirmed', evidence: ev('@repos/ledger/config.yml:20') }],
    conflicts: [{ about: 'payments_api -> ledger_api', note: 'Only the diagram shows it', evidence: [{ kind: 'diagram', ref: 'diagrams.md' }] }],
  }, null, 2);
};
type Step = (title: string) => { say: string; tool: string; input: unknown };

// Research outputs: the writer writes the documents that were ticked, the presenter builds slides and PDFs.
const DOCS: Record<string, { file: string; body: (t: string) => string }> = {
  long: { file: 'report.md', body: (t) => `# ${t}\n\nPrepared by the agent factory (mock).\n\n## Answer\nYes, in two steps: card payments first, then SEPA [1].\n\n## Findings\n### Volume\nCard payments are 70% of volume [1].\n\n| Option | Cost | Risk |\n|---|---|---|\n| Big bang | Low | High |\n| Two steps | Medium | Low |\n\n## Confidence and gaps\nMock run: no real sources were read.\n\n## Sources\n1. (mock) Confluence: Payments overview\n` },
  short: { file: 'summary.md', body: (t) => `# ${t}: summary\n\n**The answer:** yes, in two steps.\n\n- Card payments are 70% of volume.\n- SEPA waits for the bank's certification.\n\nSee report.md for the evidence.\n` },
  glossary: { file: 'glossary.md', body: (t) => `# Glossary: ${t}\n\n| Term | Meaning | Where it matters |\n|---|---|---|\n| Ledger | The system of record for bookings | Every payment |\n| SEPA | Single Euro Payments Area | Euro transfers |\n` },
};
const requested = (brief: string) => [...(/^Outputs requested on this ticket: (.*)$/m.exec(brief)?.[1] ?? '').matchAll(/\(([\w-]+)\)/g)].map((m) => m[1]);
function outputSteps(phase: string, brief: string): Step[] {
  const want = requested(brief);
  if (phase === 'write') return want.filter((id) => DOCS[id]).map((id) => (t: string) => ({ say: `Writing ${DOCS[id].file}.`, tool: 'write_file', input: { path: `@output/${DOCS[id].file}`, content: DOCS[id].body(t) } }));
  const steps: Step[] = [];
  const docs = want.filter((id) => DOCS[id]);
  if (want.includes('doc_pdf')) {
    if (!docs.length) steps.push((t) => ({ say: 'No documents were written; writing a briefing first.', tool: 'write_file', input: { path: '@output/briefing.md', content: `# ${t}: briefing\n\nThe answer in one page (mock).\n` } }));
    for (const f of docs.length ? docs.map((id) => DOCS[id].file) : ['briefing.md']) steps.push(() => ({ say: `Making a PDF of ${f}.`, tool: 'build_pdf', input: { source: `@output/${f}` } }));
  }
  const formats = [...(want.includes('slides_pptx') ? ['pptx'] : []), ...(want.includes('slides_pdf') ? ['pdf'] : [])];
  if (formats.length) steps.push((t) => ({ say: 'Building the deck.', tool: 'build_presentation', input: { formats, deck: { title: t, subtitle: 'Mock deck', footer: t, slides: [
    { layout: 'title', title: t, subtitle: 'Research brief (mock)' },
    { layout: 'bullets', title: 'The answer: yes, in two steps', bullets: ['Card payments first: 70% of volume', 'SEPA after the bank certifies'], notes: 'Source: report.md, Answer.' },
    { layout: 'table', title: 'Options compared', columns: ['Option', 'Cost', 'Risk'], rows: [['Big bang', 'Low', 'High'], ['Two steps', 'Medium', 'Low']] },
  ] } } }));
  return steps;
}
const LANDSCAPE: Record<string, Step[]> = {
  scope: [() => ({ say: 'Writing the inventory.', tool: 'write_file', input: { path: 'inventory.md', content: '| System | Owner | Pages | Repos |\n|---|---|---|---|\n| Payments | Team A | Payments overview | @repos/payments |\n| Ledger | Team B | Ledger | @repos/ledger |\n| Notifications | Team C | Notifications | @repos/notifications |\n' } })],
  survey: [() => ({ say: 'One sub-ticket per system.', tool: 'create_subtasks', input: { pipeline: 'system-dossier', items: ['Payments', 'Ledger', 'Notifications'].map((n) => ({ title: `Dossier: ${n}`, description: `Describe ${n}: pages "${n}", repo @repos/${n.toLowerCase()}.` })) } })],
  diagrams: [() => ({ say: 'Transcribing the diagrams.', tool: 'write_file', input: { path: 'diagrams.md', content: '# Diagrams\n\n## Diagram 1\n| # | From | To | Label |\n|---|---|---|---|\n| 1 | API | DB | reads |\n\nCount check: 2 elements, 1 connection.\n' } })],
  facts: [
    (t) => ({ say: 'Writing system.json.', tool: 'write_file', input: { path: 'system.json', content: fragment(sysId(t)) } }),
    () => ({ say: 'Checking the fragment.', tool: 'c4_build', input: { fragment: true } }),
  ],
  model: [
    () => ({ say: 'Merging the dossiers.', tool: 'write_file', input: { path: 'model.json', content: MODEL() } }),
    () => ({ say: 'Building the diagrams.', tool: 'c4_build', input: {} }),
  ],
};

class MockProvider implements ModelProvider {
  readonly name = 'mock';

  async send(req: Request, onDelta: (kind: 'text' | 'thinking', delta: string) => void): Promise<Message> {
    await new Promise((r) => setTimeout(r, Number(process.env.MOCK_DELAY_MS ?? 400)));
    const b = brief(req);
    const phase = /^Phase: (\S+)/m.exec(b)?.[1] ?? 'work';
    const round = Number(/^Round: (\d+)/m.exec(b)?.[1] ?? 1);
    const kind = /^Your job: review/m.test(b) ? 'review' : 'work';
    const title = /^Ticket: \S+ (.+)$/m.exec(b)?.[1] ?? 'Ticket';
    const turn = req.messages.filter((m) => m.role === 'assistant').length;
    const tool = (name: string, input: unknown): Block => ({ type: 'tool_use', id: `toolu_mock_${++mockSeq}`, name, input, caller: { type: 'direct' } } as unknown as Block);
    const text = (t: string): Block => { onDelta('text', t); return { type: 'text', text: t, citations: null } as Block; };

    const check = /against the business need/.test(b);
    let content: Block[];
    if (turn === 0) {
      content = [text(`(mock ${check ? 'business verifier' : kind === 'review' ? 'reviewer' : phase === 'discovery' ? 'investigator' : 'worker'}) Reading the ticket first.`), tool('get_ticket', {})];
    } else if (phase === 'discovery' && kind === 'work') {
      const answered = /You already asked the requester/.test(b);
      if (!answered) {
        content = [text('Before researching further I need the requester to confirm a few things.'), tool('ask_requester', {
          understanding: `You want "${title}" so that the people who use it save time; success means they stop doing it by hand.`,
          questions: [
            { question: 'Who will use this first, and how often?', why: 'Decides scope and how polished it must be.', options: ['Only my team, daily', 'Customers', 'Everyone, occasionally'] },
            { question: 'What would make you say this was a success in a month?', why: 'Becomes the business acceptance criterion the verifier checks.' },
          ],
        })];
      } else if (turn === 1) {
        content = [text('Thanks. Writing down the context we agreed.'), tool('update_context', {
          refined_request: `Build "${title}" for the users named in the answers, so that the success measure they gave is met.`,
          context_markdown: '## Goal\nSave the users time.\n\n## Users\nAs answered by the requester.\n\n## Sources\n- (mock) internal wiki page [1]\n\n## Confidence and gaps\nMock investigation: no real sources were read.',
          acceptance_criteria: '1. The main behaviour works as described.\n2. Errors are clear.\n3. Business: the success measure the requester gave is met.',
        })];
      } else {
        content = [text('Context saved. Handing over.'), tool('submit_work', { summary: 'Discovery done: refined request, business context and acceptance criteria are on the ticket and in context.md.', files: ['context.md'] })];
      }
    } else if (check && turn === 1) {
      content = [text('Writing the verification report.'), tool('write_file', { path: /@output\/verification-report\.md/.test(b) ? '@output/verification-report.md' : 'verification-report.md', content: '# Business verification\n\n| Criterion | Evidence | Verdict |\n|---|---|---|\n| Business success measure | test-report.md, README.md | met |\n' })];
    } else if (check) {
      const failOnce = process.env.MOCK_VERIFY_FAIL_ONCE && !/^Check [2-9]/m.test(b);
      content = failOnce
        ? [text('The result misses part of the business need.'), tool('request_changes', { summary: 'Does not yet meet the business success measure.', issues: [{ severity: 'major', description: 'Users still have to do one step by hand; the requester said success means no manual steps.' }] })]
        : [text('The result serves the original request and the agreed context.'), tool('approve', { summary: 'Checked the delivered work against the refined request, the business context and every acceptance criterion; all met. See verification-report.md.' })];
    } else if (kind === 'work' && (phase === 'write' || phase === 'present')) {
      const steps = outputSteps(phase, b);
      if (turn <= steps.length) { const step = steps[turn - 1](title); content = [text(step.say), tool(step.tool, step.input)]; }
      else content = [text('Done. Handing over.'), tool('submit_work', { summary: `Made the requested ${phase === 'write' ? 'documents' : 'presentation outputs'} in @output/.`, files: [] })];
    } else if (kind === 'work' && LANDSCAPE[phase] && turn <= LANDSCAPE[phase].length) {
      const step = LANDSCAPE[phase][turn - 1](title);
      content = [text(step.say), tool(step.tool, step.input)];
    } else if (kind === 'work' && LANDSCAPE[phase]) {
      content = [text('Done. Handing over.'), tool('submit_work', { summary: `Completed the ${phase} phase.`, files: [] })];
    } else if (kind === 'work' && turn === 1) {
      const o = OUTPUT[phase] ?? { file: `${phase}.md`, content: (t: string) => `# ${phase}\n\n${t}\n` };
      content = [text(`Writing ${o.file}.`), tool('write_file', { path: o.file, content: o.content(title, round) })];
    } else if (kind === 'work') {
      const o = OUTPUT[phase];
      content = [text('Done. Handing over.'), tool('submit_work', { summary: `${round > 1 ? 'Addressed the review feedback. ' : ''}Completed the ${phase} phase; see the file listed.`, files: [o?.file ?? `${phase}.md`] })];
    } else if (phase === 'build' && round === 1) {
      content = [text('Found a problem.'), tool('request_changes', { summary: 'One blocking issue against AC2.', issues: [{ severity: 'blocker', description: 'main(null) returns null silently; AC2 requires a clear error.', file: 'src/index.js' }] })];
    } else {
      content = [text('Looks right against the criteria.'), tool('approve', { summary: `Checked the ${phase} output against the acceptance criteria; all met.` })];
    }
    return {
      id: `msg_mock_${++mockSeq}`, type: 'message', role: 'assistant', model: req.model, content,
      stop_reason: 'tool_use', stop_sequence: null, stop_details: null, container: null, context_management: null,
      usage: { input_tokens: 1200 + turn * 400, output_tokens: 180, cache_read_input_tokens: turn ? 1000 : 0, cache_creation_input_tokens: turn ? 0 : 1000 },
    } as unknown as Message;
  }
}
