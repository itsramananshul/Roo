# Implementation Plan (V1)

## Phase 0 — Audit (completed baseline)
- [x] Clone/inspect repo, read README/CONTRIBUTING/agent docs, inspect claw-server/claw-app/server/app/crates.
- [x] Confirm git remotes (origin=fork, upstream=browseros-ai), create develop.
- [x] Identify integration points: claw-server (Rust control plane), claw-app (neo UI), apps/app sidepanel (existing chat UI), apps/server (provider factory/chat), harness-integrations (OpenCode MCP config).
- [x] Baseline toolchain present: rustc/cargo/bun/go/opencode v2.4.5.

## Phase 1 — OpenCode runtime integration (in progress)
1. Add persistent project docs/checklists (docs/project/*).
2. Add OpenCode runtime manager (Rust, claw-server service):
   - detect opencode binary / version, configurable path
   - spawn managed opencode serve (loopback, random/free port, isolated config/data dirs)
   - health check + startup wait + crash detection/restart hooks
   - graceful shutdown + process cleanup
   - app-managed config (no user global config mutation)
3. Add OpenCode client (HTTP) for: health, models/providers discovery, sessions, messages, cancel, events/stream (per actual v2 API).
4. Expose runtime status/control API endpoints under /api/v1/opencode/* (status/start/stop/restart/models).
5. Add minimal assistant backend session API that proxies to OpenCode (Ask/Agent mode flag, model selection, streaming).
6. Wire browser tool access through existing BrowserOS MCP server (local) with backend permission enforcement.
7. Tests: unit tests for config/command building/process lifecycle; integration smoke with mock/local opencode where feasible.

## Phase 2 — Native AI interface
- New assistant sidebar entrypoint in claw-app extension (toolbar + sidepanel) sharing state with full workspace route.
- Chat UI: streaming markdown/code/citations, conversation list/search/rename/delete, model selector, Ask/Agent toggle, stop/regenerate/edit-resend.
- Context attach: active tab, selected tabs, selection text, screenshots/files (permissioned).
- Live agent activity + permission approval UI.

## Phase 3 — Multi-agent system
- Orchestrator service: task decomposition, create child agent sessions, bounded parallel execution, per-agent workspace/tab group, progress events, cancel/pause/resume/takeover.
- Agent dashboard + hierarchy + per-agent conversation view.
- Result synthesis + source references; budgets/retries/loop detection.

## Phase 4 — Memory & persistence
- SQLite schema/migrations for conversations/messages/tasks/agents/memory/approvals/devices.
- Memory extraction/retrieval (structured + FTS), settings UI, export/import/delete, no secrets.
- Persist/restore conversations/tasks; distinguish interrupted vs running.

## Phase 5 — Remote access & mobile
- Authenticated remote gateway (localhost/private net), pairing QR/code, device registry/revocation.
- WS/SSE event stream + state resync; mobile-responsive PWA.
- Remote chat/task/agent monitor/approvals.

## Phase 6 — Stability & release
- Security hardening/tests (prompt injection, permissions, cross-agent isolation, remote auth).
- E2E/manual test scripts for acceptance criteria; perf/resource checks.
- Docs, build/package verification, known limitations.

## Implementation notes / risks
- OpenCode v2 API must be verified against installed opencode v2.4.5 (opencode serve / opencode api / docs).
- Avoid breaking existing claw-server MCP/audit flows; add new modules behind routes.
- Keep OpenCode browser sessions isolated from user coding sessions/config.
- Windows-first dev environment; use cross-platform Rust/process handling.
