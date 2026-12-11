# Agent Factory

Backend API for building and executing AI agent workflows using a node-graph system.

> **💻 UI:** A web-based UI client is available at [agent-factory-ui](https://github.com/Ursa-Minor-Beta/agent-factory-ui).

> **🐳 One shot Docker Deployment:** For a complete deployment with both API and UI, see [agent-factory-docker-api-ui](https://github.com/Ursa-Minor-Beta/agent-factory-docker-api-ui).

## Features

- **Node Graph Workflows** - Define agents as connected nodes
- **Composable Agents** - Agents can call other agents as sub-workflows or llm-tools
- **Multi-Provider LLM** - Anthropic, OpenAI (Responses API), Ollama, DeepSeek, Groq, Mistral, OpenRouter, Together AI, xAI, plus any OpenAI-compatible endpoint (vLLM, LM Studio, LiteLLM, ...) via custom `baseUrl` (Chat Completions)
- **Remote MCP Servers** - LLM nodes on Anthropic and OpenAI can use tools from remote MCP servers (`mcpServers`), called natively by the provider; auth via `{{secret:KEY}}`
- **Memory System** - Persistent storage with collections, schemas, and CRUD operations
- **Builtin Tools** - LLM function calling for agents, memory, collections, and session notes
  - Agent tools: `create_agent`, `get_agent`, `update_agent`
  - Memory tools: `memory_store`, `memory_search`, `memory_update`, `memory_delete`
  - Collection tools: `create_collection`, `get_collection`, `update_collection`, `list_collections`, `delete_collection`
  - Session tools: `update_session_notes`, `append_session_notes`
  - Schedule tools: `list_schedules`, `get_schedule`, `create_schedule`, `update_schedule`, `delete_schedule`
  - Webhook tools: `list_webhook_templates`, `list_webhooks`, `get_webhook`, `create_webhook`, `update_webhook`, `delete_webhook`, `test_webhook` (dry run)
  - The Agent Builder (editor assistant) uses the schedule and webhook tools to set up triggers for the agent open in the editor
- **Multi-User** - JWT auth + API keys
- **Workspaces** - Organize agents, secrets, collections, and providers into isolated workspaces
- **Streaming Chat** - Start a turn with `POST /api/agents/:id/chat/start`, follow it with `GET /api/runs/:runId/events` (SSE with event ids: reconnect via `Last-Event-ID`, any number of subscribers, continues across human-node pauses). `POST /api/agents/:id/chat/stream` (start + stream in one request) is kept for compatibility
- **Human in the Loop** - `human` nodes pause a run (status `waiting`) until a person answers - also inside sub-agents (agent nodes and LLM agent tools), where the whole run pauses; the run is checkpointed to the database and holds no worker while waiting, survives restarts, and resumes via `POST /api/runs/:id/human-input/:requestId`
- **Agent Schedules** - Run agents automatically: `cron` (5-field, or 6-field with leading seconds at least 10s apart, + `@daily`/`@weekly`/..., timezone-aware, optional `startAt`/`endAt`/`maxRuns`), `once` at a date, or fixed `interval`
  - `sessionMode: "session"` keeps all runs in one chat session (visible in chat UI; recreated if deleted, or continue an existing `sessionId`), `"incognito"` stores only the run
  - Overlap policy (`skip`/`allow`), auto-disable via `stopAfterFailures`, run-now, and upcoming-runs preview
  - Scheduled runs are tagged `triggeredBy.triggerType = "schedule"` and filterable in `/api/executions?scheduleId=...`
- **Encrypted Secrets** - Provider API keys and secrets encrypted at rest (AES-256-GCM), referenced in nodes as `{{secret:KEY}}`
- **Variables** - Plain-text, user-defined values (global or per workspace) usable in any node input as `{{var:KEY}}`
- **File Storage** - Built-in file storage for agent artifacts
- **Export/Import** - Export agents or whole workspaces to JSON (agents called from other workspaces are bundled in), import from file
- **Webhooks** - Public URLs (`GET|POST /hooks/:id/:token`) that start an agent run asynchronously; optional sandboxed JS handler for signature checks, filtering, input shaping and custom responses, with Slack / GitHub / Telegram templates
- **GitHub Sync** - Link agents to GitHub repos with push/pull support
- **Agent Snapshots** - Version history with restore capability
- **Minimal Run Logging** - `settings.minimalRunLogging: true` on an agent stores only statuses, timestamps and usage in its run records (and in all child runs): no inputs, outputs, node state or files, and errors are stored as `"error"`. The result is still returned to the caller (API, chat, parent agent) but is not saved in the database
- **Swagger Docs** - Full API documentation at `/docs`

## Quick Start

### Local Development
```bash
npm install
cp .env.example .env
# Edit .env with your values, set at least MONGODB_URI, ADMIN_EMAIL, ADMIN_PASSWORD
npm run dev
```

### Or Docker

#### Full stack (app + MongoDB)
```bash
cp .env.example .env
# Edit .env with your values, set at least ADMIN_EMAIL, ADMIN_PASSWORD

docker-compose --profile local-db up -d

# Rebuild after code changes
docker-compose --profile local-db up -d --build
```

#### App only (set external MONGODB_URI in .env)
```bash
cp .env.example .env
# Edit .env with your values, set at least MONGODB_URI, ADMIN_EMAIL, ADMIN_PASSWORD

docker-compose up -d

# Rebuild after code changes
docker-compose up -d --build 
```

Open http://localhost:3000/docs for full API documentation.

## First Run

On startup, the server creates:
- **Admin user** from `ADMIN_EMAIL` / `ADMIN_PASSWORD` env vars
- **Agent Builder** - System agent that assists inside the UI agent editor
- **Default agent** - Simple `Input → LLM → Output` workflow


## Node Types

| Type | Description |
|------|-------------|
| `input` | Workflow entry point with schema (field types: `string`, `number`, `boolean`, `enum` with predefined `options`) |
| `output` | Workflow exit point |
| `llm` | LLM call (OpenAI, Anthropic, Ollama); `provider` and `model` accept templates (e.g. `{{var:MODEL}}`); `extraParams` deep-merges provider-specific fields into the request (e.g. `{"reasoning": {"effort": "high"}}`, `null` removes a field); `mcpServers` connects remote MCP servers called natively by the provider (anthropic, openai); `messages` passes an explicit `[{role, content}]` history (array or template like `{{node:id.messages}}`) instead of the session history |
| `http` | HTTP/API requests with SSE streaming support |
| `js` | JavaScript code execution; `input` accepts `{{node:...}}`, `{{var:KEY}}` and `{{secret:KEY}}` (secret values are not saved in persisted `input` state); helpers `hmacSha256(secret, value)`, `safeEqual(a, b)`, `now()` (unix seconds) |
| `agent` | Execute sub-agent; `agentId` accepts templates (e.g. `{{node:js-1.output}}`); `continueOnError` returns sub-agent failures in the `error` output (output `null`) instead of failing the workflow |
| `branch` | Conditional branching (if-else) |
| `memory-store` | Store data in memory collection |
| `memory-search` | Search/retrieve memory records |
| `memory-update` | Update existing memory records |
| `memory-delete` | Delete memory records |
| `human` | Pause for human input: `prompt` (templates allowed), optional `choices` (e.g. `["approve", "reject"]`); outputs `choice`, `data`, `respondedBy`, `respondedAt`. Also inside sub-agents |

Any non-input/output node can be disabled by setting `"disabled": true` on the node (next to `id`/`type`). Disabled nodes are skipped at runtime (status `skipped`, reason `Node disabled`), and nodes that depend on them are skipped as well.

Get full node documentation: `GET /api/nodes`

## Workspace Scoping

Workspaces provide isolation for organizing resources. Secrets, variables, collections (memory schemas), and provider configurations can be scoped to a workspace or kept global.

### Scope Resolution

When an agent runs, it has access to:
- **Global resources** (no workspaceId) - Available to all agents
- **Workspace resources** - Only available to agents in that workspace

If the same name exists in both scopes, **workspace takes precedence** over global.

Sub-agents (Agent node or agent tool calls) always run with **their own** workspace scope, not the caller's: an agent in workspace A calling an agent in workspace B gets B's secrets, variables and collections (plus global). Agents without a workspace get global resources only.


## Scripts

```bash
npm run dev      # Development with hot reload
npm run build    # Build for production
npm run start    # Run production build
npm run lint     # Run ESLint
```

## Usage

### Authentication

**Login**
```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email": "admin@example.com", "password": "your-password"}'

# Use token in requests
curl http://localhost:3000/api/agents -H "Authorization: Bearer <accessToken>"
```

**Option: create API Key**
```bash
# Create API key (one-time)
curl -X POST http://localhost:3000/api/auth/api-keys \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{"name": "My Key"}'

# Use in requests
curl http://localhost:3000/api/agents -H "X-API-Key: af_live_..."
```

**Option: use httpOnly cookies (for browsers)**
```bash
# Login sets cookies automatically
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email": "...", "password": "..."}' \
  -c cookies.txt

# Cookies sent automatically
curl http://localhost:3000/api/agents -b cookies.txt

# Logout clears cookies
curl -X POST http://localhost:3000/api/auth/logout -b cookies.txt -c cookies.txt
```

### Configure LLM Provider

```bash
curl -X POST http://localhost:3000/api/providers \
  -H "X-API-Key: af_live_..." \
  -H "Content-Type: application/json" \
  -d '{"provider": "openai", "name": "OpenAI", "isDefault": true, "config": {"apiKey": "sk-..."}}'
```

### Chat with Agent by id

```bash
# Start conversation (auto-creates session)
curl -X POST http://localhost:3000/api/agents/:id/chat \
  -H "X-API-Key: af_live_..." \
  -H "Content-Type: application/json" \
  -d '{"message": "Hi!"}'

# Continue conversation
curl -X POST http://localhost:3000/api/agents/:id/chat \
  -H "X-API-Key: af_live_..." \
  -H "Content-Type: application/json" \
  -d '{"message": "Add error handling", "sessionId": "<sessionId>"}'

# Streaming: start the turn, then follow its events
curl -X POST http://localhost:3000/api/agents/:id/chat/start \
  -H "X-API-Key: af_live_..." -H "Content-Type: application/json" \
  -d '{"input": {"message": "Hi!"}}'          # -> { runId, sessionId, isNewSession }
curl -N http://localhost:3000/api/runs/<runId>/events -H "X-API-Key: af_live_..."
```

Run events: `status`, `subagent-status`, `tool-call`, `client-tool-call` (answer via `POST /api/runs/:id/tool-results`), `waiting` (paused on human nodes - the stream stays open), `done` (chat result: `response`, `files`, `cancelled`), `error`. Every event has an `id`; after a disconnect reconnect with `Last-Event-ID` (or `?after=<id>`) to get only missed events. Events are kept 10 minutes after the run settles; after that the stream reports the stored run state.

### Schedule an Agent

```bash
# Every weekday at 09:00 Berlin time, continuing one chat session
curl -X POST http://localhost:3000/api/schedules \
  -H "X-API-Key: af_live_..." \
  -H "Content-Type: application/json" \
  -d '{
    "agentId": "<agentId>",
    "name": "Morning digest",
    "trigger": { "type": "cron", "expression": "0 9 * * mon-fri" },
    "timezone": "Europe/Berlin",
    "input": { "message": "Summarize yesterday" },
    "sessionMode": "session",
    "stopAfterFailures": 5
  }'

# Other triggers
#   { "type": "once", "at": "2026-12-24T10:00:00Z" }
#   { "type": "interval", "everyMs": 5400000, "anchorAt": "2026-11-10T08:00:00Z" }

# Preview next run times, run now, list scheduled runs
curl -X POST http://localhost:3000/api/schedules/preview -H "X-API-Key: af_live_..." -H "Content-Type: application/json" \
  -d '{"trigger": {"type": "cron", "expression": "0 0 1 * *"}, "timezone": "UTC", "count": 3}'
curl -X POST http://localhost:3000/api/schedules/<id>/run -H "X-API-Key: af_live_..."
curl "http://localhost:3000/api/executions?scheduleId=<id>" -H "X-API-Key: af_live_..."
```

### Trigger Agent via Webhook

```bash
# Create a webhook (response contains the public URL); "template" is optional: slack | github | telegram
curl -X POST http://localhost:3000/api/webhooks \
  -H "X-API-Key: af_live_..." \
  -H "Content-Type: application/json" \
  -d '{"agentId": "<agentId>", "name": "Slack bot", "template": "slack"}'

# Call it from anywhere - returns 202 { runId } by default
curl -X POST "<url>" -H "Content-Type: application/json" -d '{"event": "paid"}'
# GET works too (no body; pass data in the query string)
curl "<url>?event=paid"
```

Without a handler the agent receives `{ body, headers, query }` (`Authorization`/`Cookie` headers are stripped).

A **handler** is sandboxed JS that runs on every request before the agent:

```js
// request: { method, headers (lower-case), query, body (parsed JSON/form/text), rawBody }
// ctx: { secrets, vars, hmacSha256(secret, data), safeEqual(a, b), now(), runAgent(input), isDuplicate(key) }
async function handle(request, { runAgent, isDuplicate }) {
  if (await isDuplicate(request.headers['x-delivery-id'])) return { status: 200 }; // seen within 10 min

  runAgent({ text: request.body.text });                 // fire-and-forget: run starts, handler continues

  const r = await runAgent({ text: request.body.text }); // wait: { runId, status, output, error }
  return { status: 200, body: { answer: r.output?.response } };
}
// Return { status?, headers?, body? } or nothing: default is 202 { runId } if a run started, else 200.
```

Handler time limit excludes time spent waiting on `runAgent()`; a wait longer than `WEBHOOK_RUN_WAIT_TIMEOUT_MS` returns `status: 'running'`. Max 10 runs per request.

- `GET /api/webhooks/templates` - Slack, GitHub, Telegram handlers (signature check, URL verification/ping, bot/retry filtering) and the secrets they need
- `POST /api/webhooks/:id/test` - dry-run the handler with `{ method, headers, query, body }`, returns `{ response, runs, logs, error }` (no runs are started)
- `POST /api/webhooks/:id/rotate` - new URL token

See http://localhost:3000/docs for full API documentation.

### Human in the Loop

Add a `human` node and route on its answer with a `branch` node (`{{node:approve.choice}}`):

```json
{ "id": "approve", "type": "human", "data": { "prompt": "Send this reply?\n\n{{node:draft.text}}", "choices": ["approve", "reject"] } }
```

When the run reaches it, nodes that don't depend on it still run, then the run gets status `waiting` and lists the open requests in `waitingFor` (`GET /api/executions?status=waiting` is an inbox). Chat responses carry the same list as `waiting`, the run's event stream sends a `waiting` event, and the chat history gets an assistant message with `status: "waiting"` and `waitingFor` (replaced by the reply once the run finishes).

```bash
# Answer - the run resumes in the background (202); GET /api/runs/:id/events streams the rest
# <requestId> = run.waitingFor[].id
curl -X POST http://localhost:3000/api/runs/<runId>/human-input/<requestId> \
  -H "X-API-Key: af_live_..." -H "Content-Type: application/json" \
  -d '{"choice": "approve", "data": {"note": "lgtm"}}'
```

- The paused run is stored as a checkpoint (node outputs, branch state, agent snapshot) - edits to the agent don't affect it; secrets, variables and providers are resolved again on resume
- Human nodes inside sub-agents (agent nodes, including batch mode, and LLM agent tools) pause the top-level run: its `waitingFor` lists the nested request with `runId` (the sub-agent run) and `path` (`[callerNodeId, agentName, ..., nodeId]`). Answer it on the top-level run - every level resumes where it stopped (agent tools continue the LLM tool loop with the sub-agent's result)
- Parallel requests are answered one at a time; the run pauses again until all are answered. A second answer to the same request returns `409`
- Cancel a waiting run with the usual cancel endpoints
- Chat runs: the waiting message is replaced by the reply when the resumed run finishes (persisted sessions), and `done` on the event stream carries the chat result
- Not supported: client tools after resume (no UI stream is attached)


## Environment Variables

```bash
# Server
PORT=3000
HOST=0.0.0.0
NODE_ENV=development
TRUST_PROXY=0                  # Reverse proxy hops whose X-Forwarded-For is trusted for the client IP (default: 0; set 1 behind Caddy/Nginx)

# CORS (optional - leave empty to allow all origins)
ALLOWED_ORIGINS=http://localhost:3000

# MongoDB
MONGODB_URI=mongodb://localhost:27017/agent-factory

# JWT
JWT_SECRET=your-secret-key
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d
AUTH_LOGIN_MAX_ATTEMPTS=5      # Login attempts per email + IP per window, reset on success; 10x that per email across all IPs (default: 5)
AUTH_LOGIN_WINDOW_MS=900000    # Login attempt window (default: 15 min)

# Encryption (for provider API keys)
# Generate: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
ENCRYPTION_KEY=your-32-byte-hex-key

# Admin (REQUIRED)
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=your-secure-password
ADMIN_NAME=Admin

# System agents (optional)
REFRESH_SYSTEM_AGENTS_ON_START=false  # Overwrite system agents with latest definitions on startup, keeps LLM provider/model (default: false)

# Agent Versions (optional)
AGENT_MAX_SNAPSHOTS=50  # Maximum snapshots per agent (default: 50)

# Workflow Engine (optional)
ENGINE_DEFAULT_PARALLEL_NODES=2  # Default max nodes run in parallel per run, 1 = sequential (default: 2)
LLM_CLIENT_TOOL_TIMEOUT_MS=60000  # How long a run waits for the UI to answer a client tool call (default: 60000)
WEBHOOK_PUBLIC_BASE_URL=https://api.example.com  # Base URL used to build webhook trigger URLs
WEBHOOK_MAX_BODY_BYTES=1048576  # Max webhook request body size (default: 1 MB)
WEBHOOK_RATE_LIMIT_PER_MINUTE=60  # Max triggers per webhook per minute (default: 60)
WEBHOOK_HANDLER_TIMEOUT_MS=60000  # Custom webhook handler time limit (default: 60000)
WEBHOOK_HANDLER_MEMORY_MB=32  # Custom webhook handler memory limit (default: 32)
WEBHOOK_RUN_WAIT_TIMEOUT_MS=60000  # Max time `await ctx.runAgent()` waits for the agent (default: 30000)

# Agent Scheduler (optional)
SCHEDULER_POLL_INTERVAL_MS=15000    # Max delay between checks for due schedules (default: 15000)
SCHEDULER_MAX_CONCURRENT_RUNS=3     # Max scheduled runs executing at the same time (default: 3)
```



## Licence

Apache 2.0 — see [LICENSE](LICENSE).
