import { parse } from 'jsonc-parser'

import type { McpServerSpec } from '../types'
import { jsonText } from './json-text'
import { editEntry } from './keep'
import { buildEntryValue, type ResolvedShapes, transformKey } from './shape'

/**
 * JSON / JSONC config emitter. Only the text of the server's own entry
 * changes; everything around it stays as the user wrote it.
 */

export function jsonRead(raw: string, shapes: ResolvedShapes): string[] {
  if (!raw.trim()) return []
  let parsed: unknown
  try {
    parsed = parse(raw)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const container = (parsed as Record<string, unknown>)[shapes.topLevelKey]
  if (!container || typeof container !== 'object') return []
  return Object.keys(container as Record<string, unknown>)
}

export function jsonAdd(
  raw: string,
  name: string,
  spec: McpServerSpec,
  shapes: ResolvedShapes,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, buildEntryValue(spec, shapes), jsonText)
}

export function jsonRemove(
  raw: string,
  name: string,
  shapes: ResolvedShapes,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, undefined, jsonText)
}
