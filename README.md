# Agent factory

A production line of AI agents that runs on your own computer. Each **role** (investigator, product owner, architect, developer, code reviewer, QA, technical writer, presenter, and more) is a separate agent with its own instructions, model, tools and skills. A **dispatcher** moves **tickets** through a **pipeline** of phases in a fixed order. Each phase has a worker and a reviewer from a different role, and the reviewer checks the work in a **fresh context**. Everything is tracked in a local database and shown on a Jira-like **board**.

Only the model calls leave the machine. The agent loop, tools, files, database, dispatcher and board all run locally. **You don't need an API key:** by default each agent runs through Claude Code with the login you already have, or through GitHub Copilot at work.

```
            ┌──────────── your computer ────────────────────────────────────────┐
 you ──▶ board (localhost:8700) ──▶ dispatcher ──▶ runner (one agent run) ──▶ tools ──▶ workspace files
              ▲                       │  semaphore        │                      │
              └──── SQLite: tickets, comments, runs, events, artifacts, approvals ┘
            └──────────────────────────────────────────────┬────────────────────┘
                                                            ▼ model calls only
                                                 Claude (Anthropic API or your company's gateway)
```

## Requirements

- **Node.js 22.6 or newer.** It runs the TypeScript directly, with no build step. The only dependencies are `@anthropic-ai/sdk` and `zod`.
- **For real agents, one of:**
  - Claude Code installed and signed in (`claude`): the default;
  - GitHub Copilot's CLI signed in (`copilot`);
  - Claude API access.
- macOS, Linux or WSL. Nothing else is needed for the PowerPoint and PDF outputs.

**New here?** [examples/](examples/README.md) has a 10-minute first session, example tickets, a custom role, skill and pipelines, configs for home and work, and a sample of the documents and slides it produces. **AI coding assistants** working on this repository should read [AGENTS.md](AGENTS.md).

## Try it without an account

```bash
git clone <this repository> managed-agents && cd managed-agents
npm install
npm run demo        # mock agents: scripted, offline, $0
# open http://localhost:8700 and click "+ New ticket"
npm test            # end-to-end tests (mock agents)
npm run typecheck
```

The mock agents play every role with a short script: read the ticket, write a file, then finish. The code reviewer always rejects the first build once, so you can watch a review loop. Use the demo to learn the flow, the board and the database before you spend anything.

## Run it with real agents: pick an engine

| Engine | Command | Login it uses | Good for |
|---|---|---|---|
| `claude-code` (default) | `npm start` | Your Claude Code login (the one `claude` already uses) | Home: your own coding tasks |
| `copilot` | `npm run start:copilot` | Your GitHub Copilot login (`copilot login`) | Work, where Copilot is the approved tool |
| `anthropic` | `npm run start:api` | API access: `ant auth login` or `ANTHROPIC_API_KEY` | Exact cost control, custom setups |
| `mock` | `npm run demo` | none | Learning, demos, tests |

Set the default in `factory.config.json` (`"provider"`). Start the factory in its own terminal, then open http://localhost:8700. You can also start it from a Claude Code session (type `! npm start` or ask Claude to start it in the background): the agents it starts use the same login.

**How the CLI engines work.** For each agent run the factory starts the CLI non-interactively (`claude -p …` or `copilot -p …`):
- **Instructions and context:** the run gets its role's system prompt and its own brief, so it starts with a fresh context.
- **Model and effort:** the role's model and effort from `agent.md`. For Copilot, `copilot_model` in `agent.md` or `copilot.model` in the config, using the model names Copilot's `/model` list shows.
- **Only the factory's tools:** they come from a small local MCP server (`src/mcp-server.ts`) started for that run. The CLI's own shell and file-editing tools are switched off, so the factory's permissions, workspace limits and your approvals apply exactly as with the API engine.
- **Finishing:** when the agent calls a finishing tool, the tool server records the outcome and the CLI is stopped, so it spends nothing more.
- **No API key in the child process:** the factory strips `ANTHROPIC_API_KEY` from the CLI's environment, so Claude Code uses your subscription login. Set `claude_code.use_api_key` to keep the key.
- **Usage, not dollars:** with a subscription, runs count against your plan's usage limits. The dollar figures Claude Code reports are list-price estimates. Many agents in parallel use your limits quickly, so lower `max_parallel_runs` if you hit them.

Every role defaults to `claude-opus-5-5`. You can switch a role to a cheaper model, such as `claude-sonnet-5-5` for the writer, in its `agent.md`.

## The parts, and what they're the local version of

| Here | Managed Agents equivalent | File |
|---|---|---|
| Role (`agents/<role>/agent.md`): frontmatter settings + system prompt; version = hash of the file | Agent config (versioned) | `src/config.ts` |
| Skill (`skills/<name>/SKILL.md`): listed in the prompt, loaded on demand with `load_skill` | Skills | `src/tools.ts` |
| Run: one agent, fresh context, loop until a finishing tool | Session | `src/runner.ts` |
| Ticket workspace (`data/workspaces/AF-n/`): shared by all phases of a ticket | Container filesystem | `src/tools.ts` |
| Tool permissions `allow` / `ask` / `deny`; `ask` waits for you on the board | Permission policies | `src/tools.ts` |
| Events table + live stream on the board | Session event stream | `src/runner.ts`, `src/server.ts` |
| Budgets per run and per ticket (estimated from list prices) | Session budgets | `factory.config.json` |
| Dispatcher, pipelines, semaphore, review gates | (your orchestration) | `src/dispatcher.ts` |

### How a ticket moves

```
queued ─worker─▶ submit_work ─▶ in_review ─reviewer─▶ approve ─▶ next phase … ─▶ done
   ▲                                  │
   └── changes_requested ◀─ request_changes (round+1; after max_rounds → a person decides)
any step ─▶ awaiting_human: raise_blocker, a failed run, the budget, or a phase with "human_gate"
```

- **The order lives in code.** Agents can't skip a step. A run ends only through a finishing tool: workers get `submit_work` and `raise_blocker`, and reviewers get `approve`, `request_changes` and `raise_blocker`. A reviewer never gets `submit_work`, and a worker can't approve.
- **The semaphore:** each role's `concurrency`, plus `max_parallel_runs` overall. A ticket is claimed with a lease. Running agents renew it, and if the process dies the ticket goes back to the queue when you restart.
- **Fresh context per run.** Each agent starts with its system prompt plus a short brief:
  - the phase goal, and the review focus for reviewers;
  - for reviewers, what the worker submitted;
  - for workers in a later round, the reviewer's issues;
  - your latest notes.

  Everything else it reads itself with `get_ticket` and the file tools. That is how a reviewer judges the result without being steered by the worker's reasoning.
- **Agents talk** through the ticket thread (`post_comment`, `@role` questions). **You** can comment, approve tool calls, answer blockers, overrule a reviewer, send work back, or sign off a gate from the board.

### Model-call details (`src/runner.ts`)
- **Streaming:** the official TypeScript SDK (`@anthropic-ai/sdk`) with `client.beta.messages.stream` and `finalMessage()`.
- **Thinking:** adaptive thinking. Summaries are shown in the transcript, and per-role `effort` controls how much the model thinks.
- **Caching:** the system prompt and tools stay identical across runs of a role, so they are cached. The growing conversation is cached between turns too.
- **Tool inputs:** large inputs stream as they are written (`eager_input_streaming`). Every input is validated with zod before a tool runs, and invalid input goes back to the model as an error.
- **Refusal fallbacks are on** (`fallbacks: "default"`). If the model declines a request, the API retries it on a fallback model. Set `"fallbacks": "off"` in `factory.config.json` to turn this off; it only works on the Claude API itself.
- **Stops:** a refusal or a tool input cut off at `max_tokens` ends the run safely. A model that stops without finishing is reminded twice, then the run fails and goes to you.

## Discovery, business context and business verification

The `software` pipeline now starts with **discovery** and ends with **business verification**:

```
discovery ─▶ spec ─▶ build ─▶ test ─▶ docs ─▶ verify ──▶ done
investigator    ↑                              business_verifier
  asks you ─┐   └────────── fails: back to build ───┘
  you answer┘  you sign off                         you sign off
```

- **The investigator** (`agents/investigator/agent.md`, skill `investigation`) works like Anthropic's *Deep researcher* template:
  1. It splits the request into sub-questions.
  2. It searches **Confluence first**, then **the web**.
  3. It reads primary sources and cites them.
  4. It ends with a *confidence and gaps* section.

  It also asks **you** what only you can answer (`ask_requester`), and the board shows the questions as a form. Then it saves the refined request, the business context and the acceptance criteria on the ticket (`update_context`, and `context.md`). A product owner reviews it, and you confirm before anything is built.
- **Every later phase gets the refined request in its brief,** and the full context through `get_ticket`, so agents work from what you meant and not only from the technical wording.
- **The business verifier** (`agents/business_verifier/agent.md`, skill `business-verification`) works like a Managed Agents *outcome* grader:
  1. It builds a rubric from the original request, the context and the criteria.
  2. It grades each criterion with evidence and writes `verification-report.md`.
  3. It approves, or sends the work back to build with issues in business terms.

  After `max_rounds` failures, you decide.

### Connecting Confluence
1. Copy `mcp-servers.example.json` to `mcp-servers.json`, and `.env.example` to `.env`. Fill in `CONFLUENCE_URL`, `CONFLUENCE_USERNAME` and `CONFLUENCE_API_TOKEN` (an Atlassian API token). Both files are git-ignored.
2. The example uses the community server [mcp-atlassian](https://github.com/sooperset/mcp-atlassian) in **read-only mode**, started with `uvx` (`brew install uv`). Check its README for the tool names in `ENABLED_TOOLS`.
3. Roles that may use it list it in their `agent.md` (`mcp_servers: [confluence]`). `allow` in `mcp-servers.json` lists the tools they can call without asking; keep it read-only.

Other servers (Jira, a database, a company wiki) are added the same way. For a remote server, give a `url` and `headers` instead of a `command`. Secrets are written to a per-run file readable only by you and deleted when the run ends. External servers work with the `claude-code` and `copilot` engines. With the `anthropic` engine, roles get web search and fetch but not MCP servers.

Web access: `web: true` in `agent.md` (the investigator has it):
- **Claude Code:** its WebSearch and WebFetch tools.
- **Copilot:** its built-in GitHub server and URL fetching.
- **API engine:** Anthropic's server-side web search and fetch.

## Editing pipelines (board → Pipelines)

A pipeline only says **who picks up the ticket next, and in what order**. How each role works is in its `agent.md`. On the Pipelines page you can:
- add, remove and reorder phases;
- choose who does each phase and who reviews it;
- set the review rounds and the goal;
- set whether a person signs off after the phase;
- make a phase a **check** that sends failures back to an earlier phase;
- offer **outputs** the requester ticks on a new ticket, and make a phase run **only when** one of its outputs is ticked;
- create, duplicate or delete pipelines.

Saving validates the pipeline and writes `pipelines/<id>.json`. **Tickets in progress keep the version they started with**, and the board notes when the pipeline has changed since; new tickets use the new version.

Three pipelines come with it:
- `software`: the full line above.
- `research`: discovery, then the documents and presentations you choose, then verification (see below).
- `quick-fix`: build and review, then verification.

## Outputs: documents, slides and PDFs (pipeline `research`)

When you create a research ticket, you tick which outputs you want, and you can add a note on audience, tone or length (for example "steering group, no jargon, max 8 slides, colour #00594F"):

| Output | File in `output/<ticket>/` | Made by |
|---|---|---|
| Full report | `report.md` | technical writer |
| Short summary | `summary.md` (one page) | technical writer |
| Glossary | `glossary.md` | technical writer |
| Documents as PDF | `report.pdf`, `summary.pdf`, ... | presenter |
| Slides (PowerPoint) | `slides.pptx` | presenter |
| Slides (PDF) | `slides.pdf` | presenter |

The line is discovery → **Write the documents** (technical writer, reviewed by the product owner) → **Presentations and PDFs** (presenter, reviewed by the technical writer for faithfulness) → business verification. A phase whose outputs you didn't tick is skipped. If you ask only for slides, the presenter works straight from the business context. The writer's documents are the presenter's reference when they exist, but they aren't required.

- **One folder per ticket.** Every document for people goes to `output/<ticket key>/`, for example `output/AF-12/`. Sub-tickets get their own folder. Agents write there as `@output/<file>`. Working files and code stay in the ticket workspace under `data/`. Change the location with `output_dir` in `factory.config.json`.
- **Nothing is lost.** A role cannot overwrite another role's file: the presenter makes new files from the writer's report and never edits it. When a role rewrites its own file after a review, the previous version is moved to `_history/` (for example `summary.v1.md`). `MANIFEST.md` lists every file, who wrote it, in which phase, and how many versions it has.
- **PowerPoint and PDF are made by the factory, not by the model.** The presenter describes the deck as JSON (titles, bullets, tables, quotes, speaker notes) and `build_presentation` lays it out the same way every time. It refuses a slide with too much text and says which slide to shorten or split. `build_pdf` turns Markdown into an A4 PDF. Both are written from scratch in `src/docgen.ts`, with nothing to install and no network. Danish letters (æ ø å) work; images on slides are not supported yet.
- **On the board**, the ticket page has an **Outputs** panel: PDFs preview inline, `.pptx` files download, and earlier versions are listed under "Earlier versions".

To offer outputs in your own pipelines, add `"outputs": [{ "id", "label", "description", "default" }]` to the pipeline and `"when_outputs": ["id", ...]` to the phases that make them. You can also do both on the Pipelines page.

## Department C4 landscape (pipeline `landscape`)

Maps every system and service of a department into a C4 model from Confluence, architecture diagrams (PNG/JPEG included), and the configuration in your local repositories.

```
landscape (parent ticket)                         system-dossier (one sub-ticket per system, in parallel)
 1. scope      landscape_lead → architect → you     a. diagrams  diagram_reader → evidence_checker
 2. survey     landscape_lead: create_subtasks ───▶ b. facts     system_analyst → evidence_checker
               (waits until all sub-tickets done)       writes system.json, checked with c4_build fragment
 3. model      c4_modeler → architect  ◀─── reads @sub/<KEY>/system.json
 4. verify     business_verifier (check) → you
```

**How it stays reliable at scale:**
- **One system per sub-ticket.** Each agent has a small, fresh context and a narrow job: read diagrams, describe one system, or check one dossier. That is how you get 50+ agent runs that still work.
- **Every fact cites its source** (`@repos/...:line`, a Confluence page, a diagram row), and a separate evidence checker opens each citation.
- **Disagreements are kept, not resolved silently.** Diagram versus config disagreements are recorded as conflicts. A relationship is only `confirmed` when config proves it or both systems agree; otherwise it is `likely`.
- **The diagrams are generated by code** (`c4_build`, `src/c4.ts`), not drawn by a model. The tool refuses duplicate ids, links to unknown systems, and elements without evidence. It writes:
  - `c4/context.mmd` (landscape) and `c4/containers/<system>.mmd`, in Mermaid C4; the board draws them;
  - `c4/workspace.dsl` (Structurizr);
  - `c4/index.md`, with all the evidence, conflicts and warnings.

**Images:** `view_image` shows PNG, JPEG, GIF and WebP files to the agent; large ones are shrunk with macOS `sips`. SVG and draw.io files are text, so agents read them directly.

**Your repositories, read-only.** In `factory.config.json`:
```json
"sources": { "repos": "~/code/department-repos", "confluence_export": "~/Downloads/confluence-export" }
```
Roles that list a source in `agent.md` (`sources: [repos]`) can read it as `@repos/...` with list_files, read_file, search_files and view_image. They can never write there.

**Diagrams in Confluence:** agents look at images through the Confluence MCP server if it returns attachments as images. Whether yours does depends on that server. A dependable fallback is to export the Confluence space (Space settings → Export → HTML, which includes attachments), unzip it, and set it as the `confluence_export` source.

**Speed:** dossier roles run up to 6 at once (`concurrency` in their `agent.md`), limited overall by `max_parallel_runs` in `factory.config.json`. For a big department, raise both. With the Claude Code engine, every agent run uses your plan's limits; with many in parallel you will reach them sooner.

## Make it yours

- **New role:** add `agents/<role>/agent.md`. Its settings: `name`, `description`, `model`, `effort`, `max_turns`, `concurrency`, `tools`, `skills`, and `permissions` (one tool per line, such as `run_command: ask`). Restart the factory.
- **New skill:** add `skills/<name>/SKILL.md` with a `name` and a `description` in its frontmatter, then list the skill in a role.
- **New production line:** use the Pipelines page, or add `pipelines/<id>.json` with phases in order. Each phase has a `role` and a `goal`. A work phase can add `review: { role, max_rounds, focus }`; a check phase has `kind: "check"`, `on_fail`, `max_rounds` and `focus`. Any phase can set `human_gate`.
- **Tools:** add a tool in `src/tools.ts`. It needs a zod schema, a default permission and a `run` function. Give it to a role by naming it in that role's `tools`. Prefer a dedicated tool (`create_jira_issue`, `query_db`) over shell commands, because a dedicated tool can be checked, approved and logged.
- **Commands:** `run_command` asks you by default. You can pre-approve safe commands as prefixes in `allowed_commands`, for example `"node --test"`.

## Safety

- **The board listens on 127.0.0.1 only.** It can approve commands, so don't expose it to the network.
- **File tools can't leave the ticket workspace.** Paths that escape it, and symlinks pointing out of it, are refused.
- **`run_command` is not a sandbox.** It runs on your machine as your user, with environment variables stripped. For untrusted work, run the factory inside a container or VM, or remove `run_command` from the roles.

## Taking it to work

- **With Copilot:**
  1. Install Copilot's command-line tool (`npm install -g @github/copilot`, or `gh copilot`) and sign in with `copilot login`.
  2. Set `"provider": "copilot"` and set `copilot.model` to the Claude model name Copilot lists.
  3. Run `npm start`.

  Ask IT whether running Copilot non-interactively from a script is allowed under your company's rules. Copilot's JSON output is less detailed than Claude Code's, so its transcripts show the tool calls and the agent's messages, but not token counts. Copilot's own read-only file tools stay limited to the ticket workspace.

- **Only the model connection changes.** Everything is files and a local SQLite database, and roles, skills and pipelines are plain files you can keep in git.
- **Model access options:**
  - If your company reaches Claude through **Amazon Bedrock, Google Vertex AI or Microsoft Foundry**, the SDK has a client for each with the same `messages.stream` interface. You'd swap the client in `src/provider.ts`, and set `"fallbacks": "off"` there because server-side fallbacks aren't available on those platforms.
  - If it uses a **gateway that speaks the Anthropic Messages API**, set `base_url` in `factory.config.json`. If the gateway rejects `eager_input_streaming`, turn that off.
  - If **GitHub Copilot** is the approved tool where you work, it is usually approved for use in your editor. Whether a program of yours may drive it on its own is a question for your IT or platform team, so check before relying on it.
- **"Info cannot leave the computer" needs a precise answer.** Everything an agent reads is sent to the model provider as part of the prompt: the ticket, files it opens and command output. That is the case with any cloud model, through Copilot too. Make sure the provider route you use is the approved one for that data. The database, workspaces and logs never leave the machine.
- **Budgets and cost:** `budgets.run_usd` and `budgets.ticket_usd` cap spending, and the board shows estimated cost per run and per ticket. Review loops multiply cost, so keep `max_rounds` small.

## Project layout

```
agents/<role>/agent.md      one role: settings + system prompt          (14 built in)
skills/<name>/SKILL.md      instructions a role loads when needed         (13 built in)
pipelines/<id>.json         the production lines                          (software, research, quick-fix, landscape, system-dossier)
src/                        dispatcher, runner, engines, tools, document and C4 generators, server
web/                        the board (plain HTML/JS)
test/                       end-to-end tests with mock agents
examples/                   tickets, a custom role/skill/pipeline, configs, sample output
data/   output/             created at run time, never committed (database, workspaces, documents)
```

## Learning path

1. Run `npm run demo`, create a ticket, and watch it move. Open the runs and read the transcripts: system, brief, tool calls, results.
2. Read `pipelines/software.json`, then one `agent.md`, then `src/dispatcher.ts` (the order and the semaphore) and `src/runner.ts` (one agent loop).
3. Switch to `npm start` with one cheap ticket. Compare the real transcripts with the mock ones.
4. Change a role's instructions and watch its version change on the Team page.
5. Write your own pipeline for a non-software job.

## About the name

"Managed agents" here means agents managed by this harness: roles, a board, a dispatcher and reviews, all on your own computer. It borrows ideas from Anthropic's hosted Managed Agents, such as stored agent configs, outcome grading and the deep-research method. This is an independent project, not affiliated with or endorsed by Anthropic or GitHub.

## License

Not chosen yet. Until a license file is added, all rights are reserved by the author.
