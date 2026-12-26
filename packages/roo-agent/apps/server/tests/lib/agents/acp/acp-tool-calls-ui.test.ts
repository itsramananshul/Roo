/**
 * ACP agents run their own tools. The provider reports each one as a
 * provider-executed tool call; the AI SDK must accept it as a dynamic tool
 * instead of flagging it as an unknown tool (a tool-input-error), which made
 * every step show as failed on the phone page before its real result came.
 */
import { describe, expect, it } from 'bun:test'
import { EventTranslator } from '@roo/acpx-ai-provider'
import { readUIMessageStream, streamText, type UIMessage } from 'ai'
import { recordPlaybookFromMessages } from '../../../../src/lib/playbooks/playbook-recorder'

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

  it('saves what a step returned, not its input', async () => {
    const translator = new EventTranslator({ generateId: () => 'id' })
    const update = (toolCallId: string, fields: Record<string, unknown>) => ({
      type: 'tool_call',
      tag: 'tool_call_update',
      toolCallId,
      title: 'tool call',
      text: fields.status ? `tool call (${fields.status})` : 'tool call',
      ...fields,
    })
    const command = { command: 'npm test', cwd: '/proj' }
    const start = (toolCallId: string) => ({
      type: 'tool_call',
      tag: 'tool_call',
      toolCallId,
      title: 'npm test',
      status: 'in_progress',
      text: 'npm test (in_progress): npm test',
      rawInput: command,
    })
    const events = [
      start('early'),
      update('early', {
        content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
      }),
      update('early', { status: 'completed' }),
      start('silent'),
      update('silent', { status: 'completed' }),
      start('failed'),
      update('failed', { status: 'failed' }),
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
    let last: UIMessage | undefined
    for await (const message of readUIMessageStream({
      stream: result.toUIMessageStream(),
    }))
      last = message
    const steps = (last?.parts ?? []).filter(
      (part) => part.type === 'dynamic-tool',
    )
    expect(steps).toMatchObject([
      { state: 'output-available', input: command, output: 'ok' },
      { state: 'output-available', input: command, output: '' },
      {
        state: 'output-error',
        input: command,
        errorText: 'No error details were received.',
      },
    ])
  })
})

/** The message a chat saves for these agent events. */
async function savedMessage(events: unknown[]): Promise<UIMessage> {
  const translator = new EventTranslator({ generateId: () => 'id' })
  const parts: unknown[] = [{ type: 'stream-start', warnings: [] }]
  for (const event of events)
    parts.push(...translator.translate(event as never))
  parts.push(...translator.flush(), {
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
  if (!last) throw new Error('no message')
  return last
}

describe("a playbook from an agent's Roo calls", () => {
  const CALLS = [
    { tool: 'navigate', args: { url: 'https://shop.example/login' } },
    { tool: 'snapshot', args: { page: 1 } },
    {
      tool: 'act',
      args: { kind: 'fill', ref: 'e12', value: 'fake horse battery' },
    },
  ]
  const PAGE = [
    { type: 'text', text: '- main\n  - textbox "Password" [ref=e12]' },
  ]
  const EXPECTED = [
    '1. Open https://shop.example/login',
    '2. Look at the page',
    '3. Fill the textbox "Password" with [redacted]',
  ].join('\n')

  function events(
    shape: (call: (typeof CALLS)[number]) => {
      rawInput: unknown
      rawOutput: unknown
    },
  ) {
    return CALLS.flatMap((call, index) => {
      const { rawInput, rawOutput } = shape(call)
      const title = `roo: ${call.tool}`
      const base = { type: 'tool_call', toolCallId: `r${index}`, title }
      return [
        {
          ...base,
          tag: 'tool_call',
          status: 'pending',
          text: `${title} (pending)`,
          rawInput,
        },
        {
          ...base,
          tag: 'tool_call_update',
          status: 'completed',
          text: `${title} (completed)`,
          rawOutput,
        },
      ]
    })
  }

  it('names the fields and hides the password in a Claude Code chat', async () => {
    const message = await savedMessage(
      events(({ args }) => ({ rawInput: args, rawOutput: PAGE })),
    )
    expect(recordPlaybookFromMessages([message]).steps).toContain(EXPECTED)
  })

  it('names the fields and hides the password in a Codex chat', async () => {
    const message = await savedMessage(
      events(({ tool, args }) => ({
        rawInput: { server: 'roo', tool, arguments: args },
        rawOutput: {
          result: { content: PAGE, structuredContent: null },
          error: null,
        },
      })),
    )
    expect(recordPlaybookFromMessages([message]).steps).toContain(EXPECTED)
  })
})
