# Roo agent platform

This workspace is Roo: the side-panel extension, the local server that runs the agent, and
the browser tool catalogue. Roo's product is the native side panel plus server. The older
`claw-*` projects are still in the tree for history, but they are not built into or loaded
by Roo. Some directory, package and file names (this folder, `@browseros/*` packages, build
artifact names) are legacy identifiers awaiting a rename; use them as they are.

User documentation lives in [`docs/`](../../docs) (a Mintlify site). Engineering notes,
including architecture, security, remote access and test evidence, live in
[`docs/project/`](../../docs/project).

## Workspace layout

```
packages/browseros-agent/
├─ apps/
│  ├─ app/            the extension (WXT + React, MV3): side panel, settings, new tab,
│  │                  Files shelf, playbooks, schedules and watches, updates, voice,
│  │                  content scripts (page context, selection, voice hotkey, glow)
│  ├─ server/         the local server (Bun + Hono): /chat and the run registry, the
│  │                  native agent loop (AI SDK), the ACP runtime for CLI agents and CLI
│  │                  discovery, memory, schedules, page watches, playbooks, sandbox,
│  │                  updates, transcription, phone access, SQLite via Drizzle
│  ├─ app-onboard/    first-run flow
│  └─ claw-app/, claw-onboard/, claw-server/   legacy projects, kept for history, not shipped
├─ packages/
│  ├─ browser-mcp/    the browser tool registry (src/tools) and the document engine
│  │                  (src/documents: PDF, Office, OCR, invoices)
│  ├─ browser-core/   CDP session, snapshots, input
│  ├─ acpx-ai-provider/  ACP provider used to drive CLI agents
│  ├─ shared/         schemas, constants and env registry shared by app and server
│  └─ …               build tooling, CDP protocol types, diagnostics
├─ scripts/           build scripts (scripts/build/*.ts), test-suite runner, codegen
└─ tools/             dev launcher (tools/dev), test-browser launcher
```

Where to add things:

- **Browser tools**: `packages/browser-mcp/src/tools/`, registered in `registry.ts`.
- **Tools that need server state** (playbooks, watches, sandbox): factories in
  `apps/server/src/api/services/mcp/server-tools.ts`. Both lists are served on one `/mcp`
  catalogue to native agents, CLI agents and external MCP clients. Mark a tool
  `readOnlyHint: true` only if it changes nothing, and update
  [`docs/tools.mdx`](../../docs/tools.mdx).
- **Database changes**: schema in `apps/server/src/lib/db/schema/`, migrations in
  `apps/server/src/lib/db/migrations/`.

## Setup

Bun is the only package manager (`packageManager: bun@1.4.2`; npm, yarn and pnpm are
blocked).

```sh
cd packages/browseros-agent
bun install
```

### Environment files

Two root env files, both gitignored: `.env.development` (dev, tests, codegen) and
`.env.production` (release builds). Their tracked templates, `.env.development.example` and
`.env.production.example`, are generated from
[`packages/shared/src/env/registry.ts`](packages/shared/src/env/registry.ts). Run
`bun run env:examples` after changing the registry; CI checks for drift.

### Server config

The server reads a sidecar JSON passed with `--config <path>` (see `config.sample.json`):

| Field | Meaning |
|---|---|
| `ports.server` | HTTP port for the extension API, `/mcp` and the phone page |
| `ports.cdp` | Chromium's CDP port; the server connects as a client |
| `ports.proxy` | Browser proxy port |
| `directories.resources` | Packaged resources (bundled Bun, etc.) |
| `directories.execution` | Logs and scratch output |
| `flags.allow_remote_in_mcp` | Allow non-loopback MCP clients (default false) |
| `instance.*` | Optional install and version metadata |

## Everyday commands

Run from `packages/browseros-agent` unless noted.

| Task | Command |
|---|---|
| Typecheck every package | `bun run typecheck` |
| Lint (Biome) | `bun run lint` (`bun run lint:fix` to apply fixes) |
| Lint + typecheck + Fallow | `bun run check` |
| All test suites | `bun run test` |
| Server test groups | `cd apps/server && bun run test:api` (also `test:agent`, `test:tools`, `test:lib`, `test:browser`, `test:integration`) |
| Browser tool tests | `cd packages/browser-mcp && bun test` |
| Extension tests / typecheck | `cd apps/app && bun run test` / `bun run typecheck` |
| Run the server against a dev browser | `bun run start:server` (uses `config.dev.json` and `.env.development`) |
| Extension dev loop | `bun run dev:watch` (or `dev:watch:new`, which passes `--new`) |

Typecheck uses the native TypeScript 7 compiler, which does **not** pick up `@types/*`
packages implicitly. Each tsconfig lists its ambient types in `compilerOptions.types`. A
package that omits them looks fine in an editor and fails with `Cannot find name 'Bun'`.

Repo-wide `bun run lint` can report CRLF formatting noise on Windows checkouts; judge a
change by `bunx biome check <changed files>`.

## Builds

### Extension

```sh
bun run build:agent        # wxt build → apps/app/dist/chrome-mv3
```

### Server

```sh
bun scripts/build/server.ts --target=darwin-arm64 --ci
bun scripts/build/server.ts --target=windows-x64 --ci
```

The output is `dist/prod/server/browseros-server-resources-<target>.zip`, and its
`artifact-metadata.json` carries the version from `apps/server/package.json`.

- `--ci` builds locally without R2 upload credentials and inlines placeholder values for the
  production-only variables (`POSTHOG_API_KEY`, `SENTRY_DSN`). Without `--ci` or `--no-upload`,
  a build tries to upload to R2.
- Prefer one `--target` at a time for local builds; `--target=all` also stages remote
  resources and needs network access to R2.

## Releasing

[`RELEASING.md`](RELEASING.md) is the checklist: version bumps (they must agree, or the
updater keeps offering the release you just installed), the server build, the macOS DMG
(packaged by a script outside this repository) and Windows installer, asset names the
updater matches, and publishing on GitHub Releases. The updater itself lives in
`apps/server/src/lib/updates/` and `apps/app/screens/updates/`.

## License

AGPL-3.0-or-later, as the rest of the repository; see [LICENSE](../../LICENSE) and the
[root README](../../README.md).
