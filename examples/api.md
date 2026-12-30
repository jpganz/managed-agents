# Driving the factory from scripts (HTTP API)

The board is a thin page over a JSON API on `http://localhost:8700`. The API listens on 127.0.0.1 only. Anything the board does, a script or another AI assistant can do with `curl`. Start the factory first: `npm run demo` (mock agents) or `npm start` (real agents).

## Create a ticket

```bash
curl -s -X POST localhost:8700/api/tickets -H 'Content-Type: application/json' \
  -d @examples/tickets/research-decision.json
# -> { "id": 12, "key": "AF-12", "status": "queued", ... }
```

Or `npm run ticket -- examples/tickets/research-decision.json`.

| Field | Required | Meaning |
|---|---|---|
| `title`, `description` | yes | The request, written as you would to a team |
| `acceptance` | no | Acceptance criteria, one per line |
| `pipeline` | no | Pipeline id: `research`, `software`, `quick-fix`, `landscape`, or your own. Defaults to the first one |
| `priority` | no | 1 high, 2 normal (the default), 3 low |
| `outputs` | no | Output ids the pipeline offers. For `research`: `long`, `short`, `glossary`, `doc_pdf`, `slides_pptx`, `slides_pdf`. Defaults to the ones marked `default` |
| `output_notes` | no | Audience, tone, length or colour for the outputs |

## Follow it

```bash
curl -s localhost:8700/api/tickets/12 | jq '.ticket | {key, status, phase, human_kind, human_reason}'
curl -s localhost:8700/api/board | jq '.tickets[] | {key, status, phase}'
curl -N localhost:8700/api/stream     # live server-sent events: change, event, delta
```

`GET /api/tickets/:id` also returns:
- the thread (`comments`), runs and workspace `files`;
- `output.files`: every file in `output/<KEY>/` with who wrote it and how many versions;
- `questions`, when the investigator is waiting for answers.

## When it waits for you (`status: "awaiting_human"`)

The ticket's `human_kind` says why it is waiting:

| `human_kind` | What to send |
|---|---|
| `clarification` | Answers to the investigator's questions, in order: `POST /api/tickets/12/answers` with `{"answers": ["...", "..."]}` |
| `gate` | Sign-off: `POST /api/tickets/12/decision` with `{"action": "approve"}` (or `send_back` with a `note`) |
| `blocker` | An answer, then resume: `{"action": "resume", "note": "Use the EU region"}` |
| `rounds`, `failure`, `budget` | `{"action": "resume"}` to retry or allow another round, `approve` to accept as is, `cancel` to stop |

```bash
curl -s -X POST localhost:8700/api/tickets/12/answers -H 'Content-Type: application/json' \
  -d '{"answers": ["The steering group", "A go/no-go this month"]}'
curl -s -X POST localhost:8700/api/tickets/12/decision -H 'Content-Type: application/json' \
  -d '{"action": "approve", "note": "Yes, that is the question"}'
```

A tool with permission `ask`, such as `run_command`, waits for approval:

```bash
curl -s localhost:8700/api/board | jq '.approvals'
curl -s -X POST localhost:8700/api/approvals/3 -H 'Content-Type: application/json' -d '{"approve": true}'
```

## Get the results

```bash
# a text file from the workspace, or from the output folder with the @output/ prefix
curl -s 'localhost:8700/api/tickets/12/file?path=@output/summary.md' | jq -r .content
# binary files: PDF, PowerPoint, images
curl -s -o slides.pptx 'localhost:8700/api/tickets/12/raw?path=@output/slides.pptx'
curl -s -o report.pdf  'localhost:8700/api/tickets/12/raw?path=@output/report.pdf&download=1'
```

The files are also on disk in `output/AF-12/`.

## Other endpoints

| Method and path | Does |
|---|---|
| `GET /api/factory` | Engine, config, roles, skills, pipelines and MCP servers |
| `GET /api/runs/:run_id` | One run's full transcript: brief, thinking summaries, tool calls, results |
| `POST /api/tickets/:id/comments` | Add a comment as a person (`{"body": "..."}`). Agents read the latest notes in their brief |
| `POST /api/dispatcher/pause`, `/resume` | Stop or restart the dispatcher from starting new runs |
| `GET`, `POST /api/pipelines`; `PUT`, `DELETE /api/pipelines/:id` | Read and edit pipelines. They are validated, and tickets in progress keep their version |
