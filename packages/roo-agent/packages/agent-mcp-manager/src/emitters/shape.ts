/**
 * Data-driven entry builder. Given a McpServerSpec and the resolved
 * StdioShape / HttpShape for the target client + scope, produce the
 * concrete object we serialise into the client's config file.
 *
 * The format-specific emitters (json.ts, yaml.ts, toml.ts) all use
 * this. Emitters only know how to (de)serialise; every per-client
 * quirk (parent key, field renames, tag key/value, injects, command-
 * as-array, key transform) lives here.
 */

import type { ClientConfig, HttpShape, StdioShape } from '../_catalog/types'
import { InvalidServerSpecError } from '../errors'
import type { AgentScope, McpServerSpec } from '../types'

export interface ResolvedShapes {
  /** Name of the program, for messages. */
  program: string
  topLevelKey: string
  stdio: StdioShape
  http?: HttpShape
}

/**
 * Pick the pair of shapes that apply to this client + scope. Project
 * scope falls back to system scope when the client does not declare a
 * project-specific override.
 */
export function resolveShapes(
  client: ClientConfig,
  scope: AgentScope,
): ResolvedShapes {
  if (scope === 'project' && client.project) {
    return {
      program: client.displayName,
      topLevelKey: client.project.stdio.topLevelKey,
      stdio: client.project.stdio,
      http: client.project.http,
    }
  }
  return {
    program: client.displayName,
    topLevelKey: client.stdio.topLevelKey,
    stdio: client.stdio,
    http: client.http,
  }
}

/**
 * Transform the caller-supplied entry key (server name) per the shape's
 * keyTransform, if any. Currently the only supported transform is
 * `simpleName`, which lowercases the input and strips every non-letter
 * (matches Docker/Goose semantics: `MCP_DOCKER` becomes `mcpdocker`).
 */
export function transformKey(
  name: string,
  shape: StdioShape | undefined,
): string {
  if (shape?.keyTransform === 'simpleName') {
    return name.toLowerCase().replace(/[^a-z]/g, '')
  }
  return name
}

/**
 * Build the entry object for one server. The returned value goes
 * verbatim under `topLevelKey.<transformed name>` in the config file.
 */
export function buildEntryValue(
  spec: McpServerSpec,
  shapes: ResolvedShapes,
): Record<string, unknown> {
  if (spec.transport === 'stdio') {
    return buildStdioEntry(spec, shapes.stdio)
  }
  if (!shapes.http) {
    throw new InvalidServerSpecError(
      `client does not accept ${spec.transport} entries at this scope`,
    )
  }
  return buildHttpEntry(spec, shapes.http)
}

/**
 * What the entry becomes when the client already has one. Only the address
 * and the tag that goes with it are ours to change. Everything else in it was
 * added by the user or the client, such as Codex's permissions per tool.
 * `switchOn` is for when the user asks for it: an entry that is off goes on.
 */
export function updateEntryValue(
  current: unknown,
  spec: McpServerSpec,
  shapes: ResolvedShapes,
  switchOn = false,
): Record<string, unknown> {
  const whole = buildEntryValue(spec, shapes)
  if (typeof current !== 'object' || !current || Array.isArray(current)) {
    return whole
  }
  const { stdio, http } = shapes
  const address = buildEntryValue(spec, {
    ...shapes,
    stdio: { ...stdio, injects: undefined },
    http: http && { ...http, injects: undefined },
  })
  const kept: Record<string, unknown> = { ...current }
  if (switchOn && kept.enabled === false) kept.enabled = true
  if (switchOn && kept.disabled === true) kept.disabled = false
  delete kept[stdio.argsField ?? 'args']
  const [oldAddress, ...oldFields] =
    spec.transport === 'stdio'
      ? [http?.urlField ?? 'url', http?.headerField ?? 'headers', http?.tagKey]
      : [stdio.commandField ?? 'command', stdio.envField ?? 'env', stdio.tagKey]
  if (!(oldAddress in kept)) return { ...kept, ...address }
  // It was reached the other way before, so those fields go.
  delete kept[oldAddress]
  for (const field of oldFields) if (field) delete kept[field]
  return { ...whole, ...kept, ...address }
}

function buildStdioEntry(
  spec: Extract<McpServerSpec, { transport: 'stdio' }>,
  shape: StdioShape,
): Record<string, unknown> {
  const commandField = shape.commandField ?? 'command'
  const argsField = shape.argsField ?? 'args'
  const envField = shape.envField ?? 'env'

  const base: Record<string, unknown> = {}
  if (shape.commandAsArray) {
    const parts: string[] = [spec.command, ...(spec.args ?? [])]
    base[commandField] = parts
  } else {
    base[commandField] = spec.command
    if (spec.args && spec.args.length > 0) base[argsField] = spec.args
  }
  if (spec.env && Object.keys(spec.env).length > 0) {
    base[envField] = spec.env
  }
  return finaliseEntry(base, shape.injects, shape.tagKey, shape.tagValue)
}

function buildHttpEntry(
  spec: Extract<McpServerSpec, { transport: 'sse' | 'http' }>,
  shape: HttpShape,
): Record<string, unknown> {
  const urlField = shape.urlField ?? 'url'
  const headerField = shape.headerField ?? 'headers'

  const base: Record<string, unknown> = {}
  base[urlField] = spec.url
  if (spec.headers && Object.keys(spec.headers).length > 0) {
    base[headerField] = spec.headers
  }
  // Tag value resolution: `sseTagValue` overrides `tagValue` for sse
  // entries when set. Used by clients like Claude Code that write
  // `type: "http"` for http entries and `type: "sse"` for sse entries.
  // Clients that use the same tag value regardless (Cursor, VS Code,
  // Gemini, ...) keep `tagValue: 'http'` and omit `sseTagValue`.
  const tagValue =
    spec.transport === 'sse' && shape.sseTagValue !== undefined
      ? shape.sseTagValue
      : shape.tagValue
  return finaliseEntry(base, shape.injects, shape.tagKey, tagValue)
}

function finaliseEntry(
  base: Record<string, unknown>,
  injects: Record<string, unknown> | undefined,
  tagKey: 'type' | 'transport' | undefined,
  tagValue: string | undefined,
): Record<string, unknown> {
  const withInjects = injects ? { ...base, ...injects } : base
  if (tagKey && tagValue !== undefined) {
    return { ...withInjects, [tagKey]: tagValue }
  }
  return withInjects
}
