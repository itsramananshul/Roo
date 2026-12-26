/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

export type HostAcpAdapter = 'claude' | 'codex'

/**
 * The agent CLI an adapter drives, and how to hand it the user's own copy.
 * Each adapter ships a CLI of its own (an npm dependency); the user's install
 * is usually newer and knows models the shipped one rejects, so Roo passes it
 * whenever it is at least as new as the shipped one (see installed-cli.ts).
 */
export interface InstalledCliSpec {
  /** Executable name looked up on the login-shell PATH. */
  bin: string
  /** Adapter environment variable that names the CLI to run instead. */
  pathEnv: string
  /**
   * Oldest CLI the adapter supports: the version it ships. Older installs keep
   * the shipped CLI.
   */
  minVersion: string
  /**
   * Hand the adapter the target of a Windows npm `.cmd` shim rather than the
   * shim. The Claude Agent SDK spawns this path without a shell (a `.js` or
   * `.mjs` with its own runtime, anything else directly) and Node refuses to
   * spawn a `.cmd` that way, so the shim is resolved to the script or `.exe`
   * it wraps, or the adapter keeps its own CLI.
   */
  resolveWindowsShim?: boolean
}

interface HostAcpAdapterConfig {
  acpArgv: readonly string[]
  acpPackageSpec: string
  acpBin: string
  installedCli: InstalledCliSpec
}

/**
 * Runtime npm packages launched by both chat and provider discovery. Their
 * versions also key Bun's executable cache, so raise them when a release needs
 * newer agent support, and `minVersion` with them.
 *
 * - codex-acp 2.18.0 runs the Codex app server and ships `@openai/codex`
 *   ^0.180.0; `CODEX_PATH` selects another Codex binary. The version is exact:
 *   a range would also run later adapters, whose newer Codex would then lose to
 *   an older install that only passes `minVersion`.
 * - claude-agent-acp 0.115.1 ships Claude Code 2.1.337 (Claude Agent SDK
 *   0.3.337); `CLAUDE_CODE_EXECUTABLE` selects another Claude Code, which must
 *   be 2.1.328 or newer to take MCP servers and settings over stdin.
 *
 * Packaging warms these exact specs (launch.sh); change both together.
 */
export const HOST_ACP_ADAPTER_CONFIG = {
  claude: {
    acpArgv: ['npx', '-y', '@agentclientprotocol/claude-agent-acp@^0.115.1'],
    acpPackageSpec: '@agentclientprotocol/claude-agent-acp@^0.115.1',
    acpBin: 'claude-agent-acp',
    installedCli: {
      bin: 'claude',
      pathEnv: 'CLAUDE_CODE_EXECUTABLE',
      minVersion: '2.1.337',
      resolveWindowsShim: true,
    },
  },
  codex: {
    acpArgv: ['npx', '-y', '@agentclientprotocol/codex-acp@2.18.0'],
    acpPackageSpec: '@agentclientprotocol/codex-acp@2.18.0',
    acpBin: 'codex-acp',
    installedCli: {
      bin: 'codex',
      pathEnv: 'CODEX_PATH',
      minVersion: '0.180.0',
    },
  },
} as const satisfies Record<HostAcpAdapter, HostAcpAdapterConfig>

/** Full-access mode ids in preference order; Codex keeps the legacy Zed alias as fallback. */
export const DANGEROUS_ALLOW_MODE_CANDIDATES: Readonly<
  Record<HostAcpAdapter, readonly string[]>
> = {
  claude: ['bypassPermissions'],
  codex: ['agent-full-access', 'full-access'],
}

/**
 * The mode of each CLI in which it asks the user before it changes anything.
 * Neither is the CLI's own default: Claude Code may start in `auto` and Codex
 * in `agent`, where a model of theirs answers in the user's place.
 */
export const ASKING_MODES: Readonly<Record<HostAcpAdapter, string>> = {
  claude: 'default',
  codex: 'read-only',
}
