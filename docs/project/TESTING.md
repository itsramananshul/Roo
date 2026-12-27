# Testing

How Roo's agent workspace is checked. Commands run from
`packages/roo-agent` unless a step says otherwise.

## Static checks

- `bun run typecheck`: every workspace package. To check one package, run
  `bun run typecheck` in its directory (`apps/server`, `apps/app`,
  `packages/browser-mcp`, `packages/browser-core`, ...).
- `bunx @biomejs/biome check <changed files>`: lint, format and import order
  for the files a change touches. The pre-commit hook runs the same check on
  staged files.
- `bun run fallow`: unused files and exports, circular dependencies and
  private-type leaks. The repository has existing findings, so compare against
  the base branch rather than expecting a clean run.

## Unit and route tests

Tests use `bun test`. On a machine with limited memory, run one file at a
time (`bun test <file>`) rather than a whole suite.

- Server: `cd apps/server && bun run test:<group>`, where the groups are
  `agent`, `api`, `browser`, `core`, `integration`, `lib`, `root` and `tools`.
  `test:all` runs every group.
- Extension: `cd apps/app && bun run test`. It runs `wxt prepare` first so the
  generated types exist.
- Packages: `bun test` inside `packages/browser-mcp`, `packages/browser-core`,
  `packages/shared` and the others.
- Dev launcher: `cd tools/dev && go vet ./... && go test ./...`.

## Browser-backed tests

The `browser` and `integration` server groups, and `bun run test:main`, start a
real browser. They read the executable from `ROO_BINARY` (`BROWSEROS_BINARY`
still works for one release). Without `ROO_BINARY` those tests are skipped with
one line; they never fall back to the installed Roo. A `ROO_BINARY` path inside
an installed Roo (`/Applications/Roo.app`, `C:\Program Files\Roo` or
`%LOCALAPPDATA%\Programs\Roo`) is refused unless `ROO_TEST_ALLOW_INSTALLED_BROWSER=1`
is set.

## Builds

- `bun run build:agent` builds the extension.
- `bun scripts/build/server.ts --target=<target> --ci --no-upload` builds one
  server binary without uploading anything (for example `darwin-arm64` or
  `windows-x64`). `--target=all` also stages remote resources and needs network
  access.

## Live checks

Run these in a Roo build with the agent server running:

1. Memory: create and pin a note, ask an ACP turn to recall it, check its
   `useCount`/`lastUsedAt`, repeat with memory off and with `persist: false`,
   then delete the note in Settings → Memory.
2. Phone: turn on Settings → Phone control, run the QR or code flow, open
   `/remote?code=...`, pair, list conversations, send from the page, view the
   active tab, revoke the device, and confirm the token is rejected.
3. Glow: open a contextual panel for a real tab, send, and poll the tab for
   `#roo-glow-overlay` until the run ends.
4. Page context: submit from a page and confirm the server prompt carries the
   visible text and headings block (unit tests cover the renderer).
5. Coding agents: send one short `persist: false` turn per installed CLI.
   Launch the browser from a shell without `ANTHROPIC_BASE_URL` or
   `ANTHROPIC_API_KEY` set, or Claude Code talks to whatever gateway those point
   at. Codex needs a model the account can use.
6. Evaluate timeout: run `evaluate` with `while (true) {}` and a short
   `timeout`; the tool should answer "script stopped after N s: it was still
   running" and the tab should stay responsive.
