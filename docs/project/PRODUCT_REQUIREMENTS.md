# Product Requirements (V1)

## Goal
Transform BrowserOS neo (fork) into a stable, local-first, model-independent AI browser with an integrated assistant, OpenCode-powered agent runtime, autonomous browser control, parallel agents, persistent memory, and secure remote mobile control.

## Source of truth
- Master prompt in this session (2026-12-07).
- Upstream BrowserOS neo codebase in this repository (packages/browseros-agent, packages/browseros).

## V1 scope (must ship)
- Native integrated AI assistant sidebar/panel in browser UX (Ask + Agent modes).
- OpenCode runtime managed by app (no external terminal/manual MCP JSON).
- Dynamic model/provider selection (OpenCode models, local/cloud providers, custom OpenAI-compatible endpoints where supported).
- Reliable autonomous browser interaction via existing BrowserOS MCP/CDP infrastructure.
- Dynamic multi-agent creation/delegation/parallel execution with independent browser workspaces and per-agent context.
- Persistent personal memory + conversation/task history + restart recovery.
- Secure remote control from mobile (pairing, live monitoring, task execution, approvals).
- Strict free-only mode, usage/cost tracking/controls.
- Backend-enforced security, agent isolation, granular permissions.
- Polished, responsive, production-quality UX.

## Explicit V2 deferrals
- Scheduled/recurring routines, marketplace, mandatory cloud sync, native iOS/Android apps, proprietary cloud relay, voice assistant, social features, subscription billing, unnecessary Chromium engine rewrites.

## Constraints
- Reuse existing BrowserOS/OpenCode/T3 Code architecture where possible.
- Preserve existing browser functionality and upstream compatibility.
- No mandatory cloud infra or paid inference.
- No fake/simulated features; verify end-to-end.
- Do not expose raw OpenCode server / MCP / CDP / privileged APIs publicly.
- Remote access disabled by default.

## Acceptance criteria (V1)
Mapped to master prompt tests 1-13: native assistant, current-page understanding, browser automation, parallel agents, manual agent creation, persistent memory, conversation persistence, remote phone control, remote approval, free-only execution, security, failure recovery, normal browsing during agent runs.

## Current product (native-first, 2026-12-07)
- The product is the native BrowserOS assistant: `apps/app` (extension) +
  `apps/server` (Bun/Hono, AI SDK agent, browser MCP tools, ACP runtime). The
  claw layer and managed OpenCode remain on the branch but are not built or
  loaded; zero-cost/free-only is gone from the product.
- Side panel opens on demand (Alt+A or the toolbar) and keeps running server-side
  while the user browses. Each conversation is pinned to its agent/model and
  several run in parallel.
- One picker covers native LLM providers and every connected CLI agent (Claude
  Code, Codex, Gemini `gemini --acp`, OpenCode `opencode acp`, custom ACP);
  ACP models are loaded lazily and cached.
- Modes are auto / manual / full access, default full access, with no
  per-action prompts. Manual only acts on explicit orders; full access reaches
  every native MCP capability, including opening as many tabs as needed, plus
  filesystem/shell for the LLM target.
- Page awareness matches Comet: active-tab visible text, headings and metadata
  on every submit; `@` mentions any tab in the window; AX tree only when acting.
- Personal memory is local SQLite: auto-learned and explicit notes, history
  search retrieval, inspect/search/pin/delete, provenance in answers,
  independent settings, per-conversation toggle, incognito off, stale
  preferences overwritten.
- Phone control: scan a QR to pair, then use the same conversations from the
  phone. LAN only, opt-in, hashed tokens, revocable.
- Document creation: the agent can build a PDF from HTML it writes
  (`document_pdf`) and a PowerPoint deck from a title, slides and bullets
  (`document_pptx`), saving user-named files under the BrowserOS `tool-output`
  directory; `pdf` still prints a page the browser is on.
- The glow indicator covers every run, LLM and ACP.

## Claw V1 (retained, not shipped)
- Assistant lives in `apps/claw-app` (`/assistant` workspace and `sidepanel.html`),
  with one composer: questions run on the read-only `browser-ask` agent, and tasks
  switch to `browser-agent` automatically without a visible mode control.
- Model catalog shows every discovered model with a price badge. Free-only mode
  is an explicit opt-in, off by default in `assistant_settings.rs`
  (`freeOnly: false`), so every model is selectable on a fresh install. When the
  user turns it on, paid models stay visible but are disabled and labelled
  "blocked by free-only".
- Model default stays persisted and is used for new conversations.
- Local limitation: hosted billing is unreachable on the portable fork, so
  `GET /api/v1/plan/pricing` answers 503; the UI hides the Pro banner and the
  rest of the app is unaffected.

## Current baseline (audited 2026-12-07)
- Repo is BrowserOS monorepo; neo agent platform is packages/browseros-agent (Rust claw-server, WXT React claw-app, TS server/pp, MCP/CDP crates).
- Existing capabilities: MCP browser tools, session/audit/replay, agent tab groups/workspaces, harness MCP integration (includes OpenCode MCP config), settings, diagnostics, extension background/content scripts.
- Gaps: no integrated OpenCode runtime manager for chat/agent execution, no Ask/Agent assistant sidebar UX in neo, no model/provider manager for OpenCode runtime, no multi-agent orchestrator UI/control plane, no personal memory system, no mobile remote gateway/PWA, no free-only enforcement/cost controls, no unified permission/approval system for V1 requirements.
