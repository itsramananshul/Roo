/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { isToolUIPart, type UIMessage } from 'ai'
import { partsOf } from './message-validation'

type Part = UIMessage['parts'][number]

/** Names no current tool, so no tool tries to read the old step as its own. */
const EARLIER_COMPUTER_TOOL = 'earlier_computer_step'
const SCREENSHOT_LEFT_OUT =
  'The screenshot from this step is no longer available. Take a new one to see the page.'
const PICTURE_LEFT_OUT = 'A picture from this step is no longer available.'

/**
 * Whether the model rejects a prompt with a tool call id that has characters
 * other than letters, digits, `_` and `-`, such as `functions.read:7`.
 */
export function needsPlainToolCallIds(
  provider: string,
  model: string,
): boolean {
  return (
    provider === LLM_PROVIDERS.ANTHROPIC ||
    provider === LLM_PROVIDERS.BEDROCK ||
    /claude/i.test(model)
  )
}

/**
 * Rewrites, for the model prompt only, replies the current model connection
 * did not write itself: from before a model or key change, or from a saved
 * chat, which does not say which account wrote it.
 *
 * Provider metadata goes: it names items stored in the other account, and the
 * provider rejects the whole prompt when it cannot find one. So does the
 * screenshot of a provider's own `computer` tool: any other tool would send it
 * as hundreds of thousands of characters of text. So do the pictures of an
 * outside agent's tools, which are not in `toolNames`. A step of Roo's generic
 * `computer` tool stays unless the current model has its provider's own
 * (`nativeComputer`), which rejects input in another shape. Tool call ids stay
 * unless the current model needs plain ones (see needsPlainToolCallIds).
 */
export function plainEarlierReplies(
  messages: UIMessage[],
  options: {
    isOwnReply: (message: UIMessage) => boolean
    nativeComputer: boolean
    plainToolCallIds: boolean
    toolNames: ReadonlySet<string>
  },
): UIMessage[] {
  const usedIds = new Set<string>()
  return messages.map((message) => {
    if (message.role !== 'assistant' || options.isOwnReply(message)) {
      return message
    }
    return {
      ...message,
      parts: partsOf(message).map((part) => {
        const plain = withoutProviderMetadata(part)
        if (options.plainToolCallIds && isToolUIPart(plain)) {
          plain.toolCallId = plainToolCallId(plain.toolCallId, usedIds)
        }
        const isNativeStep = part.type === 'tool-computer'
        const isGenericStep =
          part.type === 'dynamic-tool' && part.toolName === 'computer'
        if (isNativeStep || (isGenericStep && options.nativeComputer)) {
          return plainComputerStep(plain)
        }
        return part.type === 'dynamic-tool' &&
          !options.toolNames.has(part.toolName)
          ? withoutPictures(plain)
          : plain
      }),
    }
  })
}

function withoutProviderMetadata(part: Part): Part {
  const {
    providerMetadata: _text,
    callProviderMetadata: _call,
    resultProviderMetadata: _result,
    ...rest
  } = part as Part & Record<string, unknown>
  return rest as Part
}

function plainToolCallId(id: string, usedIds: Set<string>): string {
  const base = id.replace(/[^a-zA-Z0-9_-]/g, '_')
  let plain = base
  for (let n = 2; usedIds.has(plain); n++) plain = `${base}_${n}`
  usedIds.add(plain)
  return plain
}

function plainComputerStep(part: Part): Part {
  const step = part as Part & Record<string, unknown>
  return {
    ...step,
    type: 'dynamic-tool',
    toolName: EARLIER_COMPUTER_TOOL,
    ...(step.state === 'output-available' && {
      output: [stepText(step.output), SCREENSHOT_LEFT_OUT]
        .filter(Boolean)
        .join('\n'),
    }),
  } as Part
}

function withoutPictures(part: Part): Part {
  const step = part as Part & Record<string, unknown>
  const { content } = (step.output ?? {}) as { content?: unknown }
  if (!Array.isArray(content)) return part
  return {
    ...step,
    output: {
      ...(step.output as object),
      content: content.map((item: { type?: unknown } | null) =>
        item?.type === 'image'
          ? { type: 'text', text: PICTURE_LEFT_OUT }
          : item,
      ),
    },
  } as Part
}

/** What the step said, from Claude's result shape or an MCP result. */
function stepText(output: unknown): string {
  const { text, content } = (output ?? {}) as {
    text?: unknown
    content?: unknown
  }
  if (typeof text === 'string') return text
  if (!Array.isArray(content)) return ''
  return content
    .map((item: { text?: unknown } | null) => item?.text)
    .filter((value) => typeof value === 'string')
    .join('\n')
}
