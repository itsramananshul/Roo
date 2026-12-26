import TOML from '@iarna/toml'

import type { McpServerSpec } from '../types'
import { editEntry, readSettings } from './keep'
import { buildEntryValue, type ResolvedShapes, transformKey } from './shape'
import { tomlText } from './toml-text'

/**
 * TOML config emitter. Codex is currently the only TOML consumer in
 * the catalog. Only the lines of the server's own entry change;
 * everything around them stays as the user wrote it.
 */

function parseDoc(raw: string): Record<string, unknown> {
  // Notepad and Windows PowerShell can save UTF-8 with a byte order mark.
  // Codex reads such a config.toml; @iarna/toml rejects the mark, so drop it.
  const text = raw.replace(/^\uFEFF/, '')
  if (!text.trim()) return {}
  return TOML.parse(text) as Record<string, unknown>
}

export function tomlRead(raw: string, shapes: ResolvedShapes): string[] {
  const doc = readSettings(shapes, raw, parseDoc)
  const table = doc[shapes.topLevelKey]
  if (!table || typeof table !== 'object') return []
  return Object.keys(table as Record<string, unknown>)
}

export function tomlAdd(
  raw: string,
  name: string,
  spec: McpServerSpec,
  shapes: ResolvedShapes,
): string {
  const key = transformKey(name, shapes.stdio)
  // Codex expects `http_headers` (not `headers`) for the header map on
  // http entries. `HttpShape.headerField` in the catalog handles that.
  return editEntry(raw, shapes, key, buildEntryValue(spec, shapes), tomlText)
}

export function tomlRemove(
  raw: string,
  name: string,
  shapes: ResolvedShapes,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, undefined, tomlText)
}
