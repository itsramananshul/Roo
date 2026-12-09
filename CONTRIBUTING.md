# Contributing to Roo

Thanks for helping make Roo better. Bug reports, ideas, documentation fixes and code are all
welcome.

## Ways to help

- **Report a bug.** Open an [issue](https://github.com/itsramananshul/Roo/issues/new/choose) with
  the steps to reproduce it, what you expected, and your Roo version (Settings → About).
- **Suggest a feature.** Open a feature request and describe the problem it solves.
- **Fix something.** Small fixes can go straight to a pull request. For larger changes, open an
  issue first so we can agree on the approach.
- **Security issues** go through [SECURITY.md](.github/SECURITY.md), never public issues.

## Where the code lives

| Path | What it is |
|---|---|
| `packages/browseros-agent/apps/app` | The extension: side panel, settings, new tab (WXT + React, Manifest V3) |
| `packages/browseros-agent/apps/server` | The local server: chat, the native agent loop, CLI agents over ACP, memory, schedules, storage (Bun + Hono + Drizzle) |
| `packages/browseros-agent/packages/browser-mcp` | The browser tool catalogue and document engine |
| `packages/browseros-agent/packages/browser-core` | The Chrome DevTools Protocol layer the tools use |
| `packages/browseros-agent/packages/shared` | Schemas and constants shared by the app and server |
| `packages/browseros` | The Chromium build |
| `docs/` | User documentation (Mintlify) |

## Development setup

You need [Bun](https://bun.sh) and macOS, Windows or Linux.

```bash
cd packages/browseros-agent
bun install
cp .env.development.example .env.development
bun run typecheck
bun run lint
```

The agent platform's `README.md` covers the dev loop: running the server and extension against a
local browser, the test suites, and the production builds. `RELEASING.md` beside it describes
how a release is cut.

## Pull requests

1. Branch from `main`.
2. Keep each pull request to one change, with tests where behaviour changes.
3. Run `bun run lint` and the typecheck for the packages you touched, plus the tests next to your
   change (run one test file at a time with `bun test <path>`).
4. Use a [Conventional Commits](https://www.conventionalcommits.org) title, for example
   `fix(server): keep the session when a tool is stopped`.
5. If you add or change an agent tool, update the [tools reference](docs/tools.mdx) in the same
   pull request.

## License

Roo is licensed under [AGPL-3.0](LICENSE). By submitting a contribution you agree that it is
licensed under the same terms.

Please follow the [Code of Conduct](.github/CODE_OF_CONDUCT.md) in all project spaces.
