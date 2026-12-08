# Testing (V1)

## Native-first surface (2026-12-07)

Commands used for the native product, from `packages/browseros-agent`:

- `bun run typecheck` — monorepo; all packages pass.
- `bunx biome check <changed files>` — changed/new files only. Repo-wide
  `bun run lint` still shows pre-existing CRLF formatting noise in untouched
  files, so judge a change on its own files.
- `cd apps/server && bun run test:api` — 307 pass / 0 fail (the Windows launcher
  and tool-count test defects were fixed on 2026-12-08).
- `cd apps/server && bun run test:agent` — 246 pass / 0 fail.
- `cd apps/server && bun run test:tools` — 256 pass / 0 fail on Windows (the
  filesystem assertions were made host-independent: POSIX spelled paths for
  find/grep, temp-directory name for `pwd`, a shell-builtin loop for the
  timeout case, and no cmd-literal quotes when writing a file).
  `test:lib` still fails on Windows harness assumptions only: `EBUSY` when a
  temp SQLite dir is removed right after `closeDb()` and POSIX path
  expectations. `test:integration` spawns the hardcoded macOS app path and has
  no Windows override, so it cannot run here.
- `bun test apps/server/tests/lib/remote apps/server/tests/api/routes/remote.test.ts`
  — 12 pass; the memory suites add 17 (29 combined).
- `cd apps/app && bun run test` — 66 of 67 files; the failure is the pre-existing
  `archiveSourceMaps` test (needs `wxt` resolved in the runner).
- `bun run build:agent` — pass. A Windows server binary is built with
  `bun scripts/build/server.ts --target=windows-x64 --ci --no-upload`; the CI
  mode inlines `NODE_ENV=production` and placeholder analytics keys. The default
  `--target=all` path then stages R2 resources and fails offline (`ECONNREFUSED`),
  but the compiled exe is already written by then.
- `bun run test:main` — its integration helper cannot start a browser on this
  machine (hardcoded macOS binary), so it fails before assertions; the tools
  group runs on its own via `test:tools`.

Live checks used in this round, in the Neo fork (CDP 9310, native server 9215):

1. Memory: create + pin a note, ask an ACP turn to recall it, verify the
   `useCount`/`lastUsedAt`, repeat with memory off and with `persist: false`,
   then delete it in Settings → Memory.
2. Phone: enable remote access from Settings → Phone control, run the QR/code
   flow, open `/remote?code=...`, pair, list conversations, send from the page,
   revoke, and confirm the token is rejected.
3. Glow: open a contextual panel for a real tab, send, and poll the tab for
   `#browseros-glow-overlay` until the run ends.
4. Page context: submit from a page and confirm the server prompt carries the
   visible text/headings block (unit tests cover the renderer).
5. CLI matrix: send one short `persist: false` turn per agent. Launch the app
   from a shell without `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY` set, or Claude
   Code talks to whatever gateway those point at. Codex needs a model the
   account can access; Gemini CLI 0.45.2 refuses individual accounts upstream.

## Baseline / smoke (run before/after major changes)
- cargo test -p claw-server (or targeted modules) for Rust backend.
- un run typecheck / package tests in packages/browseros-agent as affected.
- un run dev:claw:watch:new manual smoke (Windows notes as needed).

## Phase 1 (OpenCode runtime)
- Unit: config/path resolution, command args, port selection, health parsing, lifecycle state transitions.
- Integration: start managed opencode serve on loopback, query health/models, create session/message, cancel, shutdown.
- Failure: missing binary, port conflict, crash restart, stale process cleanup.

## Phase 2 (Assistant UI)
- UI/manual: sidebar opens, Ask/Agent toggle, model select, streaming, stop/regenerate/edit-resend, tab context attach.

## Phase 3 (Multi-agent)
- Integration: spawn 4 child agents with isolated workspaces; verify parallel progress and isolated tab groups.
- Failure: agent error/cancel/budget exceeded doesn't break others.

## Phase 4 (Memory/persistence)
- Integration: remember preference -> restart -> retrieve -> delete -> not retrieved.
- Verify no secrets stored.

## Phase 5 (Remote)
- Pair device via QR/code, run task from phone, observe stream/progress, approve/deny permission, revoke device.

## V1 acceptance mapping
- Test 1-13 from master spec tracked in PROGRESS with evidence (logs/screenshots/tests).

## Final V1 run (2026-12-07)
- `cargo test -p claw-server` targeted suites: config (34), opencode services
  (13), assistant settings (3), dependency boundaries (11), canonical routes
  (53), remote (3), opencode_assistant (10) — all pass.
- `cargo test -p claw-server --test opencode_runtime_smoke -- --ignored` — pass
  (managed runtime healthy, 63 models, session round-trip).
- Strict isolation:
  `BROWSEROS_MCP_URL=http://127.0.0.1:9215/mcp cargo test -p claw-server
  --test agent_isolation_smoke -- --ignored` — 1 passed, including cross-agent
  `read`/`snapshot` refusal.
- `bun run typecheck`, `bun run build`, `bun run codegen:claw-api:check` — pass.
- Runtime kill: killed `opencode serve` mid-turn; stream ended with `error`,
  runtime restarted (new pid), follow-up message `completed`.
- Parallel agents: 3 agents ran concurrently on the portable fork; user tabs
  kept the same id/URL and answered CDP title probes in 2-5 ms throughout.
- Security probe: shell/file/upload request completed with `TOOL_EVENTS []`.
- Portable fork limitation: `/api/v1/plan/pricing` → 503 (hosted billing
  unreachable); expected, UI degrades to no Pro banner.

