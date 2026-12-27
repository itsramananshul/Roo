/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { createHash } from 'node:crypto'
import type { ToolSet } from 'ai'

/** What model providers accept. MCP itself also allows `files.read`. */
const MODEL_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/
const MAX_LENGTH = 64

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '')
  return cleaned || 'app'
}

/**
 * Gives each server's tools a unique name: a tool name offered by more than
 * one app, or taken by Roo, gets the app's name in front.
 */
export function resolveMcpToolNames(
  servers: ReadonlyArray<{ name: string; tools: ToolSet }>,
  reservedNames: Iterable<string> = [],
): {
  tools: ToolSet
  renamed: Array<{ server: string; from: string; to: string }>
} {
  const counts = new Map<string, number>()
  for (const { tools } of servers) {
    for (const name of Object.keys(tools)) {
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
  }
  const used = new Set(reservedNames)
  const tools: ToolSet = {}
  const renamed: Array<{ server: string; from: string; to: string }> = []
  for (const { name: server, tools: serverTools } of servers) {
    const prefix = safeSegment(server)
    for (const [name, tool] of Object.entries(serverTools)) {
      let finalName = name
      if ((counts.get(name) ?? 0) > 1 || used.has(name)) {
        const base = `${prefix}_${name}`
        finalName = base
        let suffix = 2
        while (used.has(finalName)) {
          finalName = `${base}_${suffix++}`
        }
      }
      used.add(finalName)
      tools[finalName] = tool
      if (finalName !== name)
        renamed.push({ server, from: name, to: finalName })
    }
  }
  return { tools, renamed }
}

/**
 * Renames the tools whose name a model provider would reject, together with
 * the whole request. A tool still calls its app by its real name. A new name
 * that is cut short, or that another tool has, ends in a hash of the real one,
 * so it is the same every time the chat is opened.
 */
export function withModelToolNames(
  tools: ToolSet,
  otherNames: Iterable<string>,
): ToolSet {
  const taken = new Set(otherNames)
  for (const name of Object.keys(tools)) {
    if (MODEL_TOOL_NAME.test(name)) taken.add(name)
  }
  const result: ToolSet = {}
  for (const [name, tool] of Object.entries(tools)) {
    let modelName = name
    if (!MODEL_TOOL_NAME.test(name)) {
      modelName = name.replace(/[^a-zA-Z0-9_-]/g, '_')
      if (!MODEL_TOOL_NAME.test(modelName) || taken.has(modelName)) {
        const hash = createHash('sha256').update(name).digest('hex').slice(0, 8)
        modelName = `${modelName.slice(0, MAX_LENGTH - 9)}_${hash}`
      }
      taken.add(modelName)
    }
    result[modelName] = tool
  }
  return result
}
