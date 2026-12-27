/**
 * @license
 * Copyright 2025 BrowserOS
 *
 * Message Validation — Test Suite
 *
 * Tests for sanitizeMessagesForToolset, which strips tool parts from
 * carried-over messages when a session is rebuilt with a different toolset
 * (e.g., workspace removed or MCP server disconnected mid-conversation).
 *
 * Without this sanitization, the AI SDK throws a validation error because
 * it finds tool parts in the message history that have no matching schema.
 */

import { describe, expect, it } from 'bun:test'
import { convertToModelMessages, type ModelMessage, type UIMessage } from 'ai'
import {
  closeUnfinishedToolParts,
  dropEmptyTextParts,
  filterValidMessages,
  hasMessageContent,
  INTERRUPTED_TOOL_ERROR_TEXT,
  isBlankReply,
  partsOf,
  STOPPED_TOOL_ERROR_TEXT,
  sanitizeMessagesForToolset,
  stripReasoningParts,
  withReadableParts,
} from '../../src/agent/message-validation'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeUserMessage(text: string, id?: string): UIMessage {
  return {
    id: id ?? crypto.randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text }],
  }
}

function makeAssistantMessage(
  parts: UIMessage['parts'],
  id?: string,
): UIMessage {
  return {
    id: id ?? crypto.randomUUID(),
    role: 'assistant',
    parts,
  }
}

// ---------------------------------------------------------------------------
// sanitizeMessagesForToolset
// ---------------------------------------------------------------------------

describe('sanitizeMessagesForToolset', () => {
  const allTools = new Set([
    'navigate_page',
    'click',
    'take_snapshot',
    'filesystem_read',
    'filesystem_write',
    'evaluate_script',
  ])

  const noFilesystemTools = new Set([
    'navigate_page',
    'click',
    'take_snapshot',
    'evaluate_script',
  ])

  it('preserves messages with no tool parts', () => {
    const messages: UIMessage[] = [
      makeUserMessage('Hello'),
      makeAssistantMessage([{ type: 'text', text: 'Hi there!' }]),
    ]

    const result = sanitizeMessagesForToolset(messages, noFilesystemTools)
    expect(result).toHaveLength(2)
    expect(result[0].parts).toHaveLength(1)
    expect(result[1].parts).toHaveLength(1)
  })

  it('preserves tool parts when tool is in the toolset', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        { type: 'text', text: 'Taking a snapshot...' },
        {
          type: 'tool-take_snapshot',
          toolCallId: 'call-1',
          toolName: 'take_snapshot',
          state: 'result',
          input: { page: 1 },
          output: { content: 'snapshot data' },
        } as unknown as UIMessage['parts'][number],
      ]),
    ]

    const result = sanitizeMessagesForToolset(messages, allTools)
    expect(result).toHaveLength(1)
    expect(result[0].parts).toHaveLength(2)
  })

  it('strips tool parts when tool is NOT in the toolset', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        { type: 'text', text: 'Reading file...' },
        {
          type: 'tool-filesystem_read',
          toolCallId: 'call-1',
          toolName: 'filesystem_read',
          state: 'result',
          input: { path: '/tmp/test.txt' },
          output: { content: 'file data' },
        } as unknown as UIMessage['parts'][number],
      ]),
    ]

    const result = sanitizeMessagesForToolset(messages, noFilesystemTools)
    expect(result).toHaveLength(1)
    // Only the text part should remain
    expect(result[0].parts).toHaveLength(1)
    expect(result[0].parts[0].type).toBe('text')
  })

  it('strips multiple removed tool parts from same message', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        { type: 'text', text: 'Working on files...' },
        {
          type: 'tool-filesystem_read',
          toolCallId: 'call-1',
          toolName: 'filesystem_read',
          state: 'result',
          input: { path: '/tmp/a.txt' },
          output: {},
        } as unknown as UIMessage['parts'][number],
        {
          type: 'tool-filesystem_write',
          toolCallId: 'call-2',
          toolName: 'filesystem_write',
          state: 'result',
          input: { path: '/tmp/b.txt', content: 'data' },
          output: {},
        } as unknown as UIMessage['parts'][number],
      ]),
    ]

    const result = sanitizeMessagesForToolset(messages, noFilesystemTools)
    expect(result).toHaveLength(1)
    expect(result[0].parts).toHaveLength(1)
    expect(result[0].parts[0].type).toBe('text')
  })

  it('keeps browser tool parts while removing filesystem tool parts', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        {
          type: 'tool-take_snapshot',
          toolCallId: 'call-1',
          toolName: 'take_snapshot',
          state: 'result',
          input: { page: 1 },
          output: {},
        } as unknown as UIMessage['parts'][number],
        {
          type: 'tool-filesystem_read',
          toolCallId: 'call-2',
          toolName: 'filesystem_read',
          state: 'result',
          input: { path: '/tmp/test.txt' },
          output: {},
        } as unknown as UIMessage['parts'][number],
      ]),
    ]

    const result = sanitizeMessagesForToolset(messages, noFilesystemTools)
    expect(result).toHaveLength(1)
    expect(result[0].parts).toHaveLength(1)
    expect((result[0].parts[0] as { type: string }).type).toBe(
      'tool-take_snapshot',
    )
  })

  it('removes messages that become empty after stripping', () => {
    const messages: UIMessage[] = [
      makeUserMessage('Read this file'),
      makeAssistantMessage([
        {
          type: 'tool-filesystem_read',
          toolCallId: 'call-1',
          toolName: 'filesystem_read',
          state: 'result',
          input: { path: '/tmp/test.txt' },
          output: {},
        } as unknown as UIMessage['parts'][number],
      ]),
    ]

    const result = sanitizeMessagesForToolset(messages, noFilesystemTools)
    // The assistant message had only a tool part — after stripping, it's empty
    // and should be filtered out by hasMessageContent
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe('user')
  })

  it('preserves non-tool part types (reasoning, step-start, file)', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        { type: 'text', text: 'Let me think...' },
        {
          type: 'reasoning',
          reasoning: 'Analyzing the request',
        } as unknown as UIMessage['parts'][number],
        {
          type: 'step-start',
        } as unknown as UIMessage['parts'][number],
      ]),
    ]

    const result = sanitizeMessagesForToolset(messages, noFilesystemTools)
    expect(result).toHaveLength(1)
    expect(result[0].parts).toHaveLength(3)
  })

  it('replaces a removed dynamic tool picture with a note', async () => {
    const base64 = 'A'.repeat(1000)
    const history: UIMessage[] = [
      makeUserMessage('take a screenshot'),
      makeAssistantMessage([
        { type: 'step-start' },
        {
          type: 'dynamic-tool',
          toolName: 'my_camera',
          toolCallId: 'call_camera',
          state: 'output-available',
          input: {},
          output: {
            content: [
              { type: 'text', text: 'Saved' },
              { type: 'image', data: base64, mimeType: 'image/png' },
            ],
          },
        },
      ] as UIMessage['parts']),
    ]

    const result = sanitizeMessagesForToolset(
      history,
      new Set(['navigate_page']),
    )
    expect(JSON.stringify(result)).not.toContain(base64)
    expect(JSON.stringify(result)).toContain('Saved')
    expect(JSON.stringify(result)).toContain('no longer available')

    const model = await convertToModelMessages(result)
    expect(JSON.stringify(model)).not.toContain(base64)
    expect(JSON.stringify(model)).toContain('no longer available')

    expect(
      JSON.stringify(
        sanitizeMessagesForToolset(history, new Set(['my_camera'])),
      ),
    ).toContain(base64)
  })

  it('returns same message references when no filtering needed', () => {
    const messages: UIMessage[] = [
      makeUserMessage('Hello'),
      makeAssistantMessage([{ type: 'text', text: 'Hi!' }]),
    ]

    const result = sanitizeMessagesForToolset(messages, noFilesystemTools)
    // Messages that don't need filtering should be the same reference
    expect(result[0]).toBe(messages[0])
    expect(result[1]).toBe(messages[1])
  })

  it('handles empty message array', () => {
    const result = sanitizeMessagesForToolset([], noFilesystemTools)
    expect(result).toHaveLength(0)
  })

  it('handles empty toolset (all tools removed)', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        { type: 'text', text: 'Working...' },
        {
          type: 'tool-navigate_page',
          toolCallId: 'call-1',
          toolName: 'navigate_page',
          state: 'result',
          input: {},
          output: {},
        } as unknown as UIMessage['parts'][number],
      ]),
    ]

    const result = sanitizeMessagesForToolset(messages, new Set())
    expect(result).toHaveLength(1)
    expect(result[0].parts).toHaveLength(1)
    expect(result[0].parts[0].type).toBe('text')
  })
})

// ---------------------------------------------------------------------------
// hasMessageContent (existing function, verify edge cases)
// ---------------------------------------------------------------------------

describe('hasMessageContent', () => {
  it('rejects messages with empty parts array', () => {
    const msg: UIMessage = {
      id: '1',
      role: 'assistant',
      parts: [],
    }
    expect(hasMessageContent(msg)).toBe(false)
  })

  it('rejects messages with only whitespace text', () => {
    const msg: UIMessage = {
      id: '1',
      role: 'assistant',
      parts: [{ type: 'text', text: '   \n  ' }],
    }
    expect(hasMessageContent(msg)).toBe(false)
  })

  it('rejects a reply that is only blank text after a step marker', () => {
    const msg: UIMessage = {
      id: '1',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        { type: 'text', text: '\n\n', state: 'streaming' },
      ],
    }
    expect(hasMessageContent(msg)).toBe(false)
  })

  it('accepts messages with non-text parts', () => {
    const msg: UIMessage = {
      id: '1',
      role: 'assistant',
      parts: [
        {
          type: 'tool-click',
          toolCallId: 'call-1',
          toolName: 'click',
          state: 'result',
          input: {},
          output: {},
        } as unknown as UIMessage['parts'][number],
      ],
    }
    expect(hasMessageContent(msg)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// stripReasoningParts
// ---------------------------------------------------------------------------

function reasoningPart(text: string): UIMessage['parts'][number] {
  return {
    type: 'reasoning',
    text,
    state: 'done',
  } as unknown as UIMessage['parts'][number]
}

function toolPart(name: string, callId: string): UIMessage['parts'][number] {
  return {
    type: `tool-${name}`,
    toolCallId: callId,
    state: 'output-available',
    input: {},
    output: { ok: true },
  } as unknown as UIMessage['parts'][number]
}

const stepStart = {
  type: 'step-start',
} as unknown as UIMessage['parts'][number]

// An assistant message with no text and no tool call is invalid on the
// OpenAI-compatible wire format (content: null, no tool_calls) and strict
// providers reject it with "The content field is a required field".
function invalidAssistantCount(model: ModelMessage[]): number {
  return model.filter((m) => {
    if (m.role !== 'assistant') return false
    const content = m.content
    if (typeof content === 'string') return content.trim().length === 0
    if (Array.isArray(content)) {
      const hasText = content.some(
        (p) => p.type === 'text' && p.text.trim().length > 0,
      )
      const hasToolCall = content.some((p) => p.type === 'tool-call')
      return !hasText && !hasToolCall
    }
    return true
  }).length
}

describe('stripReasoningParts', () => {
  it('removes reasoning parts while keeping text and tool parts', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        stepStart,
        reasoningPart('thinking'),
        toolPart('tabs', 'c1'),
        { type: 'text', text: 'done' },
      ]),
    ]

    const [result] = stripReasoningParts(messages)
    expect(result.parts.map((p) => p.type)).toEqual([
      'step-start',
      'tool-tabs',
      'text',
    ])
  })

  it('drops a message whose only content was reasoning', () => {
    const messages: UIMessage[] = [
      makeUserMessage('hi'),
      makeAssistantMessage([reasoningPart('private thought')]),
    ]

    const result = stripReasoningParts(messages)
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe('user')
  })

  it('returns the same reference when there is no reasoning to strip', () => {
    const messages: UIMessage[] = [
      makeUserMessage('hi'),
      makeAssistantMessage([{ type: 'text', text: 'hello' }]),
    ]

    const result = stripReasoningParts(messages)
    expect(result[0]).toBe(messages[0])
    expect(result[1]).toBe(messages[1])
  })

  it('handles an empty array', () => {
    expect(stripReasoningParts([])).toHaveLength(0)
  })

  // Regression guard for the real bug: a persisted assistant turn with
  // reasoning replayed to a strict provider produced a reasoning-only assistant
  // model message and a 400 "content field is required".
  it('makes replayed history convert to a valid provider request', async () => {
    const history: UIMessage[] = [
      makeUserMessage('weather in singapore'),
      makeAssistantMessage([
        stepStart,
        reasoningPart('look up the weather'),
        toolPart('tabs', 'c1'),
        { type: 'text', text: 'It is sunny in Singapore.' },
      ]),
      makeUserMessage('and in malaysia?'),
      // A reasoning-only step converts to an assistant model message with no
      // text and no tool call: the exact shape the provider rejects.
      makeAssistantMessage([reasoningPart('the user asked about malaysia')]),
    ]

    // Without the fix, the reasoning-only step yields an invalid assistant
    // message ("content field is required").
    expect(
      invalidAssistantCount(await convertToModelMessages(history)),
    ).toBeGreaterThan(0)

    // With the fix, nothing invalid reaches the provider...
    const fixed = await convertToModelMessages(stripReasoningParts(history))
    expect(invalidAssistantCount(fixed)).toBe(0)
    // ...and the prior tool call and text still survive (higher fidelity than
    // the cloud lane's text-only projection).
    expect(fixed.some((m) => m.role === 'tool')).toBe(true)
    expect(
      fixed.some(
        (m) =>
          m.role === 'assistant' &&
          Array.isArray(m.content) &&
          m.content.some((p) => p.type === 'text'),
      ),
    ).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// closeUnfinishedToolParts
// ---------------------------------------------------------------------------

describe('closeUnfinishedToolParts', () => {
  type AnyPart = Record<string, unknown>

  function partsOf(message: UIMessage | undefined): AnyPart[] {
    return (message?.parts ?? []) as unknown as AnyPart[]
  }

  it('closes a static tool part left running with an output-error result', () => {
    const history: UIMessage[] = [
      makeUserMessage('open it'),
      makeAssistantMessage([
        { type: 'step-start' },
        {
          type: 'tool-navigate_page',
          toolCallId: 'call_static',
          state: 'input-available',
          input: { url: 'https://example.com' },
        },
      ] as UIMessage['parts']),
    ]

    const repaired = closeUnfinishedToolParts(history, STOPPED_TOOL_ERROR_TEXT)

    const part = partsOf(repaired[1])[1]
    expect(part).toEqual({
      type: 'tool-navigate_page',
      toolCallId: 'call_static',
      state: 'output-error',
      input: { url: 'https://example.com' },
      errorText: STOPPED_TOOL_ERROR_TEXT,
    })
    // The input is never mutated in place.
    expect(partsOf(history[1])[1]?.state).toBe('input-available')
  })

  it('closes a dynamic tool part, keeping its tool name', () => {
    const history: UIMessage[] = [
      makeUserMessage('search'),
      makeAssistantMessage([
        {
          type: 'dynamic-tool',
          toolName: 'mcp_search',
          toolCallId: 'call_dynamic',
          state: 'input-available',
          input: { q: 'roo' },
        },
      ] as UIMessage['parts']),
    ]

    const part = partsOf(closeUnfinishedToolParts(history)[1])[0]

    expect(part?.type).toBe('dynamic-tool')
    expect(part?.toolName).toBe('mcp_search')
    expect(part?.state).toBe('output-error')
    expect(part?.errorText).toBe(INTERRUPTED_TOOL_ERROR_TEXT)
  })

  it('closes a part whose input was still streaming, with an object input', () => {
    const history: UIMessage[] = [
      makeAssistantMessage([
        {
          type: 'tool-click',
          toolCallId: 'call_streaming',
          state: 'input-streaming',
          input: undefined,
        },
        {
          type: 'dynamic-tool',
          toolName: 'mcp_fetch',
          toolCallId: 'call_streaming_dynamic',
          state: 'input-streaming',
          input: { url: 'https://exa' },
        },
      ] as UIMessage['parts']),
    ]

    const parts = partsOf(closeUnfinishedToolParts(history)[0])

    expect(parts[0]?.state).toBe('output-error')
    expect(parts[0]?.input).toEqual({})
    expect(parts[1]?.state).toBe('output-error')
    expect(parts[1]?.input).toEqual({ url: 'https://exa' })
  })

  it('leaves finished tool parts alone and returns the same array when nothing is open', () => {
    const history: UIMessage[] = [
      makeUserMessage('hi'),
      makeAssistantMessage([
        {
          type: 'tool-click',
          toolCallId: 'done',
          state: 'output-available',
          input: {},
          output: 'ok',
        },
        {
          type: 'dynamic-tool',
          toolName: 'mcp_fetch',
          toolCallId: 'failed',
          state: 'output-error',
          input: {},
          errorText: 'boom',
        },
        { type: 'text', text: 'done' },
      ] as UIMessage['parts']),
    ]

    expect(closeUnfinishedToolParts(history)).toBe(history)
    expect(closeUnfinishedToolParts([])).toEqual([])
  })

  it('only rewrites the messages that held an open call', () => {
    const untouched = makeUserMessage('first')
    const history: UIMessage[] = [
      untouched,
      makeAssistantMessage([
        {
          type: 'tool-click',
          toolCallId: 'open',
          state: 'input-available',
          input: {},
        },
      ] as UIMessage['parts']),
    ]

    const repaired = closeUnfinishedToolParts(history)

    expect(repaired).not.toBe(history)
    expect(repaired[0]).toBe(untouched)
  })

  it('replaces a non-object input of a finished error part so strict providers accept it', async () => {
    const history: UIMessage[] = [
      makeUserMessage('open it'),
      makeAssistantMessage([
        {
          type: 'tool-navigate_page',
          toolCallId: 'call_text',
          state: 'output-error',
          input: '{"url":"https://a.b/very/long',
          errorText: 'invalid tool call arguments',
        },
        {
          type: 'dynamic-tool',
          toolName: 'mcp_search',
          toolCallId: 'call_raw',
          state: 'output-error',
          rawInput: '{"q":"x',
          errorText: 'invalid tool call arguments',
        },
      ] as UIMessage['parts']),
      makeUserMessage('try again'),
    ]

    const repaired = closeUnfinishedToolParts(history)
    expect(repaired).not.toBe(history)
    const parts = partsOf(repaired[1])
    expect(parts[0]?.state).toBe('output-error')
    expect(parts[0]?.input).toEqual({})
    expect(parts[0]?.errorText).toBe('invalid tool call arguments')
    expect(parts[1]?.input).toEqual({})

    const model = await convertToModelMessages(repaired)
    const calls = model.flatMap((message) =>
      message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter((part) => part.type === 'tool-call')
        : [],
    )
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.type === 'tool-call' && typeof call.input).toBe('object')
    }
  })

  it('normalizes a non-object rawInput when closing an unfinished call', () => {
    const history: UIMessage[] = [
      makeAssistantMessage([
        {
          type: 'dynamic-tool',
          toolName: 'mcp_search',
          toolCallId: 'call_open',
          state: 'input-streaming',
          input: '{"q":',
          rawInput: '{"q":',
        },
        {
          type: 'tool-click',
          toolCallId: 'call_open_raw',
          state: 'input-available',
          input: { selector: 'a' },
          rawInput: '{"selector":',
        },
      ] as UIMessage['parts']),
    ]

    const repaired = closeUnfinishedToolParts(history)
    const parts = partsOf(repaired[0])
    expect(parts[0]?.state).toBe('output-error')
    expect(parts[0]?.input).toEqual({})
    expect(parts[0]?.rawInput).toEqual({})
    expect(parts[1]?.state).toBe('output-error')
    expect(parts[1]?.input).toEqual({ selector: 'a' })
    expect(parts[1]?.rawInput).toEqual({ selector: 'a' })
    expect(closeUnfinishedToolParts(repaired)).toBe(repaired)
  })

  it('turns a history the provider would reject into a valid prompt', async () => {
    const history: UIMessage[] = [
      makeUserMessage('open it'),
      makeAssistantMessage([
        {
          type: 'tool-navigate_page',
          toolCallId: 'call_a',
          state: 'input-available',
          input: { url: 'https://example.com' },
        },
        {
          type: 'dynamic-tool',
          toolName: 'mcp_search',
          toolCallId: 'call_b',
          state: 'input-available',
          input: { q: 'x' },
        },
      ] as UIMessage['parts']),
      makeUserMessage('what happened?'),
    ]

    const unanswered = (messages: ModelMessage[]) => {
      const calls = new Set<string>()
      for (const message of messages) {
        if (!Array.isArray(message.content)) continue
        for (const part of message.content) {
          if (part.type === 'tool-call') calls.add(part.toolCallId)
          if (part.type === 'tool-result') calls.delete(part.toolCallId)
        }
      }
      return [...calls]
    }

    // The bug: both calls reach the provider without a result.
    expect(unanswered(await convertToModelMessages(history))).toEqual([
      'call_a',
      'call_b',
    ])

    const fixed = await convertToModelMessages(
      closeUnfinishedToolParts(history, STOPPED_TOOL_ERROR_TEXT),
    )
    expect(unanswered(fixed)).toEqual([])
    const results = fixed.flatMap((message) =>
      message.role === 'tool' ? message.content : [],
    )
    expect(results).toHaveLength(2)
    for (const result of results) {
      expect(JSON.stringify(result)).toContain(STOPPED_TOOL_ERROR_TEXT)
    }
  })
})

describe('dropEmptyTextParts', () => {
  it('drops a cut-off empty assistant text so no empty block is replayed', async () => {
    const messages: UIMessage[] = [
      makeUserMessage('compare prices'),
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          { type: 'text', text: 'partial', state: 'streaming' },
          { type: 'text', text: '', state: 'streaming' },
        ],
      },
      makeUserMessage('use the cheaper one'),
    ]
    const cleaned = dropEmptyTextParts(messages)
    expect(cleaned[1]?.parts).toEqual([
      { type: 'step-start' },
      { type: 'text', text: 'partial', state: 'streaming' },
    ])
    const model = await convertToModelMessages(cleaned)
    for (const message of model) {
      if (typeof message.content === 'string') continue
      for (const part of message.content) {
        if (part.type === 'text') expect(part.text).not.toBe('')
      }
    }
  })

  it('drops blank text beside what the reply said', () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        stepStart,
        { type: 'text', text: 'partial' },
        { type: 'text', text: '\n\n', state: 'streaming' },
      ]),
    ]
    expect(dropEmptyTextParts(messages)[0]?.parts).toEqual([
      stepStart,
      { type: 'text', text: 'partial' },
    ])
  })

  it('leaves no whitespace-only assistant text in the prompt', async () => {
    const messages: UIMessage[] = [
      makeUserMessage('hello'),
      makeAssistantMessage([
        stepStart,
        { type: 'text', text: '\n\n', state: 'streaming' },
      ]),
      makeAssistantMessage([
        stepStart,
        { type: 'text', text: 'answer' },
        { type: 'text', text: ' ' },
      ]),
      makeUserMessage('again'),
    ]
    const prompt = await convertToModelMessages(
      dropEmptyTextParts(
        sanitizeMessagesForToolset(filterValidMessages(messages), new Set()),
      ),
    )
    const texts = prompt.flatMap((message) =>
      message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.flatMap((part) =>
            part.type === 'text' ? [part.text] : [],
          )
        : [],
    )
    expect(texts).toEqual(['answer'])
  })

  it('returns the same array when nothing is empty', () => {
    const messages = [makeUserMessage('hi')]
    expect(dropEmptyTextParts(messages)).toBe(messages)
  })
})

describe('messages of an older version', () => {
  const said = { type: 'text', text: 'hello' }
  const old = (parts?: unknown): UIMessage =>
    ({ id: 'old', role: 'assistant', content: 'old words', parts }) as never
  const UNREADABLE = [
    undefined,
    null,
    'old words',
    { 0: said },
    [null],
    [{ text: 'old words' }],
    [{ type: 'text' }],
    [{ type: 'reasoning' }],
    [{ type: 'file', mimeType: 'image/png' }],
    [{ type: 'tool-invocation', toolInvocation: {} }],
  ]

  it('stay as they are where the chat is kept', () => {
    for (const parts of UNREADABLE) {
      const messages = [old(parts), makeUserMessage('hi')]
      expect(closeUnfinishedToolParts(messages)).toBe(messages)
      expect(dropEmptyTextParts(messages)).toBe(messages)
    }
  })

  it('are left out of what the model gets', () => {
    for (const parts of UNREADABLE) {
      const messages = [old(parts), makeUserMessage('hi')]
      expect(sanitizeMessagesForToolset(messages, new Set())).toEqual([
        messages[1] as UIMessage,
      ])
      expect(stripReasoningParts(messages)).toEqual([messages[1] as UIMessage])
      expect(withReadableParts(messages)[0]?.parts).toEqual([])
      expect(withReadableParts(messages)[1]).toBe(messages[1] as UIMessage)
    }
  })

  it('count as a reply, so that nothing is done twice', () => {
    for (const parts of UNREADABLE) expect(isBlankReply(old(parts))).toBe(false)
    expect(isBlankReply(old([]))).toBe(true)
    expect(isBlankReply(old([{ type: 'step-start' }]))).toBe(true)
  })

  it('keep what can be read, and entries that cannot, beside a repair', () => {
    const running = {
      type: 'tool-act',
      toolCallId: 'c1',
      state: 'input-available',
      input: {},
    }
    const message = old([null, said, running])
    expect(partsOf(message)).toEqual([said, running] as never)
    const [closed] = closeUnfinishedToolParts([message])
    expect(closed?.parts).toEqual([
      null,
      said,
      {
        ...running,
        state: 'output-error',
        errorText: INTERRUPTED_TOOL_ERROR_TEXT,
      },
    ] as never)
  })
})
