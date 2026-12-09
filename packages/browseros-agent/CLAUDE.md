# Roo agent workspace: contributor ground rules

A Bun monorepo for Roo's local agent server, agent extension UI, onboarding app, and shared
packages: `apps/` holds the server and UIs, `packages/` the shared libraries.

## Before you push

```sh
bun run check   # lint, typecheck, Fallow
bun run test    # the Bun test suites
```

After docs-only changes, also run `git diff --check`. After release or build changes, run the
matching `bun run build:*` command.

## Live browser tests

The server's browser tests (`apps/server/tests/__helpers__`) start their own headless browser;
run them with `cd apps/server && bun run test:browser`. Use `bun run dev:watch` for interactive
app work.

## Conventions

- Use Bun for TypeScript: `bun <file>`, `bun test`, `bun install`, `bun run <script>`. Bun loads
  env files itself, so add dotenv only when a script proves it needs it.
- Write extensionless TypeScript imports: `./utils`, not `./utils.js`.
- Name folders and multi-word non-component files in kebab-case; `apps/app/CLAUDE.md` lists the
  UI exceptions.
- Put shared constants and types in `@browseros/shared` (entry points in its `package.json`
  `exports`) instead of inline magic values.
- Write logger messages as plain text. Development logging already prefixes file, line, and
  function, so a `[prefix]` tag repeats it.
- New packages go in `packages/`, apps in `apps/`. A package exposes
  narrow `package.json` `exports` entries, each with `types` and `default`, rather than a
  package-wide `index.ts` barrel.

## Code comments

- **Default to explanatory comments for non-trivial code.** A new engineer should understand the
  architecture without reconstructing it across several files.
- Names explain local behavior. Comments explain system-level purpose, ownership, data flow, and
  important tradeoffs.
- Add comments at important seams: process or thread boundaries, async handoffs, lifecycle and
  cleanup, cancellation, permissions, protocol translation, request correlation, ordering, and
  persistence.
- Explain hidden constraints and what would break if an invariant were removed.
- New non-trivial modules and central types should have a concise docstring explaining their role
  in the larger system.
- Multi-step flows spanning several files may use a short block comment or ASCII diagram.
- Docstrings may use 1–3 concise sentences. Complex interfaces may use a short paragraph when
  necessary.
- Before finishing a non-trivial change, review every modified file for missing architectural
  context.
- Keep straightforward code uncluttered. Avoid line-by-line paraphrases, PR narration, stale TODOs,
  and commented-out code.

## Where to look

- Server work: `apps/server/CLAUDE.md`.
- Extension and app UI work: `apps/app/CLAUDE.md`.
