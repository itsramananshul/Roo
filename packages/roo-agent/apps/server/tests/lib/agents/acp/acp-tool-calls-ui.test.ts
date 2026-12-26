/**
 * ACP agents run their own tools. The provider reports each one as a
 * provider-executed tool call; the AI SDK must accept it as a dynamic tool
 * instead of flagging it as an unknown tool (a tool-input-error), which made
 * every step show as failed on the phone page before its real result came.
 */
import { describe, expect, it } from 'bun:test'
import { EventTranslator } from '@roo/acpx-ai-provider'
import { readUIMessageStream, streamText, type UIMessage } from 'ai'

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

  it('shows a step as running until its result arrives', async () => {
    const translator = new EventTranslator({ generateId: () => 'id' })
    const step = (fields: Record<string, unknown>) => ({
      type: 'tool_call',
      tag: 'tool_call_update',
      toolCallId: 'c4',
      title: 'Terminal',
      text: 'Terminal',
      ...fields,
    })
    const events = [
      step({ tag: 'tool_call', status: 'pending', rawInput: {} }),
      step({ rawInput: { command: 'sleep 9' } }),
      step({ rawInput: { command: 'sleep 9', timeout: 1 } }),
      step({ status: 'completed', rawOutput: 'done' }),
    ]
    const parts: unknown[] = [{ type: 'stream-start', warnings: [] }]
    for (const event of events)
      parts.push(...translator.translate(event as never))
    parts.push({
      type: 'finish',
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    })
    const result = streamText({
      model: v2ModelEmitting(parts) as never,
      prompt: 'go',
    })
    const seen: unknown[] = []
    for await (const message of readUIMessageStream({
      stream: result.toUIMessageStream(),
    })) {
      const steps = message.parts.filter((part) => part.type === 'dynamic-tool')
      expect(steps.length).toBeLessThanOrEqual(1)
      const step = steps[0]
      if (!step || step.state === 'input-streaming') continue
      const now = [step.state, step.input]
      if (JSON.stringify(seen.at(-1)) !== JSON.stringify(now)) seen.push(now)
    }
    expect(seen).toEqual([
      ['input-available', { command: 'sleep 9' }],
      ['input-available', { command: 'sleep 9', timeout: 1 }],
      ['output-available', { command: 'sleep 9', timeout: 1 }],
    ])
  })

  it('saves one finished step per agent tool call, as the real translator emits it', async () => {
    const translator = new EventTranslator({ generateId: () => 'id' })
    const events = [
      {
        type: 'tool_call',
        toolCallId: 'c3',
        title: 'bun test',
        status: 'pending',
        text: '',
      },
      {
        type: 'tool_call',
        toolCallId: 'c3',
        title: 'bun test',
        status: 'in_progress',
        text: '{"cmd":"bun test"}',
      },
      {
        type: 'tool_call',
        toolCallId: 'c3',
        title: 'bun test',
        status: 'completed',
        text: '{"cmd":"bun test"}',
      },
      { type: 'text_delta', text: 'done', stream: 'output' },
    ]
    const parts: unknown[] = [{ type: 'stream-start', warnings: [] }]
    for (const event of events)
      parts.push(...translator.translate(event as never))
    parts.push(...translator.flush())
    parts.push({
      type: 'finish',
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    })
    const result = streamText({
      model: v2ModelEmitting(parts) as never,
      prompt: 'go',
    })
    let last: UIMessage | undefined
    for await (const message of readUIMessageStream({
      stream: result.toUIMessageStream(),
    }))
      last = message
    const toolParts = (last?.parts ?? []).filter(
      (part) => part.type === 'dynamic-tool' || part.type.startsWith('tool-'),
    ) as Array<{ type: string; toolCallId: string; state: string }>
    // Before the fix the start was filed as a static `tool-bun test` part
    // and the call as a separate dynamic one, so history held two steps
    // per call and the unfinished one showed as interrupted.
    expect(
      toolParts.map((part) => [part.type, part.toolCallId, part.state]),
    ).toEqual([['dynamic-tool', 'c3', 'output-available']])
  })
})
