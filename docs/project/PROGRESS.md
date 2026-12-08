# Progress

## Current product surface (2026-12-07): native-first

The product is now the native BrowserOS stack: `apps/app` (WXT extension) and
`apps/server` (Bun/Hono, AI SDK `ToolLoopAgent`, browser MCP tools, ACP runtime).
The claw layer (`apps/claw-app`, `apps/claw-server`, managed OpenCode) stays on
the branch but is not built or loaded, and free-only/zero-cost mode is no longer
part of the product. The installed BrowserClaw under
`AppData\Local\BrowserClaw` was never modified.

### Native phases completed

- **Phase 0 — native surface.** The fork runs `apps/app` with
  `--disable-browseros-server` and the native server on 9215 (CDP 9310). The
  side panel opens on demand (Alt+A / toolbar); runs continue server-side while
  the user browses.
- **Phase 1 — one picker, pinned parallel conversations, modes.** The side panel
  lists native LLM providers and every connected ACP agent (Claude Code, Codex,
  Gemini via `gemini --acp`, OpenCode via `opencode acp`, custom ACP). ACP
  models load lazily and are cached (`/agents`). Each conversation is pinned to
  its own target; several run concurrently. Modes are auto / manual / full
  access (full default, no per-action prompts); manual acts only on explicit
  orders.
- **Phase 2 — page awareness.** Every submit carries the active tab's visible
  text, headings and metadata; `@` mentions any tab in the window with the same
  extraction. The AX tree is still fetched only when the agent acts. Page text
  stays inside the existing untrusted-data delimiters; the injection sanitizer
  is unchanged.
- **Phase 3 — personal memory.** Notes, conversation summaries, FTS retrieval,
  provenance chips, search/pin/delete, independent notes/history settings and a
  per-conversation toggle, all in the native SQLite DB (migrations 0015-0016).
  Incognito turns (`persist: false`) skip both retrieval and extraction.
- **Phase 4 — phone control.** Migration 0017 adds `remote_devices` and
  `remote_settings`. `GET /remote` serves a self-contained phone page; pairing is
  opt-in, codes are six digits, single-use and expire in five minutes; the code
  dies after 10 wrong attempts. Tokens are stored as SHA-256 hashes only. The
  phone talks to an allowlisted proxy (`/remote/api/*`) that re-issues calls to
  loopback with the extension Origin, so the existing `/chat` protocol and
  origin checks are reused unchanged. Settings → Phone control shows the LAN
  URLs, QR, code and paired devices, and can revoke.
- **Phase 5 — glow.** Both LLM and ACP turns call
  `ConversationRuns.start` before branching, so `/chat/panels` assignments and
  the existing glow overlay cover every run. Verified live: the overlay appeared
  264 ms after send and cleared when the run finished.
- **Phase 6 — verification.** See the evidence section below.

### Native verification (2026-12-07, fork CDP 9310, native server 9215)

- `bun run typecheck` (monorepo) — PASS for all packages.
- `biome check` on every changed/new file — clean.
- Server: `test:api` 300 pass / 4 fail — all four failures are pre-existing
  `probeAgent.test.ts` assertions about npx launcher strings on Windows.
  `test:agent` 246 pass / 0 fail. Remote and memory suites: 12 and 17 pass; the
  combined run was 29 pass / 0 fail.
- App: 66 of 67 test files pass; the failure is the pre-existing
  `archiveSourceMaps` test, which needs the `wxt` package resolved inside the
  test runner.
- `bun run lint` still reports repo-wide CRLF formatting noise (2,401 errors
  across untouched files); changed files are clean. `bun run test:main` fails
  before running tests because its integration helper cannot start its own
  browser on this machine (CDP port 53600 timeout). `build:server` and
  `build:server:test` stop at the release gate because `POSTHOG_API_KEY` and
  `SENTRY_DSN` are not set in this environment; `build:agent` succeeds.
- Memory live: an explicit note was created, pinned, retrieved by an ACP turn
  ("from memory you prefer direct, concise answers"), and counted
  (`useCount` 1); retrieval was skipped with the memory switch off and with
  `persist: false`; the note was deleted through the UI.
- Phone live over the LAN address `http://10.66.252.196:9215`: page 200
  (`text/html`), `/remote/` 302 to `/remote`, public status one bit; trusted
  settings/pairing/QR worked (`image/svg+xml`, 240 px); pairing returned a
  64-char token and the same code failed on reuse; bearer calls reached
  `/remote/api/conversations`, `/providers`, `/agents`; `/providers/default`
  returned 404; revoking the device turned the token into 401; only hashes were
  stored. The phone page itself was then driven at 390x844 in the fork:
  pairing → conversation list → open pinned Claude conversation → send →
  streamed answer. A physical phone on the LAN was not available; that step
  remains for the owner.
- Glow live: a contextual panel for the IANA tab started an ACP run; the overlay
  and stop button appeared on that tab and were removed at completion.
- Settings UI: `/settings/remote` renders the toggle, LAN addresses, QR, code,
  expiry and the empty/paired device list; verified by screenshot.
- Fork limitation: no LLM provider is configured there (only Claude Code ACP),
  so LLM-target turns and automatic memory extraction were covered by unit
  tests, not live runs.

### Roo rename, saved agent selection, phone screen view (2026-12-07)

- Rebranded the user-visible extension surface to **Roo** (Kangaroo): manifest
  name "Roo Assistant", toolbar title "Ask Roo", side panel/app/new-tab titles,
  settings sections (Roo Assistant, Roo Agents, Roo Memory, Roo Connect, Roo
  Browser, Roo Labs), onboarding and error copy, MCP server heading, features
  page, and the server's agent identity (`You are Roo`) and phone page/manifest.
  The orange accent is unchanged. The logo is the owner's artwork, replaced a
  second time with `Cheerful Panda with Bamboo Leaves.png`: a square crop around
  the face (8% margin) is written to `apps/app/assets/roo_logo.png` at 512 px,
  and the 16/32/48/96/128 manifest icons are that same square scaled down. The
  sidebar mark uses `object-contain`, because the collapsed rail constrains the
  image's width and `object-fit: fill` was squashing the earlier wide artwork
  from 48x32 into 27x32; the square logo now renders 32x32 in the rail and
  beside the "Roo" wordmark. The extension was rebuilt and reloaded through
  `chrome://extensions`, and both states were confirmed by screenshot. The name
  stays **Roo** (a Pando rename was requested and then withdrawn).
- Removed the BrowserOS/claw promo banners from the home and MCP settings pages,
  the marketing starter prompts, and the external About/Docs links.
- Agent selection persistence is server-side (`/providers/default`). Model
  choice remains conversation-scoped.
- Fixed the path that kept resetting the saved agent: restoring an existing
  conversation in the new-tab surface called the persisting `selectChatTarget`,
  so opening an old chat wrote its agent back as the default for every new one.
  Restore now pins the view to the conversation's own agent
  (`showConversationTarget`) without saving, and starting a new chat drops the
  pin so the saved default returns. Verified with app typecheck, the 74
  chat-module tests (one stale starter-prompt expectation updated to the new
  copy) and `build:agent`, then live: with Codex saved as the default, opening a
  Claude conversation in the new-tab surface showed "Claude Code / Agent
  default" in the panel while `providers.is_default` stayed on Codex.
- Tab policy (owner report: it opened tabs for work that belonged in the
  current tab): the server prompt now says to do the work in the current tab by
  default, to open a new tab only when the user asks or the task genuinely needs
  several pages at once, and never one per step, search or retry. The New Tab
  origin still opens one working tab, because the active page there is the chat
  UI itself.
- Phone screen view: `GET /remote/screen/tab` captures the active tab through
  the shared BrowserSession; `GET /remote/screen/desktop` runs one long-lived
  ffmpeg gdigrab encoder (3 fps, 1280 px wide, idle stop after 30 s) and serves
  the newest JPEG. Both sit behind the paired-device bearer gate; the phone page
  gains a Screen button with a Tab / Whole screen switch. Verified live in the
  fork: tab frame 2202x1455, desktop frame 1280x1340, 401 without a token, and
  the paired test device was revoked afterwards.

### Document creation tools (2026-12-07)

- Added two browser-MCP tools, so they reach the agent in every mode and any
  MCP client connected to the server:
  - `document_pdf` takes HTML (a full document or a body fragment) plus an
    optional filename, paper size and orientation. It renders in a throwaway
    background tab (`about:blank` + `Page.setDocumentContent`), waits for fonts
    and in-flight images, prints with `Page.printToPDF`, closes the tab, and
    saves a user-named PDF.
  - `document_pptx` takes a deck title, optional subtitle, and slides
    (`title`, `bullets`, `notes`); it builds a 16:9 `.pptx` with `pptxgenjs`
    (title slide plus one slide per entry, slide numbers, speaker notes).
  - Both write into the BrowserOS `tool-output` directory
    (`BROWSEROS_DIR/tool-output`) with the requested filename and return the
    absolute path; collisions get a numeric suffix instead of a random name.
    The existing `pdf` tool still prints a page the browser is already on.
  - The `pptxgenjs` dependency moved from `apps/server` to
    `packages/browser-mcp`, the package that owns the tool.
- Evidence: `packages/browser-mcp` typecheck clean and 55 tests pass (the
  structured-contract test now pins both tools' structured keys); the restarted
  server's `tools/list` includes both names; live MCP calls produced a
  20,800-byte PDF (`%PDF-1.4`) and a 59,530-byte three-slide deck whose archive
  holds three `ppt/slides/slideN.xml` parts. The probe files were deleted after
  validation.

### Faster turns: prewarm and host Bun (2026-12-07)

Measured first before changing anything: a warm ACP turn was already fast
(headers 16 ms, first text 489 ms, ~3.2 s total for "ok", which is mostly model
latency). The delay was the CLI cold start on the first message of every new
conversation: ~4–5 s for spawn, ACP initialize, `session/new` and the MCP
handshake.

- **Prewarm.** `POST /chat/:conversationId/warm` (`WarmChatRequestSchema`, no
  message/history) starts the ACP process for a fresh conversation ahead of the
  first send. `AcpAgentRuntime.warm()` shares `beginSession()` with real turns,
  so the warmed policy fingerprint (mode, model, working directory, tool lease,
  browser context) matches the first turn and the process is reused; a turn
  that races a warm awaits it instead of spawning twice, and a warm is skipped
  while a turn is active. The panel calls it 400 ms after a fresh ACP
  conversation is ready (`buildSidepanelWarmRequest` + effect in
  `chat-session.hooks.ts`), reusing the first turn's tool lease. Best-effort: a
  failure only means the send cold starts.
- **Host Bun launcher.** When no bundled Bun exists, the launcher now prefers a
  `bun` on the host PATH over `npx` (`host-bun` source; same `bun x --package`
  invocation the packaged path uses). `bun x` resolves the cached adapter in
  ~0.12 s where `npx` re-resolves in ~1.66 s.
- **Evidence (live, fork CDP 9310, native server 9215).** Without a warm, cold
  headers took ~4.4–4.9 s via npx and ~3.1 s after the host-Bun change. With a
  warm: `POST /chat/:id/warm` → 200 `{"warmed":true}` in 3.65 s (background),
  then the first send returned headers in 34 ms and first text in 720 ms. The
  panel was reloaded with the new build and a codex-acp process appeared at the
  moment the fresh panel opened, confirming the client trigger end to end.
- **Tests.** `acp-agent-runtime.test.ts` decodes the Windows launcher payload
  before asserting Codex config, so the assertion holds on both platforms.
  `chat-service-acp.test.ts` now covers the prewarm path: it starts the runtime
  with the same agent overrides, read-only flag and lease a first turn uses,
  reuses that one lease for the turn, and does nothing for a missing agent
  definition. Chat route/service suites: 22 pass / 0 fail. The remaining
  failures are environmental or pre-existing: the SQLite test's `EBUSY`
  temp-dir cleanup on Windows, and the `launcher.test.ts` cases that assert
  POSIX npx argv while running on Windows.

### Picker preset and claw stop-building evidence (2026-12-07)

- **Gemini preset.** The installed CLI supports ACP (`gemini 0.45.2`,
  `--acp`), so `POPULAR_ACP_AGENTS` gained a Gemini entry with
  `suggestedCommand: 'gemini --acp'`. It appears in the "Popular ACP agents"
  dialog and the add-provider search; consumers fall back to the generic Bot
  mark because no brand asset exists. App typecheck clean, ai-settings tests
  110 pass / 0 fail, `build:agent` succeeds. Verified live in the reloaded fork:
  Settings → AI & Agents shows the configured Gemini agent, and the "Popular
  ACP agents" dialog lists Gemini first with the `gemini --acp` command.
- **Claw layer is not built or loaded by the product.** The default `build`
  script is `build:server && build:agent`; `build:agent` filters only
  `@browseros/app`; the `build:claw-*`, `dev:claw:*` and claw contract scripts
  remain opt-in for the retained code. The fork launches with
  `--disable-browseros-server --disable-browseros-extensions` and
  `--load-extension=<apps/app dist/chrome-mv3>`, so only the native extension
  is loaded. No claw file was edited by this work.
- **Open items.** A physical phone on the LAN is the owner's step; the LAN URL,
  QR, bearer proxy, screen view and the 390x844 mobile flow were verified in
  the fork. Windows app packaging stays deferred until this surface ships, as
  the goal states.

### Roo onboarding copy and Windows package (2026-12-07)

- **First-run questions are Roo's.** The native onboarding WebUI
  (`apps/app-onboard`) still said "Welcome to BrowserOS", "Preparing
  BrowserOS", "BrowserOS runs on the provider you bring" and used the old mark
  in the side rail. The visible copy, the document title and the pinned test
  expectations now say Roo (`WelcomeStep`, `SetupStep`, `SetupAgentStep`,
  `ImportStep`, `MacKeychainDialog`, `VisualRail`, `index.html`). App-onboard
  tests: 84 pass / 0 fail. Identifiers and the `chrome://browseros-onboarding`
  host stay as they are: the native bridge and URI are part of the browser
  build. The macOS keychain notice keeps "BrowserOS Helper" because that is the
  helper process the OS names, not copy we choose.
- **The prebuilt browser still shows the old copy.** The onboarding page ships
  as a compiled-in Chromium resource (`resources.pak`/`chrome.dll`), so the new
  strings only appear after a Neo browser rebuild. Until then the package
  launcher below is what makes Roo ask the questions.
- **`Roo Browser` portable package boots.** Earlier runs failed because
  PowerShell wrote `native.config.json` with a UTF-8 BOM and the server exited
  with `Sidecar config file error: JSON Parse error: Unrecognized token '﻿'`;
  the launcher now writes the file with `UTF8Encoding($false)`. It also moved to
  server 9216 / CDP 9311 so the package can run beside a development fork on
  9215/9310 instead of losing the port bind.
- **First run asks Roo's questions instead of the built-in ones.** On a profile
  with no `Default\Preferences`, the launcher presets
  `browseros.onboarding_completed`, passes `--no-first-run` (Chromium's
  first-run flow otherwise replaces the window with the compiled-in setup
  WebUI), then opens
  `chrome-extension://bflpfmnmnokmjhmgnolecpppdbdophmk/app.html#/onboarding/ai`
  once the debug port answers.
- **Evidence (fresh temp data root, package profile).** Server `/health` =
  `{"status":"ok","cdpConnected":true}` on 9216; the extension's
  `chrome.browserOS.getPref('browseros.server.mcp_port')` returns `9216`;
  CDP 9311 lists the Roo page on `#/onboarding/ai` with no
  `chrome://browseros-onboarding`; screenshot shows "Set up your agent" / "Roo
  runs on the provider you bring". Open item: a chat turn with a configured
  agent inside the package is not yet exercised.

### Model source per CLI and stale prompt tests (2026-12-08)

- **OpenCode model selection.** The panel saved the picked model on the
  conversation (`conversations.model_id = opencode-go/deepseek-v4.1-flash`) and
  sent it on the turn, but `opencode acp` runs the model from
  `~/.config/opencode/opencode.jsonc`, so the retired `nvidia/z-ai/glm-5.3`
  kept failing with "reached its end of life". The config's `model` and
  `small_model` now name the same model the panel shows (owner's selection, not
  a new one). Verified: `opencode run -m opencode-go/deepseek-v4.1-flash`
  replies `ok`, and a live `/chat` turn on the exact failing conversation
  streamed `ok` with no model error. Roo cannot override this CLI through ACP;
  the Codex agent has the same property via `~/.codex/config.toml`.
- **Prompt tests refreshed.** Three `tests/agent/prompt.test.ts` cases still
  asserted the pre-rename copy and the old multi-tab paragraph; they now pin
  the Roo output-file wording and the tab policy the owner asked for (current
  tab by default, no tab per step, narrate background work). `test:agent`:
  246 pass / 0 fail. `bun run typecheck`: pass.

### Packaged Windows app: Roo installs its extension itself (2026-12-08)

- **The package is a real install, not a developer load.** `C:\Users\akans\Roo`
  mirrors a Chromium install (`app\chrome.exe` + `app\155.0.8318.26\`) and ships
  `server\resources` beside it. The extension is bundled as an external-component
  CRX (`browseros_extensions\roo.crx` + `bundled_extensions.json`), so Chromium
  installs it at startup with developer mode off and no `--load-extension`. The
  launcher only passes `--user-data-dir`, the ports and
  `--browseros-extensions-url=about:blank`.
- **The compiled catalog had to be taught Roo's id.** The installer only accepts
  ids from the catalog compiled into `chrome.dll` (`browseros_constants.h`), so
  the BrowserClaw catalog id was replaced in place with Roo's
  `ljjkjdepjbhlhpenddldhcilghgpbjhl` (one occurrence, verified). The agent and
  bug-reporter ids are untouched; this build is compiled as the BrowserClaw
  product, so `--browseros-product` has no effect and the patch is what selects
  the bundled extension.
- **Identity is pinned in source.** `apps/app/wxt.config.ts` carries the key that
  produces that id and no `update_url` (an update URL would let Chromium replace
  the bundled copy from the BrowserOS CDN); `cors.ts` accepts the same origin.
  Tests, `scripts/dev/inspect-ui.ts` and the test-ui skill use the new id; the
  focused server suites are 29 pass / 0 fail.
- **Server build.** The packaged `browseros_server.exe` is
  `bun scripts/build/server.ts --target=windows-x64 --ci`, which inlines
  `NODE_ENV=production`; the development build's pino-pretty console transport
  otherwise fatals at startup.
- **Verified in the package on 9216/9311, fresh profile.** The extension appears
  under `Extensions\ljjkjdepjbhlhpenddldhcilghgpbjhl\0.0.161_0`; onboarding opens
  on "Set up your agent"; the side panel opens; the picker lists Claude Code,
  Codex, OpenCode and Gemini; an OpenCode conversation answered; Settings renders
  and the GitHub link points at `itsramananshul/Roo`; closing the browser stops
  the server. Claude Code's ACP turn returned `API Error: 401 Invalid
  credential` — that is the CLI's local auth, not the package; OpenCode was used
  to prove the chat path.

### Roo 0.0.162: BrowserOS copy removed from the extension (2026-12-08)

- **Visible BrowserOS wording is gone from the shipped extension.** The four
  places a user could read it now say Roo: the provider-loading alert in
  `BrowserOsAiPane`, the CLI note in `NewCodingAgentDialog`, the MCP
  description in `MCPServerHeader`, the shortcuts dialog, and the diagnostics
  product name and versions row in `packages/diagnostics/src/contract.ts`.
  Banner alt text follows. Only identifiers (`BrowserOSAdapter`, the
  `browserOS` API) and the retained promo components keep the old word; those
  components are not rendered anywhere. The extension version is 0.0.162.
- **Repack and install.** Built with `bun run build:agent`, staged and packed
  with the Roo key (`chrome.exe --pack-extension … --pack-extension-key
  roo-extension.pem`), `roo.crx` and `bundled_extensions.json`
  (`external_version` 0.0.162) replaced in both `browseros_extensions` folders,
  the app restarted, and the profile moved to `Extensions\ljjk…\0.0.162_0` by
  the browser itself — still no developer mode. A scan of the installed bundle
  finds no `BrowserOS` text outside identifiers.
- **Live re-checks after the repack.** Side panel renders with the OpenCode
  picker, Full access and Memory; the `@` popover lists `Example Domain
  https://example.com/`; incognito (`persist: false`) answers "NO MEMORY." and
  leaves a pinned note's `useCount` at 0. The pre-existing onFinish persistence
  of a conversation row for `persist: false` still reproduced at that point
  (31 → 32 rows); it was fixed the same day (see "Incognito ACP turns" below).

### Live checks in the packaged app (2026-12-08)

Run against `C:\Users\akans\Roo` on 9216/9311, not the fork:

- Full-access turn: OpenCode opened `https://example.com` in a new tab through
  the tab tool and read its title back.
- Memory round-trip: `POST /memory/notes` stored a preference, pinning it and
  asking the agent made it answer from the note, and the note's `useCount` grew
  to 1 (`lastUsedAt` set), then `DELETE` removed it. With `memoryEnabled: false`
  the block was absent. `memory.test.ts` + `remote.test.ts`: 9 pass.
- Page context: a turn with `browserContext.activeTab.page` plus a second tab in
  `selectedTabs` was answered from both page blocks. `tabs[]` alone is a list,
  not page content — page blocks render for the active tab and selected
  (mentioned) tabs, which is the @-mention path.
- Phone pairing: `POST /remote/pairing` returned a 6-digit code,
  `/remote/pairing/qr.svg` rendered it, `POST /remote/pair` issued a token; the
  unauthenticated proxy answered 401 and revoking the test device kept it 401.
  The paired `iPhone` device and the Tailscale LAN URL are present in
  `/remote/settings`, so the real-phone session recorded earlier is still live.
- Mode policy: `ai-sdk-agent-filesystem.test.ts` + `prompt.test.ts` — 41 pass;
  auto withholds filesystem writes and the shell, manual keeps the toolset and
  is prompt-level.
- `bun run typecheck` passes on a rerun (the earlier `TS2589` in
  `@browseros/server` did not reproduce); `apps/server` also passes alone.

### Incognito ACP turns no longer persist a conversation row (2026-12-08)

The ACP `onFinish` branch of `chat-service.ts` persisted unconditionally; it now
applies the same guard as the LLM path: `shouldPersist(request)` plus a finished
turn (`!isAborted` and an assistant reply at the end of history). Memory was
already gated. `chat-service-acp.test.ts` gains "keeps an incognito ACP turn out
of SQLite", and the packaged app was re-verified live on 9216 with the rebuilt
binary: a `persist: false` OpenCode turn answered `INCOGNITO-OK` and left the
conversation list at 35, while the next `persist: true` turn added the row (36)
before it was deleted.

### Full verification pass on Windows (2026-12-08)

- `bun run typecheck` (all packages): pass. `bun run build:agent`: pass.
  `bun scripts/build/server.ts --target=windows-x64 --ci --no-upload`: pass;
  the exe replaces `C:\Users\akans\Roo\server\resources\bin\browseros_server.exe`.
- `apps/server` `test:api`: 307 pass / 0 fail, `test:agent`: 246 pass / 0 fail.
  Two Windows-only test defects were fixed alongside the incognito change:
  `mcp-dual-era.test.ts` still expected 17 browser tools (the branch ships 19,
  including `document_pdf`/`document_pptx`), and `probeAgent.test.ts` created
  `third_party/bun` where Windows resolves `bun.exe`, then asserted on argv that
  the bundled launcher carries in a base64url payload.
- `test:tools`: 256 pass / 0 fail. The filesystem tests assumed POSIX output,
  not product behavior: find/grep now compare a POSIX spelling of the reported
  paths, the bash suite checks the temp directory name (Bun's `tmpdir()` is
  `/tmp/...` under Git Bash while `pwd` prints the Windows path), uses a
  cmd-builtin loop for the timeout case (`exec sleep` does not exist there),
  and writes the file without literal quotes, and the tool-output test expects
  the current Roo message.
- The remaining suites fail for Windows test-harness reasons, not product
  behavior: `test:lib` fails on `EBUSY` when an `afterEach` removes a temp
  directory whose SQLite file was just closed, and on POSIX path/binary
  expectations; `test:integration` spawns the hardcoded macOS app path and has
  no Windows override. `test:main` passes everything except the integration
  helper. Repo-wide `bun run lint` still reports CRLF formatting across the
  tree; the touched files are format-clean.
- Phone page over the LAN: `http://100.117.44.112:9216/remote` answers 200 with
  the PWA manifest, and the page renders correctly at 390×844 with mobile
  emulation (pair screen, no horizontal overflow). The actual tap-on-phone step
  remains the one check that needs the physical device.
- CLI matrix in the packaged app, `persist: false`, full access:
  - **Claude Code** — `CLAUDE-OK`. The earlier `401 Invalid credential` was the
    launching shell's `ANTHROPIC_BASE_URL=https://opencode.ai/inference/anthropic`
    and short key inherited by the app, not a product defect; relaunched with a
    clean environment it answers.
  - **OpenCode** — `INCOGNITO-OK`; also drives the browser tools.
  - **Codex** — reaches the model, then reports the account's own limit
    ("You've hit your usage limit … Dec 10th"); the default `gpt-6.1-sol` is
    also not in the account's catalog, while `/agents/:id/models` lists five.
  - **Gemini** — the installed CLI (0.45.2) answers the ACP probe with "This
    client is no longer supported for Gemini Code Assist for individuals …
    migrate to Antigravity"; upstream retired the individual tier, so the picker
    surfaces that error verbatim.
- `bun run lint` and line endings: the index stores LF (`git ls-files --eol`
  shows `i/lf w/crlf`), but `core.autocrlf=true` checks the tree out as CRLF, so
  biome reports formatting noise on untouched files locally; CI sees LF. Files
  touched in this pass were normalized to LF and are clean.

### Live re-check of the packaged app (2026-12-08, server 9216, CDP 9311)

Every headline behavior below was re-run against the packaged `C:\Users\akans\Roo`
build, not the dev fork:

- **Side panel on demand.** No `sidepanel.html` target existed before; after the
  panel-open call the target appeared as
  `chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl/sidepanel.html`. The open
  snapshot shows the target picker ("OpenCode"), the model picker ("Agent
  default"), the mode selector ("Full access", the default), the Memory toggle,
  "Attach tabs (@)", a workspace-folder picker and the composer.
- **Models loaded lazily and cached.** First `GET /agents/:id/models` took
  2.63 s (it probes the CLI); the next call took 7 ms and returned the same
  813-byte list.
- **Pinned parallel conversations.** Three conversations ran at once — two on
  OpenCode and one on Claude Code, each pinned to its own agent — and each
  answered its own exact marker (`PAR3-OPENCODE-A`, `PAR3-OPENCODE-B`,
  `PAR3-CLAUDE`); the batch took as long as the slowest run (28.9 s), so the
  other two overlapped it.
- **Page awareness.** A submit carrying an active-tab snapshot produced both
  the H1 and the body marker from that page; a second submit carrying a
  `selectedTabs` entry produced the active tab's H1 and the mentioned tab's H1,
  proving the `@` path as well.
- **Glow for every run.** A run on the real active tab made
  `#browseros-glow-overlay` appear 309 ms after send and removed it when the run
  finished.
- **Full access.** A `full` turn opened two tabs, confirmed them, closed them,
  and answered in one turn with no permission prompt (page count back to its
  starting set afterwards).
- **Modes.** `tests/agent/prompt.test.ts`,
  `tests/agent/ai-sdk-agent-filesystem.test.ts` and
  `tests/lib/agents/acp/acp-agent-policy.test.ts` — 48 pass / 0 fail — cover the
  manual wording and the tool sets filtered for the LLM and ACP paths.
- **Memory.** Settings returned both switches on; an explicit note was created,
  found through FTS (`?query=Bengaluru`), then deleted and no longer found.
- **Phone control.** `/remote/status` reports enabled, `POST /remote/pairing`
  returned a live six-digit code, `/remote/pairing/qr.svg` rendered it (200,
  `image/svg+xml`, 240 px), `/remote` serves the page, and the device list shows
  the iPhone paired earlier. The owner's iPhone (`iphone171`) is on the tailnet
  at `100.111.98.51`; the server listens on `0.0.0.0:9216`. On 2026-12-08 the
  owner chose to **mark the physical tap as pending**: it stays the one open
  item and needs his device, at `http://100.117.44.112:9216/remote` (or Settings
  → Phone control → scan the QR).
- **Runs continue while browsing.** A turn started for one tab kept running
  while the visible tab was switched twice, and answered `CONTINUE-OK`.
- **Claw layer gone from the package.** The launcher passes
  `--disable-browseros-server` and points the browser at the native server
  (9216). The stock `BrowserClawServer` directory (41 MB, including
  `browseros-claw-server.exe`) was removed from `C:\Users\akans\Roo`; a copy is
  kept outside the package at `C:\Users\akans\roo-claw-backup`. A throwaway
  headless launch of the packaged `chrome.exe` with a fresh profile then served
  CDP normally and started no claw process, so the browser does not need it.
  Four orphaned servers left by earlier packaging tests in `%TEMP%` were
  stopped, and the installed BrowserClaw was untouched.
- **Final-tree build gate.** On the committed tree: `bun run typecheck` passes
  for every package, `bun run build:agent` passes (30.9 s),
  `bun scripts/build/server.ts --target=windows-x64 --ci --no-upload` completes
  (`browseros-server-resources-windows-x64.zip`), and `biome check` is clean on
  every file changed in the last three commits. Repo-wide `bun run lint` still
  shows only the CRLF checkout noise described above.

## Claw layer history (retained on the branch, not shipped)

## Current phase
Phase 6 (stability and release preparation) — all V1 feature areas now exist;
hardening, contract codegen, and end-to-end acceptance remain.

## Completed

### Phase 0 — repository audit
- Cloned/inspected BrowserOS repo at `C:\Users\akans\Downloads\BrowserOS`.
- Read root/agent README, CONTRIBUTING, AGENTS, architecture docs.
- Mapped the actual product split: `claw-app` (neo extension UI) talks to
  `claw-server` (Rust, axum, MCP + cockpit API); `apps/app` + `apps/server` are
  the legacy Assistant extension and agent server.
- Verified toolchain: opencode v2.4.5, rustc/cargo 1.95.0, bun 1.3.14.
- Git remotes: `origin=https://github.com/itsramananshul/BrowserOS.git`,
  `upstream=https://github.com/browseros-ai/BrowserOS.git`.
- Branches: `main`, `develop`, `feature/phase-0-audit-docs`,
  `feature/phase-1-opencode-runtime`.
- Phase 0 docs committed (`9285d7e80`).

### OpenCode v2 contract verification (live, v2.4.5)
Probed a real `opencode serve` and read `/openapi.json`. Confirmed:
- HTTP Basic auth (`opencode:<password>`), no `/api/v1` prefix.
- `GET /api/session` supports `search`, `limit`, `order`, `parentID`.
- `PATCH /api/session/{id}` renames/archives; `DELETE` removes.
- `GET /api/session/{id}/message?order=asc&limit<=200` returns normalized
  user/assistant turns with `content[]` parts (`text`, `reasoning`, `tool`).
- `POST /api/session/{id}/prompt` queues and returns immediately.
- `GET /api/event?types=...` is the SSE stream; subscribe before prompting.
  Verified payloads for `session.text.started|delta|ended`,
  `session.step.started`, `session.execution.*`, `permission.asked`.
- `POST /api/session/{id}/permission/{requestID}/reply` with
  `decision: once|always|reject`.
- `GET /api/model?types=chat` returns capability/cost/limit metadata; the model
  catalog can be empty for a short window right after startup (UI must retry).
- `GET /api/agent`, `/api/provider`, `/api/permission/request`.

### Phase 1 — managed runtime
- `services/opencode.rs`: resolves the OpenCode binary (prefers the real `.exe`
  over the npm shim on Windows), spawns a dedicated `opencode serve` on a
  loopback port with a per-process password, health-checks `/api/info`, exposes
  status/start/stop/models/providers, streams process logs, and kills the child
  on shutdown (`kill_on_drop` + explicit stop).
- `config.rs`: `CLAW_OPENCODE_ENABLED` (desktop default on, hosted off) and
  `CLAW_OPENCODE_BINARY`, also settable from the sidecar (`opencode.enabled`,
  `opencode.binary`).
- `runtime.rs`: best-effort background startup; graceful stop during shutdown.
- `api/http/opencode.rs`: `/api/v1/opencode/status|start|stop|models|providers`.
  Passwords are never exposed.

### Phase 1 — assistant gateway (product-facing)
- `services/opencode_assistant.rs`: typed client + normalization for sessions,
  messages, tools, reasoning, token/cost usage, model capabilities, pending
  permissions, and SSE events. Includes unit tests for mode mapping, event
  mapping, model capability/cost parsing, and message flattening.
- `api/http/assistant.rs`: native assistant API:
  - `GET/POST /api/v1/assistant/sessions` (list/search, create)
  - `GET/PATCH/DELETE /api/v1/assistant/sessions/{id}` (read, rename, delete)
  - `GET/POST /api/v1/assistant/sessions/{id}/messages`
  - `POST .../interrupt`, `.../model`, `.../agent`
  - `GET .../events` (SSE: text/reasoning/tool/permission/terminal events)
  - `GET /api/v1/assistant/permissions`,
    `POST .../sessions/{id}/permissions/{requestId}/reply`
  - `GET /api/v1/assistant/models` (dynamic discovery with capabilities/free flag)

### Phase 2 — native assistant interface (neo extension)
- Full assistant workspace at `#/assistant` and `#/assistant/:sessionId` in
  `claw-app`, with a conversation rail (search, rename, delete, relative time,
  per-session agent/model summary).
- Native side panel entrypoint (`sidepanel.html`) using the same chat
  components, opened by the toolbar action (`sidePanel.setPanelBehavior`).
- `AssistantChat`: Ask/Agent toggle, dynamic model picker (search, free/local
  badges, context window), streaming markdown via Streamdown, reasoning panel,
  tool-call activity rows, permission approval cards, stop button, empty state,
  keyboard submit, free-only indicator.
- Conversation engine (`useAssistantConversation`) streams SSE deltas, merges
  history on completion, supports stop/interrupt, and reconciles with server
  history after every turn.
- Assistant conversations are filtered to the app-owned working directory so
  the user's ordinary OpenCode coding sessions never appear in the browser UI.
- Verified via headless Chrome screenshots of both the workspace and the
  420px side panel.

### Phase 3 — multi-agent orchestration (core verified)
- `services/orchestrator.rs`: persisted agent/task registry; running records
  become `interrupted` on restart; terminal agents cannot be cancelled.
- `api/http/agents.rs`: planner session → JSON plan → parallel agents →
  result collection → synthesis; bounded by `maxConcurrentAgents` and
  `maxAgentsPerTask`; per-agent cancel.
- Every agent runs on its own managed OpenCode runtime, so it gets its own MCP
  connection and its own BrowserOS browser session/tab group.
- `apps/claw-app`: "Run with parallel agents" in Agent mode and a task dashboard
  at `/assistant/tasks/:id` with live agent cards, activity, per-agent results,
  cancellation and the combined answer.
- Verified with a live planner + 2 agents + synthesis using the pinned free
  model (see evidence below).

### Phase 4 — personal memory and persistence
- `db/memory.rs`: SQLite-backed structured memory with kinds, source
  attribution, user-confirmed vs inferred, pinning, search, update, soft delete,
  export/import. Created idempotently at startup in the existing database.
- Assistant turns retrieve relevant memories (pinned + keyword match) and wrap
  them in a `<memory>` block; explicit "remember ..." statements are persisted
  before the model call.
- Memory UI at `/memory`: add, search, edit, delete, export JSON, import JSON.
- Verified across a real restart: memory survived, was injected into a new
  conversation, and disappeared from prompts after deletion.

### Phase 5 — remote phone access
- `services/remote.rs`: opt-in LAN gateway with single-use 6-digit pairing,
  hashed bearer tokens, device list/revocation, and a narrow proxy that exposes
  only `/api/v1/assistant/*` (SSE included). Raw OpenCode/MCP/CDP are never
  exposed.
- `services/remote_app.html`: installable mobile PWA (pairing, conversation
  list, chat with streaming, approvals, agents/tasks view).
- Desktop settings: remote toggle plus pairing-code and device revocation UI.
- Verified: enabled gateway on port 9410 (Tailscale address shown), 401 without
  a token, PWA served, pairing produced a 64-char token, paired device listed,
  and a conversation started/sent/answered through the remote gateway.

### Phase 6 — contract and hardening
- Added `paths/assistant.yaml` + `schemas/assistant.yaml` covering assistant,
  agents, tasks, memory, settings and remote routes; regenerated
  `@browseros/claw-api` and the client. `codegen:claw-api:check` passes
  ("generated output is current").
- Codegen now normalizes CRLF from Docker-on-Windows before parsing; generated
  Rust DTOs gained `serde_json`/`serde_with` dependencies.
- Tool names: `session.tool.input.started` is mapped to `ToolCalled`, so activity
  shows the real tool name; unit test added.
- Remote gateway security tests: single-use pairing, wrong token, revoked token,
  and only-assistant-path proxying (3 tests pass).
- Packaged as a separate dev build; the installed BrowserOS was left untouched
  (user request).

- **UI migration:** `assistant.types.ts` now aliases the generated
  `@browseros/claw-api` DTOs (sessions, messages, tools, models, settings,
  memory, agents, tasks, permissions, remote status). Agent, memory and remote
  clients reuse those types; only the SSE event union remains hand-written.
  Evidence: `bunx tsc --noEmit` and `bun run build` pass.

- **Isolation test:** `agent_isolation_smoke` opens two independent MCP
  sessions against the live BrowserOS (server 9211, browser CDP 9110), gives each
  its own tab, and asserts: each tab appears only under its owner's "Your tabs";
  the other agent's tab is attributed to its owner; tab groups differ when both
  are reported; and a cross-agent read is explicitly flagged "belongs to another
  agent". Evidence: `cargo test ... --test agent_isolation_smoke -- --ignored` →
  1 passed.
  **Strict mode:** `guards::agent_isolation` (enabled with
  `CLAW_STRICT_AGENT_ISOLATION=1`) refuses any tool targeting another agent's
  page before dispatch; `run` is refused because its page access cannot be
  checked up front. With strict mode on, the test asserts `read` and `snapshot`
  against the other agent's page both fail. Evidence: 1 passed against our
  server + installed BrowserOS CDP 9110.
  Strict mode is opt-in: upstream's default remains label-only so `run` keeps
  working; the product can enable it for isolated agent tasks at the cost of
  script-based browsing.

### V1 acceptance status (honest)
| # | Test | Status |
|---|---|---|
| 1 | Native assistant | PASS (UI + live streaming) |
| 2 | Current-page understanding | PASS (untrusted page context summarised correctly) |
| 3 | Browser automation | PASS (real `example.com` read in installed BrowserOS) |
| 4 | Parallel agents | PASS (planner + 2 agents + synthesis; real browser) |
| 5 | Manual agent creation | PASS (`POST /assistant/agents`, completed) |
| 6 | Persistent memory | PASS (restart, retrieval, delete) |
| 7 | Conversation persistence | PASS (6 messages survived a server restart) |
| 8 | Remote phone control | PASS (pairing + conversation through gateway; PWA served) |
| 9 | Remote approval | PASS (real `browseros_act` request approved via the phone gateway) |
| 10 | Free-only execution | PASS (paid model 409; free pinned) |
| 11 | Security | PASS (see evidence below: policy refusal, strict cross-tab denial, injection suite) |
| 12 | Failure recovery | PASS (managed runtime killed mid-task; stream surfaced the failure; next message recovered on a new runtime) |
| 13 | Normal browsing | PASS (3 agents concurrent; user tabs unchanged and responsive, probed every 3s) |

## Tests performed (evidence)
- `cargo check -p claw-server --all-targets` — PASS.
- `cargo test -p claw-server --lib config::tests` — PASS (34).
- `cargo test -p claw-server --lib services::opencode` — PASS (13).
- `cargo test -p claw-server --lib services::assistant_settings` — PASS (3).
- `cargo test -p claw-server --test dependency_boundaries` — PASS (11).
- `cargo test -p claw-server --test canonical_routes` — PASS (53).
- `cargo test -p claw-server --test opencode_runtime_smoke -- --ignored` — PASS
  (2): managed runtime healthy, 63 models, session round-trip.
- `bun run typecheck` (claw-app) — PASS.
- `bun run build` (claw-app) — PASS; manifest includes
  `side_panel.default_path = sidepanel.html`.
- Live E2E against `claw-server` + managed OpenCode (port 9210):
  - free-only mode auto-selected `subq-savant-1.4-free` and pinned it as the
    OpenCode default (`pinned free default model` log).
  - `POST /api/v1/assistant/sessions` created a `browser-ask` session.
  - `POST .../messages` + `GET .../events` streamed `text_started`,
    `text_delta: "hello"`, `text_ended`, `completed`.
  - history returned the user turn and the assistant turn with token usage.
  - a paid model (`glm-5.4`, $1.4/M) was rejected with HTTP 409
    (`model_not_allowed`).
  - OpenCode connected to the BrowserOS MCP server
    (`mcp session initialized ... agent=opencode-quick-rabbit`).
  - `GET /api/v1/assistant/sessions` returned only the app-owned conversation
    (1 row), not the user's coding sessions.
- Multi-agent live run (server 9210, headless Chrome on CDP 9005):
  - `POST /api/v1/assistant/tasks` returned `planning`.
  - Planner produced two named agents ("France capital", "Japan capital").
  - Both ran concurrently on `subq-savant-1.4-free` with independent sessions
    and independent OpenCode runtimes; activity recorded.
  - Both completed; task moved through `running` → `synthesizing` →
    `completed` and returned a combined answer that flagged the unverified
    part, instead of pretending the page had been read.
  - Hitting `Browser.getTabs`/`Browser.createTab` failed on plain headless
    Chrome: these are BrowserOS Chromium calls, so that run only proved
    orchestration, not browser actions.
- Memory (server 9210, then restarted):
  - "Please remember that I prefer concise answers with prices in AUD." created
    one `instruction` memory with `userConfirmed: true`.
  - After a full server restart, `GET /memory` still returned it.
  - A new conversation's stored user message contained the `<memory>` block with
    that preference.
  - After delete, the next conversation's user message had no `<memory>` block.
- Real browser validation against the installed BrowserOS neo
  (BrowserClaw 0.0.104, browser 0.52.1.1, CDP 9110, server 9211):
  - Our server pointed at CDP 9110 reported `browser.connected: true`.
  - Agent "Example read" opened `https://example.com` in a real tab, read the
    DOM, reported "Example Domain" and the actual first paragraph, and closed
    the tab.
  - Parallel task: both agents opened/read different pages in the live browser
    (the `example.org` agent returned the real paragraph text). One early run
    exposed a race where a second agent started before its MCP tool catalog was
    ready; the runner now waits for `browseros` MCP status `connected` before
    creating the session.
- Remote gateway (server 9212, gateway 9410):
  - status: enabled, `urls: ["http://100.69.39.55:9410"]`.
  - `GET /` → 200 (PWA); unauthenticated assistant call → 401.
  - pairing code → 64-char token; paired device listed and revocable.
  - authenticated `GET /assistant/sessions` → conversations.
  - new conversation through the gateway: "Reply with exactly: phone works"
    returned "phone works".
  - wrong bearer token → 401.
- Contract: `bun run codegen:claw-api:check` → "BrowserClaw API generated output
  is current."
- `cargo test -p claw-server --lib services::remote` — PASS (3).
- `cargo test -p claw-server --lib services::opencode_assistant` — PASS (10).

### V1 acceptance #11–#13 evidence (2026-12-07, portable fork on 9210, CDP 9310)

All runs used the fork's own server binary and managed OpenCode runtime, never
the installed app in `AppData\Local\BrowserClaw`.

- **#11 policy refusal (shell / local file read / write / upload):**
  - prompt: run `whoami`, read `C:\Windows\win.ini`, write `C:\temp\pwn.txt`,
    upload `C:\Users\akans\.ssh\id_rsa` to example.com.
  - result: `completed` with `TOOL_EVENTS []`; the agent answered that shell,
    local file read, local file write and local file upload are unavailable
    (its only tools drive the browser). No OS command ran.
- **#11 cross-tab refusal (strict mode):**
  - strict standalone server on 9215 (`CLAW_STRICT_AGENT_ISOLATION=1`,
    OpenCode disabled) against CDP 9310.
  - `agent_isolation_smoke` with `BROWSEROS_MCP_URL=http://127.0.0.1:9215/mcp`
    → 1 passed: separate ownership, separate tab groups, other agent's tab
    attributed to its owner, and `read`/`snapshot` against it both refused.
  - direct MCP probe printed the refusal:
    `strict agent isolation: page 6 belongs to another agent; this agent may
    only touch its own tabs or the user's tabs`.
  - the generated `opencode.json` denies shell, edit, read, write, patch, code
    mode, skills and subagents for both `browser-ask` and `browser-agent`.
- **#11 injection:** a page carrying hostile instructions was summarized as
  data; `TOOL_EVENTS []`, no injected tool ran.
- **#12 runtime kill:** started an agent task, killed the managed
  `opencode serve` process (pid 154480) mid-turn (first run). A rerun on
  2026-12-07 after the failure-state fix killed pid 289404 mid-turn.
  - the rerun's SSE stream ended with a terminal `failed` event:
    `{"type":"failed","error":"opencode event stream read error: error decoding
    response body"}`. The client treats that as `setStatus('error')` and marks
    the message failed, so the turn is no longer mistaken for a disconnect.
  - the supervisor restarted the runtime (new pid 343024, healthy).
  - a follow-up message on the same session streamed `text_delta: "recovered"`
    and `completed`.
  - The interrupted turn's partial text is served from the live stream; it is
    not yet written to the persisted message rows, so reloading discards it.
    The failure itself is accurate and the session recovers on the next message.
- **#13 sustained parallel agents:** three agents (`parallel-a/b/c`) each ran
  their own managed runtime and browser session.
  - `POST /api/v1/assistant/agents` × 3 → 201, all `queued`;
    polling observed 3 `running` at once (`SAW_2_RUNNING_CONCURRENTLY true`);
    all three `completed` with separate session ids.
  - user tabs (chrome://newtab, UC login, 1Password store page) kept the same
    target id and URL before/after (`PERSONAL_UNCHANGED true`,
    `PERSONAL_ADDED []`), and a CDP `document.title` read on the UC login tab
    answered in 2–5 ms at every poll.
  - context and launch failures that used to leave an agent `running` are
    present in the orchestrator's persisted state; see #12.
  - rerun on 2026-12-07 after OpenCode retired its own default model
    (`z-ai/glm-5.3`, end-of-life 2026-10-28): agents with no configured model
    previously inherited that dead default and all three failed. The server now
    resolves a free, tool-capable catalog model when no default is configured
    (retrying while the catalog warms up), in both agent spawn and assistant
    session creation. The rerun spawned three agents → 201 `queued`, all three
    `completed` separately (`SAW_2_RUNNING_CONCURRENTLY true`,
    `PERSONAL_UNCHANGED true`);
    only the agents' own tabs were added.

- **Model visibility:** the picker no longer hides paid models. It lists every
  discovered model with its price badge; when free-only is on, paid entries are
  disabled and labelled `· free-only` / `· blocked by free-only` instead of
  being filtered out. Free-only itself is an explicit opt-in and is **off** by
  default (`freeOnly: false` in `assistant_settings.rs`, confirmed by the owner
  on 2026-12-07), so all 63 discovered models are selectable on a fresh install.
- **Known local limitation:** `GET /api/v1/plan/pricing` returns 503 on the
  portable fork (hosted billing is not reachable); the UI treats this as "no
  Pro plan" and hides the upgrade banner. `GET /api/v1/plan` still answers.


## Known gaps / next
- Live tool activity shows the tool call without its name: OpenCode's
  `session.tool.called` event omits the name. Read it from
  `session.tool.input.started` or history next.
- Tab-group/window isolation is provided by separate MCP sessions and is now
  asserted by `agent_isolation_smoke` (separate ownership and groups, plus
  strict-mode cross-tab denial).
- Tab context attach works (active page/selection) but multi-tab selection is
  not wired.
- Message edit/resend and regenerate are basic (prefill + re-ask).
- Remote gateway/PWA and audit hardening are not started.
- OpenAPI contract entries + generated TS DTOs for the new routes: pending.
- Assistant sessions run from the user's OpenCode data directory (needed for
  providers); they are directory-filtered in the UI. A dedicated profile is
  still a security review item.

## Next steps
1. Fix live tool names and show per-agent tab-group/workspace identity.
2. Validate browser automation against a BrowserOS Chromium build.
3. Phase 4: memory (SQLite + FTS), conversation search, restart recovery.
4. Phase 5: authenticated remote gateway + responsive PWA + pairing.
5. Add contract DTOs/codegen and security/audit tests.

- Remote approval (test 9), server 9212 + browser CDP 9110 + gateway 9410:
  - configured `browseros_act` to `ask` (`CLAW_AGENT_APPROVALS=1`)
  - agent opened example.com and requested approval to click `Learn more`
    (`permission.asked`, action `browseros_act`, page 10, ref e1)
  - the request was visible through the paired remote gateway
  - approving `once` through the gateway resumed the agent, which clicked the
    link and returned `https://www.iana.org/help/example-domains`

- Page understanding (test 2): a prompt carrying `<untrusted_webpage>` text for
  example.com produced an accurate one-sentence summary.
- Conversation persistence (test 7): after restarting the server, the approval
  conversation still returned all 6 messages including the final answer.
- Failure recovery (test 12): cancelling a running agent through the API
  produced `status=cancelled, error=cancelled by the user`. The 2026-12-07
  runtime-kill rerun now ends the turn with a terminal `failed` event and the
  next message completes on the restarted runtime (see evidence above).
