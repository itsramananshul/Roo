import type { ClientConfig } from '../_catalog/types'
import type { AgentScope, McpServerSpec } from '../types'
import type { ConfigDamage } from './damage'
import { jsonAdd, jsonDamage, jsonNoRoom, jsonRead, jsonRemove } from './json'
import { maskPlaceholders, noMask } from './json-text'
import { resolveShapes } from './shape'
import { tomlAdd, tomlDamage, tomlRead, tomlRemove } from './toml'
import { yamlAdd, yamlDamage, yamlRead, yamlRemove } from './yaml'

export interface EmitterIO {
  /** Null when the whole file can be read. Ask before any other call. */
  damage(raw: string): ConfigDamage | null
  /** Why nothing can be added to a file that can be read; null when it can. */
  noRoom?(raw: string): ConfigDamage | null
  read(raw: string): string[]
  /** `switchOn` also turns on an entry that is there but switched off. */
  add(
    raw: string,
    name: string,
    spec: McpServerSpec,
    switchOn?: boolean,
  ): string
  remove(raw: string, name: string): string
}

/**
 * Pick the read/add/remove trio for the given client and scope. The
 * format (json / jsonc / yaml / toml) selects the serialiser; the
 * per-client stdio + http shapes drive every field-name / injection /
 * tag decision. The returned functions close over the resolved shapes,
 * so callers only pass raw file contents, name, and spec.
 */
export function getEmitter(
  client: ClientConfig,
  scope: AgentScope = 'system',
): EmitterIO {
  const shapes = resolveShapes(client, scope)
  if (client.format === 'yaml') {
    return {
      damage: yamlDamage,
      read: (raw) => yamlRead(raw, shapes),
      add: (raw, name, spec, switchOn) =>
        yamlAdd(raw, name, spec, shapes, switchOn),
      remove: (raw, name) => yamlRemove(raw, name, shapes),
    }
  }
  if (client.format === 'toml') {
    return {
      damage: tomlDamage,
      read: (raw) => tomlRead(raw, shapes),
      add: (raw, name, spec, switchOn) =>
        tomlAdd(raw, name, spec, shapes, switchOn),
      remove: (raw, name) => tomlRemove(raw, name, shapes),
    }
  }
  // json and jsonc share the same emitter (jsonc-parser handles both).
  const mask = client.placeholders ? maskPlaceholders : noMask
  return {
    damage: (raw) => jsonDamage(raw, mask),
    noRoom: (raw) => jsonNoRoom(raw, shapes, mask),
    read: (raw) => jsonRead(raw, shapes, mask),
    add: (raw, name, spec, switchOn) =>
      jsonAdd(raw, name, spec, shapes, mask, switchOn),
    remove: (raw, name) => jsonRemove(raw, name, shapes, mask),
  }
}
