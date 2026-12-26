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
