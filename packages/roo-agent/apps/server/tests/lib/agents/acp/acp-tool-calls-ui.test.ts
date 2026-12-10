/**
 * ACP agents run their own tools. The provider reports each one as a
 * provider-executed tool call; the AI SDK must accept it as a dynamic tool
 * instead of flagging it as an unknown tool (a tool-input-error), which made
 * every step show as failed on the phone page before its real result came.
 */
import { describe, expect, it } from 'bun:test'
import { streamText } from 'ai'

function v2ModelEmitting(parts: unknown[]) {
  return {
    specificationVersion: 'v2' as const,
    provider: 'acpx',
    modelId: 'fake',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('not used')
    },
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part)
          controller.close()
        },
      }),
    }),
  }
}

describe('ACP tool calls in the UI stream', () => {
  it('stream a provider-executed call without a tool-input-error', async () => {
    const toolCall = {
      type: 'tool-call',
      toolCallId: 'c1',
      toolName: 'roo_navigate',
      input: '{"url":"https://mail.example"}',
      providerExecuted: true,
      dynamic: true,
    }
    const model = v2ModelEmitting([
      { type: 'stream-start', warnings: [] },
      toolCall,
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'roo_navigate',
        result: 'ok',
      },
      {
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ])
    const result = streamText({ model: model as never, prompt: 'go' })
    const types: string[] = []
    for await (const chunk of result.toUIMessageStream()) types.push(chunk.type)
    expect(types).not.toContain('tool-input-error')
    expect(types).toContain('tool-output-available')
  })

  it('without dynamic the SDK reports the call as a failed unknown tool', async () => {
    const model = v2ModelEmitting([
      { type: 'stream-start', warnings: [] },
      {
        type: 'tool-call',
        toolCallId: 'c2',
        toolName: 'roo_navigate',
        input: '{}',
        providerExecuted: true,
      },
      {
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ])
    const result = streamText({ model: model as never, prompt: 'go' })
    const types: string[] = []
    for await (const chunk of result.toUIMessageStream()) types.push(chunk.type)
    // The shape the provider used to send: this is the bug being guarded.
    expect(types).toContain('tool-input-error')
  })
})
