import type { McpServerSpec } from '../types'
import type { ConfigDamage } from './damage'
import { editEntry, readSettings } from './keep'
import { type ResolvedShapes, transformKey } from './shape'
import { parseToml, tomlText } from './toml-text'

/**
 * TOML config emitter. Codex is currently the only TOML consumer in
 * the catalog. Only the lines of the server's own entry change;
 * everything around them stays as the user wrote it.
 */

export function tomlDamage(raw: string): ConfigDamage | null {
  try {
    parseToml(raw)
    return null
  } catch (err) {
    // `line` counts from 0. The message quotes the file, so it goes no further.
    const { message, line = 0 } = err as { message: string; line?: number }
    const kind = message.startsWith('Unterminated string')
      ? 'a quote is not closed'
      : message.startsWith("Can't redefine")
        ? 'a setting is there twice'
        : 'it is not valid TOML'
    return { line: line + 1, kind }
  }
}

export function tomlRead(raw: string, shapes: ResolvedShapes): string[] {
  const doc = readSettings(shapes, raw, parseToml)
  const table = doc[shapes.topLevelKey]
  if (!table || typeof table !== 'object') return []
  return Object.keys(table as Record<string, unknown>)
}

export function tomlAdd(
  raw: string,
  name: string,
  spec: McpServerSpec,
  shapes: ResolvedShapes,
  switchOn?: boolean,
): string {
  const key = transformKey(name, shapes.stdio)
  // Codex expects `http_headers` (not `headers`) for the header map on
  // http entries. `HttpShape.headerField` in the catalog handles that.
  return editEntry(raw, shapes, key, spec, tomlText, switchOn)
}

export function tomlRemove(
  raw: string,
  name: string,
  shapes: ResolvedShapes,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, undefined, tomlText)
}
