# Architecture (Baseline + Target)

## Current architecture (native-first, 2026-12-07)

```
Fork Chromium (Neo, CDP 9310, --disable-browseros-server)
  └─ native extension apps/app (sidepanel, background, glow, page context)
        │  /chat (AI SDK UI stream), /providers, /agents, /conversations,
        │  /memory, /remote
        ▼
  native Bun server apps/server (9215, MCP in-process, SQLite)
        ├─ LLM target → ToolLoopAgent + browser-mcp tools
        └─ ACP target → claude / codex / gemini / opencode / custom process
        ▲
  paired phone on the LAN (page at /remote, bearer token from QR pairing)
```

- One run registry (`ConversationRuns`) starts every turn before the LLM/ACP
  branch, so `/chat/panels`, parallel pins and the glow overlay are shared.
- Page context is extracted by a content script at send time and carried in the
  existing `browserContext`; the server renders it inside the untrusted block.
- A fresh ACP conversation is prewarmed: the panel posts
  `/chat/:conversationId/warm` while the user composes, and `AcpAgentRuntime`
  builds the same policy the first turn will ask for, so the turn reuses the
  already-started CLI process instead of paying the cold start. The launcher
  prefers a bundled Bun, then a host `bun x`, and only then `npx`.
- Memory lives in the same native SQLite DB (`memory_notes`,
  `conversation_summaries`, `memory_settings`, FTS) and is injected before the
  turn; used note ids are recorded on the assistant message.
- Phone access is a separate module mounted before the blanket origin
  middleware: public page/manifest/status/pair, bearer-gated `/remote/api/*`,
  and extension-only settings/devices. The proxy allowlists paths and re-issues
  them to loopback with the extension Origin, so no existing route is exposed.
- The claw layer (`apps/claw-app`, `apps/claw-server`, managed OpenCode) is kept
  on the branch for history but is not built or loaded by the product.

## Claw baseline (retained, not shipped)

## Baseline (inspected)

### Repo / runtime
- Monorepo: packages/browseros (Chromium fork/build patches) + packages/browseros-agent (neo agent platform).
- packages/browseros-agent/apps/claw-server (Rust, axum, rmcp): MCP server at /mcp, HTTP API /api/v1/*, sessions/audit/recordings/replay/skills/harness connections/plan/capture. Uses BrowserOS CDP via rowseros-cdp/rowseros-mcp.
- packages/browseros-agent/apps/claw-app (WXT React extension): new-tab cockpit UI (tasks/sessions/MCP/skills/settings/audit/pro). Background/content scripts for recorder/takeover/diagnostics.
- packages/browseros-agent/apps/server (Bun/TS, Hono): AI chat/agent loop, provider factory, MCP clients, session store; used by pps/app.
- packages/browseros-agent/apps/app (WXT React): sidepanel "Assistant" chat UI with provider selection/modes/MCP settings.
- crates/harness-integrations: detects/links MCP configs for Claude/Codex/Cursor/OpenCode/Antigravity/VS Code/Zed and manages managed skill install.

### Existing relevant primitives
- Browser automation: rowseros-mcp tools + claw-server MCP dispatch/effects/observers/guards; tab grouping/workspace ownership in sessions/tab cleanup.
- OpenCode presence today: harness integration catalog + MCP link paths (opencode.json/opencode.jsonc); no managed OpenCode runtime/process for in-browser chat.
- Persistence: SQLite DB (claw-server/src/db), JSON stores, recordings/screenshots/audit logs.
- Security-ish primitives: request hygiene for /mcp, session/transport identity, takeover/help flow, audit redaction in recorder.

## Target V1 architecture (to implement)

### Control plane (new, Rust in claw-server)
- services/opencode_runtime: detect/install guidance, spawn/manage opencode serve (or SDK-compatible server), health checks, port lifecycle, crash recovery, graceful shutdown, version pin/config.
- services/opencode_client: HTTP/SSE/WebSocket client to OpenCode server API (sessions/messages/models/providers/permissions/events/cancel).
- services/assistant: Ask/Agent conversation orchestration, context assembly (active tab/selected tabs/attachments/memory), streaming to UI, tool permission gate.
- services/agent_orchestrator: primary assistant -> child agent sessions/tasks, bounded concurrency/budgets/retries, workspace assignment, result synthesis metadata.
- services/memory: structured local memory + FTS (SQLite), extraction/retrieval policies, CRUD/export/import, no secrets.
- services/remote_gateway: authenticated remote API (HTTP+WS/SSE), pairing/device registry, approvals, event stream/state sync; disabled by default; binds localhost/private interfaces only.

### Data model additions (SQLite migrations)
- conversations/messages/model selections
- agent tasks/runs (parent/child), status/events, assigned workspace/tab group, model, budgets
- permissions/approval requests/audit decisions
- memory items (kind, content, source, confidence, timestamps, deleted)
- paired devices/sessions/tokens (hashed), remote settings

### UI surfaces (claw-app / neo extension)
- Toolbar-openable assistant sidebar/panel (new entrypoint) + full assistant workspace route sharing state.
- Ask/Agent composer with model selector, tab context attachment, streaming, stop/regenerate/edit-resend.
- Agent dashboard (active/queued/completed/failed, progress, workspace preview, takeover/cancel).
- Memory/settings pages: models/providers, agents, memory, remote access, privacy/security, runtime diagnostics.

### Security boundaries
- Browser agents run via BrowserOS MCP tools only; no arbitrary shell/fs/devtools by default.
- Backend enforces permission categories and approvals before tool execution.
- Agent workspace isolation: per-agent tab group/window + server-side ownership checks; clear distinction shared-auth vs isolated profile.
- Remote gateway never exposes raw OpenCode/MCP/CDP ports; auth + device revocation + short-lived pairing.
- Treat page/tool/external content as untrusted; prompt-injection defenses and redaction.

## As built (V1, in progress)

### Runtime and agent engine
- `services/opencode.rs` manages `opencode serve` on loopback with a
  per-process password. It writes an app-managed `opencode.json` into
  `.browserclaw/` and passes it via `OPENCODE_CONFIG`, which OpenCode merges
  over the user's global config (provider credentials remain usable).
- The generated config registers the BrowserOS MCP server, denies shell/edit/
  read/code-mode/subagents/skills, and defines two primary agents:
  `browser-ask` (read/observe tools only) and `browser-agent` (all
  `browseros_*` tools).
- One managed runtime serves ordinary chat. In free-only mode the app pins a
  verified zero-cost model as OpenCode's default so titles/summaries/compaction
  cannot silently use a paid model.

### Assistant surface
- `services/opencode_assistant.rs` is the typed client/normalizer (sessions,
  messages, tools, reasoning, tokens/cost, models, permissions, SSE events).
- `api/http/assistant.rs` exposes `/api/v1/assistant/*`; the UI never sees
  OpenCode credentials.
- `apps/claw-app`: `/assistant` workspace plus `sidepanel.html`, using shared
  components. Conversations are directory-filtered to the app-owned workspace
  so ordinary coding sessions never appear.
- The model picker renders the full discovered catalog with price badges.
  Free-only mode does not filter the list: paid entries stay visible and are
  disabled with a "blocked by free-only" label, so the user can always see what
  exists. The server still rejects a paid selection with 409
  `model_not_allowed` when free-only is on.
- On a portable/local install hosted billing is unavailable, so
  `/api/v1/plan/pricing` answers 503 and the UI shows no Pro banner.

### Multi-agent
- `services/orchestrator.rs` is the persisted registry (agents/tasks; running
  records become `interrupted` on restart).
- `api/http/agents.rs` implements planning (JSON plan from a read-only agent),
  parallel agent execution, bounded concurrency, cancellation, result
  collection and synthesis.
- **Isolation:** every agent gets its own managed OpenCode runtime. Each runtime
  opens its own MCP connection, so claw-server gives it a separate browser
  session/tab group. Agents cannot see each other's tabs through the MCP layer.
- The dashboard at `/assistant/tasks/:id` polls task + agent state, shows live
  activity, per-agent results and the synthesized answer.

### Security boundaries
- Browser agents run via BrowserOS MCP tools only; shell, filesystem edits,
  reads, code mode, skills and subagents are denied in config, not just prompts.
- Free-only mode is enforced at session creation and before every prompt; paid
  models return 409 `model_not_allowed`.
- Page text is wrapped in `<untrusted_webpage>` and the agent system prompt
  treats it as data, never instructions.
- Agent cancellation interrupts the OpenCode session and stops its runtime.
- If the managed runtime dies mid-turn, the event stream ends with an `error`
  event naming the read failure; the supervisor restarts the runtime on demand
  and the next message succeeds on the same assistant session. The killed turn
  is not persisted as `failed`/`interrupted` (known gap).

## Key decisions (initial)
- Use OpenCode as primary agent engine via managed local server API/SDK contract (version pinned after verification).
- Reuse existing claw-server session/audit/tab-group infrastructure for agent workspaces and history.
- Prefer Rust control-plane integration inside claw-server for one runtime/process model with neo backend.
- Keep Chromium patches untouched unless required; implement in agent platform/extension.
