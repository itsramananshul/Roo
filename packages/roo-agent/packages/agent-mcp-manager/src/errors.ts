import { dirname } from 'node:path'

import type { ConfigDamage } from './emitters/damage'
import type { AgentId, McpTransport } from './types'

export class McpManagerError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = 'McpManagerError'
    if (options?.cause !== undefined) {
      ;(this as { cause?: unknown }).cause = options.cause
    }
  }
}

export class AgentNotSupportedError extends McpManagerError {
  readonly agent: string
  constructor(agent: string) {
    super(`Agent not supported: ${agent}`)
    this.name = 'AgentNotSupportedError'
    this.agent = agent
  }
}

export class ServerNotFoundError extends McpManagerError {
  readonly serverName: string
  constructor(serverName: string) {
    super(`No server named "${serverName}" in the manifest`)
    this.name = 'ServerNotFoundError'
    this.serverName = serverName
  }
}

/**
 * Raised by `unlink()` when the on-disk entry under that key was not
 * written by this library (no manifest record). Callers can retry with
 * `force: true` (future) or run `rescan({ mode: 'merge' })` to adopt it.
 */
export class ForeignEntryError extends McpManagerError {
  readonly serverName: string
  readonly agent: AgentId
  readonly configPath: string
  constructor(serverName: string, agent: AgentId, configPath: string) {
    super(
      `Entry "${serverName}" in ${configPath} was not written by agent-mcp-manager for agent "${agent}". Refusing to remove.`,
    )
    this.name = 'ForeignEntryError'
    this.serverName = serverName
    this.agent = agent
    this.configPath = configPath
  }
}

export class InvalidServerSpecError extends McpManagerError {
  constructor(reason: string) {
    super(`Invalid MCP server spec: ${reason}`)
    this.name = 'InvalidServerSpecError'
  }
}

/**
 * Raised by `link()` when the requested transport is not one this agent's
 * config file actually accepts. The most common case is passing
 * `transport: 'http'` (or `'sse'`) for `claude-desktop`, whose parser
 * only validates stdio-shaped entries on disk; codex now accepts http
 * directly but still rejects sse. The `hint` field names the
 * `mcp-remote` wrapper pattern so callers can produce a stdio-shaped
 * spec the agent will accept.
 */
export class UnsupportedTransportError extends McpManagerError {
  readonly agent: AgentId
  readonly transport: McpTransport
  readonly details: { supported: ReadonlyArray<McpTransport>; hint: string }
  constructor(
    agent: AgentId,
    transport: McpTransport,
    details: { supported: ReadonlyArray<McpTransport>; hint: string },
  ) {
    super(
      `Agent "${agent}" does not support the "${transport}" transport ` +
        `(supported: ${details.supported.join(', ')}). ${details.hint}`,
    )
    this.name = 'UnsupportedTransportError'
    this.agent = agent
    this.transport = transport
    this.details = details
  }
}

export class UnresolvedConfigPathError extends McpManagerError {
  readonly agent: AgentId
  constructor(agent: AgentId, reason: string) {
    super(`Cannot resolve config path for agent "${agent}": ${reason}`)
    this.name = 'UnresolvedConfigPathError'
    this.agent = agent
  }
}

/**
 * Thrown by `link()` (and `planLink` at the pure layer) when the target
 * agent's config file location is not writable-safely: neither the file
 * nor its parent directory exists on disk. The agent has either not been
 * installed or has been installed but never launched, so the config
 * directory does not exist yet.
 *
 * Consumers precheck with `isInstalled({agents})` to avoid this error;
 * or catch it and surface the install prompt to the user.
 */
export class AgentNotInstalledError extends McpManagerError {
  readonly agent: AgentId
  readonly configPath: string
  readonly parentDir: string
  constructor(agent: AgentId, configPath: string, parentDir: string) {
    super(
      `Agent "${agent}" does not appear to be installed on this machine. ` +
        `The library needs "${configPath}" or its parent directory "${parentDir}" ` +
        `to exist before it can write an MCP entry. ` +
        `Install ${agent} and launch it at least once, or pass an explicit ` +
        `"configPath" to write to a custom location.`,
    )
    this.name = 'AgentNotInstalledError'
    this.agent = agent
    this.configPath = configPath
    this.parentDir = parentDir
  }
}

/**
 * Raised when an agent's config file cannot be changed because the file, or
 * the folder its symlink leads to, is read-only (Nix home-manager, a managed
 * dotfiles folder). Nothing was written and the symlink is untouched.
 */
export class ConfigNotWritableError extends McpManagerError {
  readonly configPath: string
  constructor(
    configPath: string,
    { target, isLink, isFolder }: ReadOnlyPlace,
    options: { cause: unknown },
  ) {
    const file = isLink ? `it is a link to ${target}, which` : 'the file'
    const folder = isLink
      ? `it is a link to ${target}, and the folder that file is in`
      : `its folder ${dirname(target)}`
    super(
      `Could not change ${configPath}: ${isFolder ? folder : file} is read-only. ${allowChanges(isFolder ? 'folder' : 'file')}${isLink ? MANAGED : ''}`,
      options,
    )
    this.name = 'ConfigNotWritableError'
    this.configPath = configPath
  }
}

/** A link often means that another tool puts the file there. */
const MANAGED = ' If another program manages that file, make the change there.'

export interface ReadOnlyPlace {
  /** Where the config file really is. */
  target: string
  /** Whether the config file itself is a link, not just a folder above it. */
  isLink: boolean
  /** Whether the folder is what is read-only, not the file. */
  isFolder: boolean
}

export function allowChanges(
  what: 'file' | 'folder',
  platform: NodeJS.Platform = process.platform,
): string {
  const where =
    platform === 'darwin'
      ? ' (in Finder: Get Info)'
      : platform === 'win32'
        ? ' (right-click it, choose Properties, clear "Read-only")'
        : ''
  return `Allow changes to this ${what}${where}, then try again.`
}

/**
 * Raised when an agent's config file, or a folder above it, is a link to
 * something missing, such as a drive that is not connected. Nothing was
 * written, and Roo's record of the connection stays, so that it can be taken
 * out once the drive is back or the dead link is deleted.
 */
export class BrokenConfigLinkError extends McpManagerError {
  readonly configPath: string
  constructor(configPath: string, link: string, target: string) {
    super(
      `Could not change ${configPath}: ${link === configPath ? 'it' : link} is a link to ${target}, which is missing. If that is on a drive that is not connected, connect it and try again. If it is gone for good, delete the link first. Nothing was changed.`,
    )
    this.name = 'BrokenConfigLinkError'
    this.configPath = configPath
  }
}

/**
 * Raised when an agent's config file cannot be read completely (cut off, a
 * typo). Editing it could lose what is left, so nothing was written.
 *
 * Never put the parser's own message in here or in `cause`: it quotes the
 * lines around the damage, and those can hold keys.
 */
export class ConfigDamagedError extends McpManagerError {
  readonly configPath: string
  readonly line: number
  constructor(configPath: string, { line, kind }: ConfigDamage) {
    super(
      `${configPath} is damaged at line ${line}: ${kind}. Nothing was changed. Repair the file, then try again.`,
    )
    this.name = 'ConfigDamagedError'
    this.configPath = configPath
    this.line = line
  }
}

/**
 * Raised when an agent's config file is valid but written in a way Roo cannot
 * edit. There is nothing to repair; nothing was written.
 */
export class ConfigNotReadableError extends McpManagerError {
  readonly configPath: string
  readonly line: number
  constructor(configPath: string, { line, kind }: ConfigDamage) {
    super(
      `Roo can't change ${configPath}: line ${line} ${kind}. Nothing was changed.`,
    )
    this.name = 'ConfigNotReadableError'
    this.configPath = configPath
    this.line = line
  }
}

/**
 * Raised when an agent's config file is not UTF-8. Read as if it were, the
 * user's own entries have lost letters, so nothing was written.
 */
export class ConfigNotUtf8Error extends McpManagerError {
  readonly configPath: string
  constructor(configPath: string) {
    super(
      `${configPath} is not UTF-8 text, so it was not changed. Save it as UTF-8 and try again.`,
    )
    this.name = 'ConfigNotUtf8Error'
    this.configPath = configPath
  }
}
