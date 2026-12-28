# Architecture

Roo is a Chromium-based browser with a built-in AI assistant. The browser
starts a local agent server, a bundled extension gives the assistant its side
panel, new tab and settings, and the agent drives the user's own tabs through
the Chrome DevTools Protocol (CDP).

```
Roo browser (Chromium build, packages/browser)
  ├─ starts and supervises the agent server, hands it the CDP port
  └─ bundled extension apps/app (side panel, new tab, settings, background,
     page-context and glow content scripts)
        │  /chat (AI SDK UI stream), /providers, /agents, /conversations,
        │  /memory, /browsing-memory, /ask-user, /remote, ...
        ▼
  agent server apps/server (Bun + Hono, SQLite, MCP in-process)
        ├─ LLM target → ToolLoopAgent + browser-mcp tools (+ filesystem/shell)
        └─ ACP target → Claude Code / Codex / Gemini CLI / OpenCode / custom
        ▲
  paired phone on the LAN (page at /remote, bearer token from QR pairing)
```

## Repository layout

- `packages/browser` holds the Chromium patches and the Python build and
  release tooling (`bos_build`).
- `packages/roo-agent` is the Bun workspace for everything above the
  browser:
  - `apps/app`: the WXT/React extension (MV3).
  - `apps/server`: the agent server.
  - `apps/app-onboard`: the first-run onboarding page, shipped as a browser
    resource.
  - `packages/browser-core`: the CDP client and page/session model.
  - `packages/browser-mcp`: the browser tools (tabs, read, grep, snapshot, act,
    evaluate, run, screenshots) exposed over MCP and to the in-process agent.
  - `packages/cdp-protocol`: generated CDP domain types.
  - `packages/acpx-ai-provider`: an AI SDK provider over the ACP runtime, used
    for coding-agent CLIs.
  - `packages/agent-mcp-manager`: adds or removes Roo's MCP server in other
    agents' configs.
  - `packages/shared`: constants, schemas and the env registry.
  - `packages/diagnostics`, `packages/build-server-tools`: the bug-report
    contract and the server artifact build.
  - `tools/dev`: the Go launcher behind `bun run dev:watch`.

## Agent server

- The server listens on the port the browser assigns (9200 by default in a
  release build) and binds `0.0.0.0` so a paired phone can reach `/remote`.
  Everything outside the phone gateway is behind a trusted-origin check, and
  the private prefixes accept only the extension's origin.
- One run registry (`ConversationRuns`) starts every turn before the LLM/ACP
  branch, so `/chat/panels`, parallel pins and the glow overlay are shared by
  both kinds of target.
- An answer that stays open (a chat at work, the background's events) travels
  over a WebSocket of its own, `/stream-socket`. Chrome gives all of Roo's pages
  together six HTTP connections to the server; a few chats would use them up and
  leave none for Done, Stop or a new message.
- Browser tool calls go through one dispatch path,
  `api/services/mcp/browser-tool-dispatch.ts`: guards (read-only mode, a
  conversation that is still running), execution, then effects (tab grouping
  and conversation tab tracking). `/chat` and `/mcp` share it, so a tool
  behaves the same whichever client called it.
- Page context is extracted by a content script at send time and carried in
  `browserContext`; the server renders it inside the untrusted-data block.
- A fresh ACP conversation is prewarmed: the panel posts
  `/chat/:conversationId/warm` while the user composes, and `AcpAgentRuntime`
  builds the same policy the first turn will ask for, so the turn reuses the
  already-started CLI process instead of paying the cold start. The launcher
  prefers the bundled Bun, then a host `bun x`, and only then `npx`.
- State lives in one local SQLite database: conversations, memory
  (`memory_notes`, `conversation_summaries`, `memory_settings` and their FTS
  index), browsing memory, scheduled jobs and watches, conversation goals and
  remote-access settings and devices. Memory is retrieved before a turn and
  the note ids it used are recorded on the assistant message.
- Phone access is a separate module mounted before the blanket origin check:
  public page, manifest, status and pairing; bearer-gated `/remote/api/*`; and
  extension-only settings and devices. The proxy allowlists paths and re-issues
  them to loopback with the extension Origin, so no other route is exposed.
  See [REMOTE_ACCESS.md](REMOTE_ACCESS.md).

## Extension

- `entrypoints/sidepanel` is the assistant panel; `entrypoints/newtab` the new
  tab; `entrypoints/app` the settings and management pages; `entrypoints/background`
  runs scheduled jobs, watches, notifications and browsing-memory capture.
- Server state goes through TanStack Query. The extension reaches
  browser-level features (prefs, version, file pickers) through the
  `chrome.browserOS` extension API.
- The extension sends nothing to analytics or crash-reporting services.
  Unexpected errors are logged to the page console (`lib/log-error.ts`).

## Browser

- The browser starts the server with the CDP and server ports, restarts it if
  it exits, and stops it on quit. `--disable-browseros-server` turns that off
  for development, where `bun run dev:watch` runs the server from source.
- The bundled extension is installed with the browser and has no update URL;
  it updates with the browser.
