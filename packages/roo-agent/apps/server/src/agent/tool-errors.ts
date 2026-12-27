/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Marks failures thrown by a tool's execute, so the chat stream tells them
 * apart from a failure of the model request itself: the AI SDK passes both to
 * the same onError callback.
 */

import { InvalidToolInputError, type ToolSet } from 'ai'

const toolErrors = new WeakMap<object, string>()

/** Marks a failure thrown while running `toolName` and returns it unchanged. */
export function markToolError(error: unknown, toolName: string): unknown {
  if (error && typeof error === 'object') toolErrors.set(error, toolName)
  return error
}

/** Whether the error came from running a tool rather than from the model. */
export function isToolError(error: unknown): boolean {
  if (typeof error === 'string') return true
  if (error === null || typeof error !== 'object') return false
  return toolErrors.has(error) || InvalidToolInputError.isInstance(error)
}

/** The tool that failed, when it is known. */
export function toolNameOfError(error: unknown): string | undefined {
  return error !== null && typeof error === 'object'
    ? toolErrors.get(error)
    : undefined
}

/** The plain message a failed tool shows, never a chat error envelope. */
export function toolErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Wraps every tool's execute so its failures are marked as tool errors. */
export function markToolErrors(tools: ToolSet): ToolSet {
  const wrapped: ToolSet = {}
  for (const [name, tool] of Object.entries(tools)) {
    const execute = tool.execute
    wrapped[name] = execute
      ? ({
          ...tool,
          execute: async (...args: Parameters<typeof execute>) => {
            try {
              return await execute(...args)
            } catch (error) {
              throw markToolError(
                typeof error === 'object' && error !== null
                  ? error
                  : new Error(String(error)),
                name,
              )
            }
          },
        } as ToolSet[string])
      : tool
  }
  return wrapped
}
