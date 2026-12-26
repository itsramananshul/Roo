import {
  findNodeAtLocation,
  type ParseError,
  parse,
  parseTree,
  printParseErrorCode,
} from 'jsonc-parser'

import type { McpServerSpec } from '../types'
import { type ConfigDamage, damageAt } from './damage'
import { jsonText, type Mask } from './json-text'
import { editEntry, isRecord } from './keep'
import { type ResolvedShapes, transformKey } from './shape'

/**
 * JSON / JSONC config emitter. Only the text of the server's own entry
 * changes; everything around it stays as the user wrote it.
 */

/**
 * jsonc-parser repairs as it reads: it takes a file that was cut off for a
 * whole one, and an edit then lands in the middle of what is left.
 */
export function jsonDamage(raw: string, mask: Mask): ConfigDamage | null {
  // A byte order mark is fine; a space keeps every position the same.
  const text = mask(raw).replace(/^\uFEFF/, ' ')
  if (!text.trim()) return null
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  })
  const first = errors[0]
  if (first) return damageAt(raw, first.offset, damageKind(first, text))
  if (value === undefined) return null // Only comments.
  return isRecord(value) ? null : { line: 1, kind: 'it does not hold settings' }
}

function damageKind({ error, offset }: ParseError, text: string): string {
  if (printParseErrorCode(error) === 'UnexpectedEndOfString') {
    return 'a quote is not closed'
  }
  return text.slice(offset).trim()
    ? 'it is not valid JSON'
    : 'it ends too early'
}

export function jsonRead(
  raw: string,
  shapes: ResolvedShapes,
  mask: Mask,
): string[] {
  if (!raw.trim()) return []
  let parsed: unknown
  try {
    parsed = parse(mask(raw))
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
  mask: Mask,
  switchOn?: boolean,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, spec, jsonText(mask), switchOn)
}

export function jsonRemove(
  raw: string,
  name: string,
  shapes: ResolvedShapes,
  mask: Mask,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, undefined, jsonText(mask))
}

/**
 * Why no server can be added although the file is fine: the block for them
 * is there but not an object, such as `"mcp": {file:./servers.json}`.
 */
export function jsonNoRoom(
  raw: string,
  shapes: ResolvedShapes,
  mask: Mask,
): ConfigDamage | null {
  const root = parseTree(mask(raw))
  const block = root && findNodeAtLocation(root, [shapes.topLevelKey])
  if (!block || block.type === 'object') return null
  return {
    ...damageAt(
      raw,
      block.offset,
      `does not list the servers under "${shapes.topLevelKey}" itself, so Roo can't add itself there`,
    ),
    unsupported: true,
  }
}
