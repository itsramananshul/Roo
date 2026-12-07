# Roo

**Roo** is a desktop browser with an agent side panel that runs on your own machine.
Pick a model provider or one of the coding agents you already use, give it a task, and
keep browsing while it works.

Roo is built on [BrowserOS neo](https://github.com/browseros-ai/BrowserOS). The browser
shell is Chromium; the assistant is a native extension plus a local Bun server, so
conversations, memory and tool activity stay on your computer.

![Roo home screen: "What should your agent work on next?" with the provider picker and a running agent](docs/images/roo/home.png)

## What it does

- **One picker over everything you have connected.** Native model providers (OpenAI,
  Anthropic, Google, OpenRouter, any OpenAI-compatible endpoint) and CLI agents
  (Claude Code, Codex, Gemini, OpenCode, or a custom ACP agent) sit in the same list.
  Model lists load lazily per agent and are cached.
- **The panel opens when you want it.** Alt+A or the toolbar opens the side panel on
  the current tab. Runs continue server-side while you browse, and each conversation
  stays pinned to its own agent and model, so several can run in parallel.
- **Access modes.** *Full access* (the default) gives the agent every native browser
  capability, including opening as many tabs as it needs, with no per-action prompts.
  *Auto* keeps autonomous browser control without shell access. *Manual* makes the
  agent act only on explicit orders.
- **Page awareness.** Every message carries the active tab's visible text, headings and
  metadata, so you never attach the page by hand. `@` pulls any other tab in the window
  into the conversation. When the agent actually acts, it reads an accessibility tree
  with element refs.
- **Personal memory.** Roo learns standing preferences from conversations and keeps the
  notes you ask it to remember in the local SQLite database. Memory has its own settings,
  a per-conversation toggle, search, inspection and deletion, and answers say which notes
  they used. Incognito conversations are never learned from.
- **A live indicator.** The tab an agent is working in shows a glow while the run is
  active, with a stop control.
- **Phone control.** Pair a phone by scanning a QR code on your network (LAN, or a
  Tailscale address), then use the same conversations from the phone: send a message,
  watch tool activity, stop a run.

## Repository layout

The assistant lives in `packages/browseros-agent`:

```
packages/browseros-agent/
├─ apps/
│  ├─ app/        WXT + React MV3 extension: side panel, settings, new tab, content scripts
│  ├─ server/     Bun + Hono server: chat routes, AI SDK agent loop, browser MCP tools,
│  │              ACP runtime for CLI agents, SQLite (Drizzle) storage
│  └─ app-onboard/  first-run flow
├─ packages/      shared schemas, browser MCP tools, browser core, ACP provider
└─ scripts/       dev launchers, build scripts, live-browser test harness
```

The extension talks to the server over HTTP on `127.0.0.1` (or the machine's LAN /
Tailscale address for the phone). The server drives the browser over CDP and exposes
the browser tools to both LLM providers and ACP agents.

## Development

Everything runs with [Bun](https://bun.sh) (1.3+) and Node 22+ for the browser test
launcher.

```sh
cd packages/browseros-agent
bun install

# extension
bun run build:agent

# local server (needs a sidecar JSON with ports and directories)
bun run start:server

# extension development against a dev browser
bun run dev:watch -- --new
```

The server takes a config file:

```json
{
  "ports": { "server": 9215, "cdp": 9310 },
  "directories": { "resources": "<path to server resources>", "execution": "<log/out dir>" }
}
```

Pass it with `bun run start:server -- --config <path>` (or run
`apps/server/src/index.ts --config <path>` directly).

### Checks

```sh
bun run check      # Biome, typecheck, Fallow
bun run test       # test suites
bun run build:agent
bun run build:server
```

Focused suites: `bun run test:main`, `bun run test:api`, `bun run test:agent`.
Extension-only: `cd apps/app && bun run typecheck && bun run test`.

Live browser tests use the launcher in `scripts/` and read `BROWSEROS_CDP_PORT`; see
`packages/browseros-agent/CONTRIBUTING.md`.

## Phone pairing

Enable remote access in Roo's settings. The server shows a pairing code and the
addresses it can be reached on, including a Tailscale `100.x.y.z` address when Tailscale
is running. Scan the code from the phone, or open the `/remote` page in the phone's
browser. Paired devices are listed and can be revoked.

Remote access is plain HTTP on the local network. Use it on networks you trust, or use
Tailscale so traffic is carried inside the tailnet.

## License

Roo is distributed under the [GNU Affero General Public License v3.0](LICENSE).
It builds on BrowserOS neo, also AGPL-3.0. The original project README is kept as
[README.browseros-neo.md](README.browseros-neo.md).
