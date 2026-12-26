# Provenance

Inlined snapshot of `acpx-ai-provider` from https://github.com/DaniAkash/agent-toolkit (monorepo path `packages/acpx-ai-provider`). The repository was previously named `DaniAkash/acpx`; historical metadata in the pinned tag may still use that name.

- Upstream commit: `ffb54400bf581e61c4cfcba3dccfcb72bc5cd44d`
- Upstream tag: `acpx-ai-provider-v0.0.6`
- Upstream version at snapshot: `0.0.6`
- AI SDK line: v6 (`ai >=6.0.0`, `@ai-sdk/provider ^3.0.10`, `@ai-sdk/provider-utils ^4.0.26`)
- Inlined on: 2026-07-21

## Why inlined

Roo wants to edit the provider in place without a round-trip through npm publish. The upstream package continues to exist and may keep publishing separately; this copy is a hard fork with no automatic upstream sync.

## Current compatibility and upstream review

The original snapshot targeted AI SDK v6. Roo has since migrated this fork to AI SDK v7 (`@ai-sdk/provider ^4`, `@ai-sdk/provider-utils ^5`) and incorporated upstream changes. The workspace package is now version `1.0.0`; the snapshot version above records its original provenance.

Reviewed against upstream `main` at `1afa195fd576ff4d8af7859c5af8e2d672639ef5` on 2026-09-08; the latest published provider was `1.0.0`. Live usage events, available-command subscriptions, slash-command event routing, defensive-copy getters, tool-input ID correlation, and the explicit event-emitter type were already present locally. Ported the remaining selected-agent compaction lookup fix from upstream commit `0390bb75183bce4a51a13932475c20ea52aada53` (#80).

Upstream's event translator still groups only by text/reasoning stream at that revision. The message-boundary handling described below is a Roo fix.

Also synchronized five stale usage-test expectations with upstream: `size` is exposed as `providerMetadata.acpx.contextWindow`, not as cached input tokens. The implementation already followed this contract.

## Divergence policy

Edits to this directory are made freely. There is no obligation to sync back to upstream. Apply compatible upstream fixes as ordinary changes to this directory and record their revisions here. Preserve the original snapshot revision above and review local adaptations before replacing source wholesale.

## Third-party source

None incorporated. This is a clean-room provider built on the acpx runtime; its dependencies (`@ai-sdk/provider`, `@ai-sdk/provider-utils`, both MIT) are declared as ordinary package dependencies, not vendored source.

## Local patches (diverged from the snapshot above)

- Stripped explicit `.ts` extensions from internal relative imports across `src/` and `test/` (`from './x.ts'` becomes `from './x'`). Required because the consuming `apps/server` typechecks under `moduleResolution: bundler` without `allowImportingTsExtensions`, and it deep-checks the imported source; explicit `.ts` specifiers would trip TS5097. Matches the extensionless-import convention already used by the sibling `agent-mcp-manager` package.
- Verified clean against the repo's Biome config; `biome check` reports no changes (no reformatting was needed).
- A tool call is reported as soon as it runs, instead of together with its result, so its step shows as running. It counts as running once its status is `in_progress` or its input has arrived, and is reported again when that input changes.
- Not vendored: `test/e2e/` (spawns real Claude/Codex/Gemini agents) and `bunup.config.ts` (no build step here; the package exports raw TS source).
- The output of commands that an agent reports only in `_meta` (Codex) is the result of the tool call. This needs `patches/acpx@0.19.3.patch`.
- AI SDK v7 file-data normalization and inline text/JSON attachments; these are not present in the upstream source reviewed above.
- The final `tool-call` and `tool-result` carry the latest title the agent gave the call, not the first one. Claude Code opens a call with a placeholder ("Terminal") and sends the real title in an update.
- Optional persistent-state deletion on `close()` and structured argv in agent-registry overrides.
- A tool call's input is never reported as its result. A result may arrive in any update, since the terminal one carries only what changed; a call without one gets an empty result, or a plain error text when it failed.
- ACP `messageId` boundaries produce separate AI SDK text/reasoning blocks. Missing IDs continue the current block; a newly identified message separates preceding untagged text. Text is preserved verbatim, and generated block IDs avoid collisions across tools and text/reasoning transitions.
- For the `codex` agent, text without a `messageId` is held until the turn goes on or ends. When the turn fails with it, it is only reported as the error: codex-acp sends a failure as message text and as the error. An error that only says "Internal error" takes the held text as its message.
- A `tool_call_update` that arrives after its call finished is ignored instead of opening the call again. Claude Code sends one from its PostToolUse hook, without a title or status.
