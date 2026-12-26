import YAML from 'yaml'

import type { McpServerSpec } from '../types'
import { type ConfigDamage, damageAt } from './damage'
import { editEntry } from './keep'
import { type ResolvedShapes, transformKey } from './shape'
import { yamlText } from './yaml-text'

/**
 * YAML config emitter. Only the lines of the server's own entry change;
 * everything around them stays as the user wrote it.
 */

function parseDoc(raw: string): YAML.Document {
  if (!raw.trim()) return new YAML.Document({}, { keepSourceTokens: true })
  return YAML.parseDocument(raw, { keepSourceTokens: true })
}

export function yamlDamage(raw: string): ConfigDamage | null {
  const doc = parseDoc(raw)
  const error = doc.errors[0]
  if (error) return damageAt(raw, error.pos[0], 'it is not valid YAML')
  // Not in `errors`: the package throws only on writing, and quotes the name.
  let unknown: YAML.Alias | undefined
  YAML.visit(doc, {
    Alias(_, alias) {
      if (alias.resolve(doc)) return
      unknown = alias
      return YAML.visit.BREAK
    },
  })
  return unknown
    ? damageAt(raw, unknown.range?.[0] ?? 0, 'a "*" name is not set before it')
    : null
}

export function yamlRead(raw: string, shapes: ResolvedShapes): string[] {
  if (!raw.trim()) return []
  const doc = parseDoc(raw)
  const container = doc.get(shapes.topLevelKey)
  if (!YAML.isMap(container)) return []
  return container.items
    .map((item) =>
      YAML.isScalar(item.key) ? String(item.key.value) : String(item.key),
    )
    .filter((k) => k.length > 0)
}

export function yamlAdd(
  raw: string,
  name: string,
  spec: McpServerSpec,
  shapes: ResolvedShapes,
  switchOn?: boolean,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, spec, yamlText, switchOn)
}

export function yamlRemove(
  raw: string,
  name: string,
  shapes: ResolvedShapes,
): string {
  const key = transformKey(name, shapes.stdio)
  return editEntry(raw, shapes, key, undefined, yamlText)
}
