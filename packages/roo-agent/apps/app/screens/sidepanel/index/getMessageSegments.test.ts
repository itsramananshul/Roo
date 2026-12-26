import { describe, expect, test } from 'bun:test'
import type { UIMessage } from 'ai'
import { getMessageSegments } from './getMessageSegments'
import { describeTool, workingHost } from './tool-labels'

describe('getMessageSegments', () => {
  test('keeps provider-executed tool parts regardless of call id prefix', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolCallId: 'acpx-call-1',
          toolName: 'browser_navigate',
          state: 'output-available',
          input: { url: 'https://example.com' },
          output: { title: 'Example' },
        },
      ],
    } as unknown as UIMessage

    expect(getMessageSegments(message, true, false)).toEqual([
      {
        type: 'tool-batch',
        key: 'message-1-tools-acpx-call-1',
        tools: [
          {
            state: 'output-available',
            toolCallId: 'acpx-call-1',
            toolName: 'browser_navigate',
            input: { url: 'https://example.com' },
            output: { title: 'Example' },
            approval: undefined,
          },
        ],
      },
    ])
  })

  test("shows an agent's Roo calls like Roo's own", () => {
    const url = 'https://www.shop.example/cart'
    const message = {
      id: 'message-1',
      role: 'assistant',
      parts: [
        { url },
        { server: 'roo', tool: 'navigate', arguments: { url } },
      ].map((input, index) => ({
        type: 'dynamic-tool',
        toolCallId: `call-${index}`,
        toolName: 'roo: navigate',
        state: 'output-available',
        input,
        output: 'ok',
      })),
    } as unknown as UIMessage

    const [batch] = getMessageSegments(message, true, false)
    if (batch?.type !== 'tool-batch') throw new Error('expected a tool batch')
    expect(
      batch.tools.map(({ toolName, input }) => describeTool(toolName, input)),
    ).toEqual([
      { icon: 'open', verb: 'Opened', detail: 'shop.example' },
      { icon: 'open', verb: 'Opened', detail: 'shop.example' },
    ])
    expect(workingHost(batch.tools)).toBe('shop.example')
  })

  test('shows a message of an older version, without parts, as empty', () => {
    const message = { id: 'old', role: 'assistant' } as unknown as UIMessage
    expect(getMessageSegments(message, true, false)).toEqual([])
  })
})
