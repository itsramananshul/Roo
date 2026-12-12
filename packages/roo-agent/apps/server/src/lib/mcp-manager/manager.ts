/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Singleton accessor for the `@roo/agent-mcp-manager` bound API.
 * The workspaceDir is pinned to `<getDataDir()>/mcp-manager` so
 * the manifest of which agents Roo has installed itself into
 * lives next to the rest of the Roo state and travels with the
 * install.
 *
 * Since 0.0.4 the library exposes a functional surface. `bind()`
 * pre-fills the workspaceDir on every verb so call sites stay
 * `mgr.link({...})`, `mgr.list()`, etc. Scope defaults to 'system'
 * on each verb; per-call `scope` overrides are still available via
 * the input object.
 */

import { join } from 'node:path'
import { type BoundApi, bind } from '@roo/agent-mcp-manager'
import { getDataDir } from '../data-dir'

/**
 * Server-name Roo registers itself under for agents that speak MCP over
 * HTTP natively (Claude Code, Codex, Cursor, OpenCode, Antigravity, VS Code,
 * Zed). Stdio-only agents, when supported, get a separate entry under
 * `ROO_MCP_STDIO_SERVER_NAME` below.
 */
export const ROO_MCP_SERVER_NAME = 'roo'

/**
 * Server-name Roo registers itself under for stdio-only agents. The spec
 * wraps `npx mcp-remote <url>` so a stdio client can speak to Roo's HTTP MCP
 * endpoint. Kept as a separate manifest entry from the HTTP one so each
 * carries its own spec and can be reconciled independently. Every surfaced
 * agent currently supports HTTP, so this entry only exists to sweep legacy
 * stdio links left by earlier installs.
 */
export const ROO_MCP_STDIO_SERVER_NAME = 'roo-stdio'

/**
 * The names installs used before the rename. Agent configs on disk still carry
 * them, so they stay managed: listed as linked, repaired on boot, and swept
 * when an agent is re-linked under the current name or unlinked.
 */
export const LEGACY_MCP_SERVER_NAME = 'browseros'
export const LEGACY_MCP_STDIO_SERVER_NAME = 'browseros-stdio'

/** Every server-name Roo owns in agent configs, current names first. */
export const MANAGED_MCP_SERVER_NAMES: readonly string[] = [
  ROO_MCP_SERVER_NAME,
  ROO_MCP_STDIO_SERVER_NAME,
  LEGACY_MCP_SERVER_NAME,
  LEGACY_MCP_STDIO_SERVER_NAME,
]

/** True for the stdio entries, current or legacy. */
export function isStdioServerName(serverName: string): boolean {
  return (
    serverName === ROO_MCP_STDIO_SERVER_NAME ||
    serverName === LEGACY_MCP_STDIO_SERVER_NAME
  )
}

let cached: BoundApi | null = null

/**
 * The manifest is one JSON file that every `link`/`unlink`/`disconnect`
 * reads, changes and writes back. Two of those running at once (an install
 * racing the boot self-heal) each write their own copy and one link record is
 * lost. Every manifest-changing operation runs through this queue, one at a
 * time. Not re-entrant: a locked operation must not call another.
 */
let manifestQueue: Promise<unknown> = Promise.resolve()

export function withManifestLock<T>(task: () => Promise<T>): Promise<T> {
  const run = manifestQueue.then(task)
  manifestQueue = run.catch(() => undefined)
  return run
}

export function getMcpManagerWorkspaceDir(): string {
  return join(getDataDir(), 'mcp-manager')
}

/** Singleton accessor, lazily constructs on first call. */
export function getMcpManager(): BoundApi {
  if (!cached) cached = bind(getMcpManagerWorkspaceDir())
  return cached
}

/** Reset the cached instance. Tests only. */
export function resetMcpManagerForTesting(): void {
  cached = null
}

/** Test seam: inject a stub manager so unit tests can avoid touching disk. */
export function setMcpManagerForTesting(stub: BoundApi): void {
  cached = stub
}
