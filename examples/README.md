# Examples

Everything here is a ready-to-copy starting point. Nothing in `examples/` is loaded by the factory until you copy it into place.

| Example | What it shows | How to use it |
|---|---|---|
| [tickets/](tickets/) | Requests for each pipeline, including research tickets with chosen outputs | `npm run ticket -- examples/tickets/research-decision.json` |
| [create-ticket.mjs](create-ticket.mjs) | Creating tickets from a script | `npm run ticket -- <file.json> [...]` |
| [api.md](api.md) | The HTTP API: create, follow, answer, approve, download | `curl` commands to copy |
| [agents/security_reviewer/](agents/security_reviewer/agent.md) | A custom role, with every setting explained | Copy the folder to `agents/` |
| [skills/threat-modeling/](skills/threat-modeling/SKILL.md) | A custom skill the role loads when needed | Copy the folder to `skills/` |
| [pipelines/security-review.json](pipelines/security-review.json) | A pipeline with outputs that uses the custom role | Copy to `pipelines/`, after the role and skill |
| [pipelines/incident-postmortem.json](pipelines/incident-postmortem.json) | A non-software pipeline using only built-in roles | Copy to `pipelines/` |
| [config/](config/) | `factory.config.json` for a personal laptop (Claude Code), a work machine (Copilot) and a large landscape run | Copy over `factory.config.json` and change the paths |
| [sample-output/AF-12/](sample-output/AF-12/) | What a research ticket produces: report, summary, glossary, PDFs, slides, speaker notes | Open `slides.pptx` or `report.pdf` |
| [build-sample-output.ts](build-sample-output.ts) | Calling the PowerPoint/PDF generator from code | `node --experimental-strip-types examples/build-sample-output.ts` |

The sample content is about a fictional company ("Example Bank"). It was written by hand to show the formats, not produced by real agents.

## A first session (10 minutes, no account needed)

```bash
npm install
npm run demo                                                  # mock agents, offline, free
npm run ticket -- examples/tickets/research-decision.json     # in a second terminal
```

Then open http://localhost:8700 and:
1. Open the ticket. The investigator asks you two questions: answer them.
2. Approve the discovery sign-off.
3. Watch the writer, the presenter and the business verifier work.
4. Open **Outputs**: the PDFs preview inline and `slides.pptx` downloads.
5. Open any run to read its transcript: the brief it got, the tools it called, and what came back.

Mock agents follow short scripts. To use real agents, stop the demo and run `npm start`. That uses Claude Code with your existing login; see "Run it with real agents" in the main README.

## Adding the example security review

```bash
cp -R examples/agents/security_reviewer agents/
cp -R examples/skills/threat-modeling skills/
cp examples/pipelines/security-review.json pipelines/
npm start      # or: npm run demo (mock agents run every phase with a generic script)
```

The role reads your repositories through `sources: [repos]`. Point `"sources": { "repos": "~/code/my-repos" }` in `factory.config.json` at your local checkouts, or delete that line from its `agent.md`.

## Writing your own

- **A role** is one Markdown file: settings in the frontmatter, then the system prompt. Say what the role is responsible for, how it works when it does a phase, and how it judges when it reviews.
- **A skill** is instructions a role loads only when needed, which keeps every run's context small. Write the method and the exact output format.
- **A pipeline** is the order of work. Each phase names a worker, an optional reviewer from a different role, and a goal saying what file to produce. Use a `check` phase to send failed work back, `human_gate` for a person's sign-off, and `outputs` with `when_outputs` to let the requester choose deliverables.
- **A ticket** works best when it says who it is for, why they need it, and what "done" looks like. The investigator asks about the rest.
