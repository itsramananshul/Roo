# Upstream Sync

## Remotes
- origin: https://github.com/itsramananshul/BrowserOS.git (fork, push target)
- upstream: https://github.com/browseros-ai/BrowserOS.git (source)

## Branches
- main: stable mirror/base
- develop: integration branch
- eature/*: scoped work branches

## Sync practice
- Keep changes modular (prefer packages/browseros-agent over Chromium patches).
- Avoid rewriting upstream history; no force-push.
- Periodically git fetch upstream and rebase/merge into develop after V1-critical features stabilize.
- Record conflicts/resolutions and any fork-only patches here.

## Status
- 2026-12-07: remotes configured; develop created from main (86d302c2e).
- 2026-12-07: V1 work lives on `feature/phase-1-opencode-runtime`; origin is
  pushed there, `main` untouched, no force-push. Fork-only surface is confined
  to `packages/browseros-agent` (claw-server assistant/agents/remote, claw-app
  assistant UI) plus `docs/project`; Chromium patches are not modified.
- Fork-only behavior to re-check on each upstream merge: managed OpenCode
  runtime and generated `opencode.json` policy, assistant HTTP/SSE API,
  orchestrator, remote gateway, and the model picker's "all models, paid
  blocked in free-only" behavior.
- Local-only limitation, not an upstream issue: `/api/v1/plan/pricing` returns
  503 where hosted billing is unreachable.

